import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Effect, Layer, ManagedRuntime } from "effect";

import { AudioInput, type AudioPreviewFrame } from "../audio";
import {
  DEFAULT_ANALYSIS_CONFIG,
  DEFAULT_SPECTRAL_EDIT,
  SpeechAnalysis,
  type SpectralEditKind,
  spectralEditEquals,
} from "../speech-analysis";
import {
  initialWorkbenchState,
  type LiveAnalysis,
  type MicrophonePermissionState,
  type WorkbenchState,
} from "./model";
import {
  createRecordingController,
  type RecordingController,
} from "./recordingController";

const appLayer = Layer.mergeAll(AudioInput.layer, SpeechAnalysis.layer);
const appRuntime = ManagedRuntime.make(appLayer);

const formatError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const permissionFromError = (error: unknown): MicrophonePermissionState | null => {
  if (!(error instanceof Error) || !("_tag" in error)) {
    return null;
  }

  if ("code" in error) {
    const code = error.code;
    if (code === "permission-denied") return "denied";
    if (code === "unsupported-browser") return "unsupported";
  }

  return null;
};

export function useSpeechWorkbench() {
  "use no memo";

  const controllerRef = useRef<RecordingController | null>(null);
  const selectedEditRef = useRef<SpectralEditKind>(DEFAULT_SPECTRAL_EDIT);
  const liveAnalysisTokenRef = useRef(0);
  const liveAnalysisInFlightRef = useRef(false);
  const pendingLiveFrameRef = useRef<AudioPreviewFrame | null>(null);
  const [state, setState] = useState<WorkbenchState>(() => initialWorkbenchState());
  const runtime = appRuntime;

  useEffect(() => {
    if (!navigator.mediaDevices?.getUserMedia) {
      startTransition(() => {
        setState((current) => ({ ...current, microphonePermission: "unsupported" }));
      });
      return;
    }

    if (!navigator.permissions?.query) {
      return;
    }

    let active = true;
    let permissionStatus: PermissionStatus | null = null;

    const syncPermission = (permissionState: PermissionState) => {
      if (!active) {
        return;
      }

      startTransition(() => {
        setState((current) => ({
          ...current,
          microphonePermission:
            permissionState === "granted"
              ? "granted"
              : permissionState === "denied"
                ? "denied"
                : "prompt",
        }));
      });
    };

    void navigator.permissions
      .query({ name: "microphone" as PermissionName })
      .then((status) => {
        permissionStatus = status;
        syncPermission(status.state);
        status.onchange = () => syncPermission(status.state);
      })
      .catch(() => undefined);

    return () => {
      active = false;
      if (permissionStatus) {
        permissionStatus.onchange = null;
      }
    };
  }, []);

  const handleError = useCallback((error: unknown) => {
    const message = formatError(error);
    const permission = permissionFromError(error);
    startTransition(() => {
      setState((current) => ({
        ...current,
        phase: current.recorded ? "ready" : "idle",
        error: message,
        microphonePermission: permission ?? current.microphonePermission,
        stopNotice: null,
        applyingEdit: false,
      }));
    });
  }, []);

  const analyzeLiveFrame = useCallback((frame: AudioPreviewFrame) => {
    pendingLiveFrameRef.current = frame;
    if (liveAnalysisInFlightRef.current) {
      return;
    }

    liveAnalysisInFlightRef.current = true;

    const processPendingFrames = async () => {
      while (pendingLiveFrameRef.current) {
        const nextFrame = pendingLiveFrameRef.current;
        pendingLiveFrameRef.current = null;
        const token = ++liveAnalysisTokenRef.current;

        try {
          const live = await runtime.runPromise(
            Effect.gen(function* () {
              const analysis = yield* SpeechAnalysis;
              const result = yield* analysis.analyzeSignal(
                { samples: nextFrame.samples, sampleRate: nextFrame.sampleRate },
                DEFAULT_ANALYSIS_CONFIG,
              );
              const live: LiveAnalysis = { frame: nextFrame, analysis: result };
              return live;
            }),
          );

          if (token !== liveAnalysisTokenRef.current) {
            continue;
          }

          startTransition(() => {
            setState((current) => {
              if (current.phase !== "recording") {
                return current;
              }
              return { ...current, live };
            });
          });
        } catch (error) {
          if (token !== liveAnalysisTokenRef.current) {
            continue;
          }
          handleError(error);
        }
      }

      liveAnalysisInFlightRef.current = false;
    };

    void processPendingFrames();
  }, [handleError, runtime]);

  const clearLiveAnalysis = useCallback(() => {
    liveAnalysisTokenRef.current += 1;
    pendingLiveFrameRef.current = null;
    liveAnalysisInFlightRef.current = false;
  }, []);

  const getController = useCallback(() => {
    if (!controllerRef.current) {
      controllerRef.current = createRecordingController({
        runtime,
        getSelectedEdit: () => selectedEditRef.current,
        updateState: (updater) => {
          startTransition(() => {
            setState(updater);
          });
        },
        onFrame: analyzeLiveFrame,
        onClearLiveAnalysis: clearLiveAnalysis,
        onError: handleError,
      });
    }

    return controllerRef.current;
  }, [analyzeLiveFrame, clearLiveAnalysis, handleError, runtime]);

  const startRecording = useCallback(() => {
    getController().start();
  }, [getController]);

  const reset = useCallback(() => {
    selectedEditRef.current = DEFAULT_SPECTRAL_EDIT;
    getController().reset();
  }, [getController]);

  const stopRecording = useCallback(() => {
    getController().stop();
  }, [getController]);

  const setSelectedEdit = useCallback((edit: SpectralEditKind) => {
    selectedEditRef.current = edit;
    setState((current) => {
      if (spectralEditEquals(current.selectedEdit, edit)) {
        return current;
      }

      return {
        ...current,
        selectedEdit: edit,
        applyingEdit: current.phase === "ready" && current.recorded !== null,
      };
    });
  }, []);

  useEffect(() => {
    if (state.phase !== "ready" || !state.recorded) {
      return;
    }
    if (state.editedFor && spectralEditEquals(state.editedFor, state.selectedEdit)) {
      return;
    }

    const audio = state.recorded;
    const edit = state.selectedEdit;
    let cancelled = false;

    void runtime
      .runPromise(
        Effect.gen(function* () {
          const analysis = yield* SpeechAnalysis;
          return yield* analysis.applyEdit(audio, edit, DEFAULT_ANALYSIS_CONFIG);
        }),
      )
      .then((edited) => {
        if (cancelled) {
          return;
        }

        startTransition(() => {
          setState((current) => {
            if (
              current.recorded !== audio ||
              !spectralEditEquals(current.selectedEdit, edit)
            ) {
              return current;
            }
            return { ...current, edited, editedFor: edit, applyingEdit: false };
          });
        });
      })
      .catch((error) => {
        if (!cancelled) {
          handleError(error);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [handleError, runtime, state.editedFor, state.phase, state.recorded, state.selectedEdit]);

  useEffect(() => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      startTransition(() => {
        setState((current) => ({ ...current, microphonePermission: "unsupported" }));
      });
      return;
    }

    if (!("permissions" in navigator) || typeof navigator.permissions?.query !== "function") {
      startTransition(() => {
        setState((current) => ({
          ...current,
          microphonePermission:
            current.microphonePermission === "unknown"
              ? "prompt"
              : current.microphonePermission,
        }));
      });
      return;
    }

    let cancelled = false;
    void navigator.permissions
      .query({ name: "microphone" as PermissionName })
      .then((status) => {
        if (cancelled) {
          return;
        }

        const readState = () =>
          status.state === "granted"
            ? "granted"
            : status.state === "denied"
              ? "denied"
              : "prompt";

        startTransition(() => {
          setState((current) => ({ ...current, microphonePermission: readState() }));
        });

        status.onchange = () => {
          startTransition(() => {
            setState((current) => ({ ...current, microphonePermission: readState() }));
          });
        };
      })
      .catch(() => {
        if (cancelled) {
          return;
        }
        startTransition(() => {
          setState((current) => ({
            ...current,
            microphonePermission:
              current.microphonePermission === "unknown"
                ? "prompt"
                : current.microphonePermission,
          }));
        });
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      controllerRef.current?.dispose();
    };
  }, []);

  const dismissStopNotice = useCallback(() => {
    startTransition(() => {
      setState((current) => ({ ...current, stopNotice: null }));
    });
  }, []);

  return {
    state,
    startRecording,
    stopRecording,
    reset,
    setSelectedEdit,
    dismissStopNotice,
  };
}
