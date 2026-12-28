import { Context, Effect, Layer } from "effect";

import {
  AudioIoError,
} from "./domain";
import type {
  AudioIoErrorCode,
  AudioCaptureOptions,
  AudioPreviewFrame,
  AudioSamples,
  RecordingEndReason,
  RecordingSession,
} from "./domain";

const classifyAudioError = (
  error: unknown,
  fallback: AudioIoErrorCode,
): AudioIoErrorCode => {
  if (error instanceof AudioIoError) {
    return error.code;
  }

  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "PermissionDeniedError":
      case "SecurityError":
        return "permission-denied";
      case "NotFoundError":
      case "DevicesNotFoundError":
      case "OverconstrainedError":
      case "NotReadableError":
      case "TrackStartError":
        return "device-unavailable";
      default:
        return fallback;
    }
  }

  return fallback;
};

const toAudioIoError = (
  error: unknown,
  fallback: AudioIoErrorCode = "unknown",
): AudioIoError => {
  const message = error instanceof Error ? error.message : String(error);
  return new AudioIoError(classifyAudioError(error, fallback), message, error);
};

class RollingBuffer {
  private readonly data: Float32Array;
  private readonly capacity: number;
  private writeIndex = 0;
  private size = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.data = new Float32Array(capacity);
  }

  append(chunk: Float32Array) {
    if (chunk.length >= this.capacity) {
      this.data.set(chunk.subarray(chunk.length - this.capacity));
      this.writeIndex = 0;
      this.size = this.capacity;
      return;
    }

    for (let index = 0; index < chunk.length; index++) {
      this.data[this.writeIndex] = chunk[index] ?? 0;
      this.writeIndex = (this.writeIndex + 1) % this.capacity;
    }

    this.size = Math.min(this.capacity, this.size + chunk.length);
  }

  snapshot() {
    if (this.size === 0) {
      return new Float32Array(0);
    }

    if (this.size < this.capacity) {
      return this.data.slice(0, this.size);
    }

    const output = new Float32Array(this.capacity);
    output.set(this.data.subarray(this.writeIndex));
    output.set(this.data.subarray(0, this.writeIndex), this.capacity - this.writeIndex);
    return output;
  }
}

const computeLevel = (samples: Float32Array) => {
  if (samples.length === 0) {
    return 0;
  }

  let sum = 0;
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index] ?? 0;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples.length);
};

const peakAmplitude = (samples: Float32Array) => {
  let peak = 0;
  for (let index = 0; index < samples.length; index++) {
    peak = Math.max(peak, Math.abs(samples[index] ?? 0));
  }
  return peak;
};

const decodeAudioBlob = async (blob: Blob, preferredSampleRate: number): Promise<AudioSamples> => {
  const arrayBuffer = await blob.arrayBuffer();
  const audioContext = new AudioContext();

  try {
    const decoded = await audioContext.decodeAudioData(arrayBuffer.slice(0));
    const sampleRate = preferredSampleRate || decoded.sampleRate;
    const channelData = decoded.getChannelData(0);

    if (decoded.sampleRate === sampleRate) {
      const copied = new Float32Array(channelData.length);
      copied.set(channelData);
      return { samples: copied, sampleRate };
    }

    const durationSeconds = decoded.length / decoded.sampleRate;
    const resampledLength = Math.max(1, Math.ceil(durationSeconds * sampleRate));
    const offline = new OfflineAudioContext(decoded.numberOfChannels, resampledLength, sampleRate);
    const source = offline.createBufferSource();
    const buffer = offline.createBuffer(decoded.numberOfChannels, decoded.length, decoded.sampleRate);

    for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
      const copiedChannel = new Float32Array(decoded.getChannelData(channel));
      buffer.copyToChannel(copiedChannel, channel);
    }

    source.buffer = buffer;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    const renderedChannel = rendered.getChannelData(0);
    const copied = new Float32Array(renderedChannel.length);
    copied.set(renderedChannel);
    return { samples: copied, sampleRate };
  } finally {
    await audioContext.close().catch(() => undefined);
  }
};

type RecorderLifecycleState = "recording" | "stopping" | "cancelled" | "ended";

type RecordedBlobOutcome =
  | { readonly ok: true; readonly blob: Blob }
  | { readonly ok: false; readonly error: AudioIoError };

export class AudioInput extends Context.Service<
  AudioInput,
  {
    readonly startRecording: (
      options: AudioCaptureOptions,
    ) => Effect.Effect<RecordingSession, AudioIoError>;
  }
>()("@speech/audio/AudioInput") {
  static readonly layer = Layer.succeed(this)({
    startRecording: Effect.fn("AudioInput.startRecording")(function* (options: AudioCaptureOptions) {
      if (!navigator.mediaDevices?.getUserMedia) {
        return yield* Effect.fail(
          new AudioIoError(
            "unsupported-browser",
            "This browser does not support microphone capture.",
          ),
        );
      }

      if (typeof MediaRecorder === "undefined") {
        return yield* Effect.fail(
          new AudioIoError(
            "unsupported-browser",
            "This browser does not support live audio recording.",
          ),
        );
      }

      const stream = yield* Effect.tryPromise({
        try: () =>
          navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: false,
              autoGainControl: false,
              noiseSuppression: false,
            },
          }),
        catch: (error) => toAudioIoError(error, "permission-denied"),
      });

      let audioContext: AudioContext | undefined;
      const { source, analyser, recorder } = yield* Effect.try({
        try: () => {
          audioContext = new AudioContext({ sampleRate: options.sampleRate });
          const nextSource = audioContext.createMediaStreamSource(stream);
          const nextAnalyser = audioContext.createAnalyser();
          nextAnalyser.fftSize = options.previewFftSize;
          nextAnalyser.smoothingTimeConstant = 0.15;
          nextSource.connect(nextAnalyser);

          const nextRecorder = new MediaRecorder(stream);
          return {
            source: nextSource,
            analyser: nextAnalyser,
            recorder: nextRecorder,
          };
        },
        catch: (error) => {
          stream.getTracks().forEach((track) => track.stop());
          void audioContext?.close().catch(() => undefined);
          return toAudioIoError(error, "recording-failed");
        },
      });
      const captureAudioContext = audioContext!;

      const chunks: Array<BlobPart> = [];
      const tracks = stream.getTracks();

      const scratch = new Float32Array(analyser.fftSize);
      const previewCapacity = Math.max(
        analyser.fftSize * 4,
        Math.floor((captureAudioContext.sampleRate * options.previewWindowMs) / 1000),
      );
      const rollingBuffer = new RollingBuffer(previewCapacity);
      const startedAt = performance.now();

      let lifecycleState: RecorderLifecycleState = "recording";
      let recorderStopRequested = false;
      let rafId = 0;
      let active = true;
      let lastPreviewAt = 0;
      let finalized = false;
      let stopPromise: Promise<AudioSamples> | undefined;
      let sessionPeak = 0;
      let lastAudioSample = -Infinity;

      let resolveOutcome!: (outcome: RecordedBlobOutcome) => void;
      const recordedOutcome = new Promise<RecordedBlobOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      let outcomeSettled = false;

      let resolveEnded!: (reason: RecordingEndReason) => void;
      const endedPromise = new Promise<RecordingEndReason>((resolve) => {
        resolveEnded = resolve;
      });
      let endedSettled = false;

      const settleOutcome = (outcome: RecordedBlobOutcome) => {
        if (outcomeSettled) {
          return;
        }
        outcomeSettled = true;
        resolveOutcome(outcome);
      };

      const settleEnded = (reason: RecordingEndReason) => {
        if (endedSettled) {
          return;
        }
        endedSettled = true;
        resolveEnded(reason);
      };

      const stopPreview = () => {
        active = false;
        cancelAnimationFrame(rafId);
      };

      const handleDataAvailable = (event: BlobEvent) => {
        if (event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      const detachTrackListeners = () => {
        tracks.forEach((track) => track.removeEventListener("ended", handleTrackEnded));
      };

      const detachListeners = () => {
        recorder.removeEventListener("dataavailable", handleDataAvailable);
        recorder.removeEventListener("stop", handleRecorderStop);
        recorder.removeEventListener("error", handleRecorderError);
        detachTrackListeners();
      };

      const finalize = async () => {
        if (finalized) {
          return;
        }
        finalized = true;
        stopPreview();
        detachListeners();
        source.disconnect();
        analyser.disconnect();
        tracks.forEach((track) => track.stop());
        await captureAudioContext.close().catch(() => undefined);
      };

      const ensureStopPromise = (): Promise<AudioSamples> => {
        if (!stopPromise) {
          stopPromise = (async () => {
            try {
              const outcome = await recordedOutcome;
              await finalize();
              if (!outcome.ok) {
                throw outcome.error;
              }
              if (outcome.blob.size === 0) {
                throw new AudioIoError(
                  "recording-failed",
                  "No audio was captured before the recording stopped.",
                );
              }
              return await decodeAudioBlob(outcome.blob, options.sampleRate).catch((error) => {
                throw toAudioIoError(error, "decoding-failed");
              });
            } finally {
              await finalize();
            }
          })();
          void stopPromise.catch(() => undefined);
        }

        return stopPromise;
      };

      const completeRecorder = (outcome: RecordedBlobOutcome) => {
        const wasUnexpected = lifecycleState === "recording" || lifecycleState === "ended";
        if (lifecycleState === "recording") {
          lifecycleState = "ended";
        }

        stopPreview();
        detachListeners();
        settleOutcome(outcome);

        if (wasUnexpected) {
          void ensureStopPromise();
          settleEnded("unexpected");
          return;
        }

        settleEnded("stopped");
      };

      const handleRecorderStop = () => {
        completeRecorder({
          ok: true,
          blob: new Blob(chunks, { type: recorder.mimeType || "audio/webm" }),
        });
      };

      const handleRecorderError = (event: Event) => {
        const recorderEvent = event as Event & { readonly error?: DOMException };
        completeRecorder({
          ok: false,
          error: toAudioIoError(
            recorderEvent.error ??
              new AudioIoError("recording-failed", "Recording failed while capturing audio."),
            "recording-failed",
          ),
        });
      };

      const handleTrackEnded = () => {
        if (lifecycleState !== "recording") {
          return;
        }

        if (tracks.length > 0 && tracks.every((track) => track.readyState === "ended")) {
          lifecycleState = "ended";
          stopPreview();
          detachTrackListeners();
          if (recorder.state !== "inactive" && !recorderStopRequested) {
            recorderStopRequested = true;
            recorder.stop();
          }
          void ensureStopPromise();
          settleEnded("unexpected");
        }
      };

      recorder.addEventListener("dataavailable", handleDataAvailable);
      recorder.addEventListener("stop", handleRecorderStop);
      recorder.addEventListener("error", handleRecorderError);
      tracks.forEach((track) => track.addEventListener("ended", handleTrackEnded));

      yield* Effect.try({
        try: () => {
          recorder.start(250);
        },
        catch: (error) => {
          void finalize();
          return toAudioIoError(error, "recording-failed");
        },
      });

      const emitPreview = () => {
        if (!active) {
          return;
        }

        analyser.getFloatTimeDomainData(scratch);
        const audioSample = Math.round(
          captureAudioContext.currentTime * captureAudioContext.sampleRate,
        );
        const fresh = scratch.subarray(Math.max(0, scratch.length - (audioSample - lastAudioSample)));
        lastAudioSample = audioSample;
        rollingBuffer.append(fresh);
        sessionPeak = Math.max(sessionPeak, peakAmplitude(fresh));

        const now = performance.now();
        if (now - lastPreviewAt >= options.previewIntervalMs) {
          lastPreviewAt = now;
          const frame: AudioPreviewFrame = {
            samples: rollingBuffer.snapshot(),
            sampleRate: captureAudioContext.sampleRate,
            elapsedMs: now - startedAt,
            level: computeLevel(scratch),
            peakAmplitude: sessionPeak,
          };
          options.onFrame(frame);
        }

        rafId = requestAnimationFrame(emitPreview);
      };

      rafId = requestAnimationFrame(emitPreview);

      const stop = Effect.tryPromise({
        try: async () => {
          if (lifecycleState === "recording") {
            lifecycleState = "stopping";
            stopPreview();
            if (recorder.state !== "inactive" && !recorderStopRequested) {
              recorderStopRequested = true;
              recorder.stop();
            }
          }

          return ensureStopPromise();
        },
        catch: (error) => toAudioIoError(error, "recording-failed"),
      });

      const cancel = Effect.tryPromise({
        try: async () => {
          if (lifecycleState === "recording" || lifecycleState === "stopping") {
            lifecycleState = "cancelled";
          }
          stopPreview();
          detachListeners();
          settleOutcome({
            ok: false,
            error: new AudioIoError("recording-failed", "Recording was cancelled."),
          });
          settleEnded("cancelled");
          if (recorder.state !== "inactive" && !recorderStopRequested) {
            recorderStopRequested = true;
            recorder.stop();
          }
          await finalize();
        },
        catch: (error) => toAudioIoError(error, "recording-failed"),
      });

      const ended = Effect.promise(() => endedPromise);

      return { stop, cancel, ended };
    }),
  });
}
