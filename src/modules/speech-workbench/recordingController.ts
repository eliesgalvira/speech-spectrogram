import { Effect, type ManagedRuntime } from "effect";

import { AudioInput, type AudioPreviewFrame, type RecordingSession } from "../audio";
import {
  DEFAULT_ANALYSIS_CONFIG,
  SpeechAnalysis,
  type SpectralEditKind,
} from "../speech-analysis";
import {
  initialWorkbenchState,
  type RecordingStopNotice,
  type WorkbenchState,
} from "./model";

export const MAX_RECORDING_MS = 60_000;

type FinalizeTrigger = "manual" | RecordingStopNotice;

export type RecordingControllerOptions = {
  readonly runtime: ManagedRuntime.ManagedRuntime<AudioInput | SpeechAnalysis, never>;
  readonly getSelectedEdit: () => SpectralEditKind;
  readonly updateState: (updater: (current: WorkbenchState) => WorkbenchState) => void;
  readonly onFrame: (frame: AudioPreviewFrame) => void;
  readonly onClearLiveAnalysis: () => void;
  readonly onError: (error: unknown) => void;
  readonly maxRecordingMs?: number;
  readonly setTimeoutFn?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeoutFn?: (id: ReturnType<typeof globalThis.setTimeout>) => void;
};

export type RecordingController = {
  readonly start: () => void;
  readonly stop: () => void;
  readonly reset: () => void;
  readonly dispose: () => void;
};

export function createRecordingController(
  options: RecordingControllerOptions,
): RecordingController {
  const maxRecordingMs = options.maxRecordingMs ?? MAX_RECORDING_MS;
  const setTimeoutFn = options.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimeoutFn = options.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));

  let activeSession: RecordingSession | null = null;
  let autoStopTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let generation = 0;

  const clearAutoStopTimer = () => {
    if (autoStopTimer !== null) {
      clearTimeoutFn(autoStopTimer);
      autoStopTimer = null;
    }
  };

  const finalize = (session: RecordingSession, trigger: FinalizeTrigger) => {
    if (activeSession !== session) {
      return;
    }

    activeSession = null;
    clearAutoStopTimer();
    options.onClearLiveAnalysis();

    const currentGeneration = generation;
    const selectedEdit = options.getSelectedEdit();
    const stopNotice: RecordingStopNotice | null = trigger === "manual" ? null : trigger;

    options.updateState((current) => ({
      ...current,
      phase: "analyzing",
      stopNotice,
    }));

    void options.runtime
      .runPromise(
        Effect.gen(function* () {
          const audio = yield* session.stop;
          if (currentGeneration !== generation) {
            return null;
          }
          const analysis = yield* SpeechAnalysis;
          const result = yield* analysis.analyzeSignal(audio, DEFAULT_ANALYSIS_CONFIG);
          if (currentGeneration !== generation) {
            return null;
          }
          const edited = yield* analysis.applyEdit(
            audio,
            selectedEdit,
            DEFAULT_ANALYSIS_CONFIG,
          );
          return { audio, analysis: result, edited };
        }),
      )
      .then((outcome) => {
        if (!outcome || currentGeneration !== generation) {
          return;
        }

        const { audio, analysis, edited } = outcome;
        options.updateState((current) => ({
          ...current,
          phase: "ready",
          applyingEdit: false,
          editedFor: selectedEdit,
          live: null,
          recorded: audio,
          analysis,
          edited,
        }));
      })
      .catch((error) => {
        if (currentGeneration !== generation) {
          return;
        }
        options.onError(error);
      });
  };

  const start = () => {
    const previousSession = activeSession;
    activeSession = null;
    clearAutoStopTimer();
    options.onClearLiveAnalysis();

    if (previousSession) {
      void options.runtime.runPromise(previousSession.cancel).catch(() => undefined);
    }

    const currentGeneration = ++generation;

    options.updateState((current) => ({
      ...current,
      phase: "starting",
      error: null,
      stopNotice: null,
      applyingEdit: false,
      microphonePermission:
        current.microphonePermission === "prompt"
          ? "requesting"
          : current.microphonePermission,
    }));

    void options.runtime
      .runPromise(
        Effect.gen(function* () {
          const audioInput = yield* AudioInput;
          return yield* audioInput.startRecording({
            sampleRate: 16_000,
            previewFftSize: DEFAULT_ANALYSIS_CONFIG.previewFftSize,
            previewWindowMs: DEFAULT_ANALYSIS_CONFIG.previewWindowMs,
            previewIntervalMs: DEFAULT_ANALYSIS_CONFIG.previewIntervalMs,
            onFrame: (frame) => {
              if (currentGeneration === generation) {
                options.onFrame(frame);
              }
            },
          });
        }),
      )
      .then((session) => {
        if (currentGeneration !== generation) {
          void options.runtime.runPromise(session.cancel).catch(() => undefined);
          return;
        }

        activeSession = session;
        options.updateState((current) => ({
          ...current,
          phase: "recording",
          microphonePermission: "granted",
          stopNotice: null,
          editedFor: null,
          live: null,
          recorded: null,
          analysis: null,
          edited: null,
        }));

        autoStopTimer = setTimeoutFn(() => {
          finalize(session, "time-limit");
        }, maxRecordingMs);

        void options.runtime
          .runPromise(session.ended)
          .then((reason) => {
            if (reason === "unexpected") {
              finalize(session, "input-ended");
            }
          })
          .catch(() => undefined);
      })
      .catch((error) => {
        if (currentGeneration !== generation) {
          return;
        }
        options.onError(error);
      });
  };

  const stop = () => {
    if (activeSession) {
      finalize(activeSession, "manual");
    }
  };

  const reset = () => {
    generation += 1;
    clearAutoStopTimer();
    const session = activeSession;
    activeSession = null;
    options.onClearLiveAnalysis();

    if (session) {
      void options.runtime.runPromise(session.cancel).catch(options.onError);
    }

    options.updateState((current) => ({
      ...initialWorkbenchState(),
      microphonePermission: current.microphonePermission,
    }));
  };

  const dispose = () => {
    generation += 1;
    clearAutoStopTimer();
    const session = activeSession;
    activeSession = null;
    options.onClearLiveAnalysis();

    if (session) {
      void options.runtime.runPromise(session.cancel).catch(() => undefined);
    }
  };

  return { start, stop, reset, dispose };
}
