import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { createServer, type ViteDevServer } from "vite";

import type {
  AudioPreviewFrame,
  AudioSamples,
  RecordingEndReason,
  RecordingSession,
} from "../src/modules/audio/domain.ts";
import type { AudioInput as AudioInputClass } from "../src/modules/audio/services.ts";
import type {
  EditedSignal,
  SignalAnalysis,
  SpeechAnalysis as SpeechAnalysisClass,
} from "../src/modules/speech-analysis/index.ts";
import type {
  WorkbenchState,
} from "../src/modules/speech-workbench/model.ts";
import type {
  createRecordingController as CreateRecordingControllerFn,
} from "../src/modules/speech-workbench/recordingController.ts";

let viteServer: ViteDevServer;
let AudioInput: typeof AudioInputClass;
let AudioIoError: typeof import("../src/modules/audio/domain.ts").AudioIoError;
let SpeechAnalysis: typeof SpeechAnalysisClass;
let initialWorkbenchState: () => WorkbenchState;
let createRecordingController: typeof CreateRecordingControllerFn;

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true, include: [] },
  });

  const audioDomain = await viteServer.ssrLoadModule("/src/modules/audio/domain.ts");
  const audioServices = await viteServer.ssrLoadModule("/src/modules/audio/services.ts");
  const speechAnalysis = await viteServer.ssrLoadModule("/src/modules/speech-analysis/index.ts");
  const workbenchModel = await viteServer.ssrLoadModule("/src/modules/speech-workbench/model.ts");
  const controllerMod = await viteServer.ssrLoadModule(
    "/src/modules/speech-workbench/recordingController.ts",
  );

  AudioIoError = audioDomain.AudioIoError;
  AudioInput = audioServices.AudioInput;
  SpeechAnalysis = speechAnalysis.SpeechAnalysis;
  initialWorkbenchState = workbenchModel.initialWorkbenchState;
  createRecordingController = controllerMod.createRecordingController;
});

after(async () => {
  await viteServer.close();
});

class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  stopCalls = 0;

  stop() {
    this.stopCalls += 1;
    this.readyState = "ended";
  }

  endExternally() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeMediaStream {
  readonly tracks: Array<FakeTrack>;

  constructor(tracks: Array<FakeTrack>) {
    this.tracks = tracks;
  }

  getTracks() {
    return this.tracks;
  }
}

class FakeMediaRecorder extends EventTarget {
  static instances: Array<FakeMediaRecorder> = [];

  readonly stream: FakeMediaStream;
  readonly mimeType = "audio/webm";
  state: "inactive" | "recording" | "paused" = "inactive";
  stopCalls = 0;
  pendingFinalChunk: Blob | null = null;
  deferStopEvents = false;
  manualFlushStop = false;
  private flushStopCallback: (() => void) | null = null;

  constructor(stream: FakeMediaStream) {
    super();
    this.stream = stream;
    FakeMediaRecorder.instances.push(this);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    if (this.state === "inactive") {
      throw new DOMException("Already inactive", "InvalidStateError");
    }
    this.stopCalls += 1;
    this.state = "inactive";

    const finish = () => {
      if (this.pendingFinalChunk) {
        const chunk = this.pendingFinalChunk;
        this.pendingFinalChunk = null;
        this.emitData(chunk);
      }
      this.dispatchEvent(new Event("stop"));
    };

    if (this.manualFlushStop) {
      this.flushStopCallback = finish;
    } else if (this.deferStopEvents) {
      queueMicrotask(finish);
    } else {
      finish();
    }
  }

  flushDelayedStop() {
    const callback = this.flushStopCallback;
    this.flushStopCallback = null;
    assert.ok(callback, "expected pending delayed stop callback");
    callback();
  }

  emitData(blob: Blob) {
    const event = new Event("dataavailable") as Event & { data: Blob };
    event.data = blob;
    this.dispatchEvent(event);
  }

  emitUnexpectedStop(finalChunk?: Blob) {
    this.state = "inactive";
    if (finalChunk) {
      this.emitData(finalChunk);
    }
    this.dispatchEvent(new Event("stop"));
  }

  emitUnexpectedError(error: DOMException, alsoEmitStop = true) {
    this.state = "inactive";
    const event = new Event("error") as Event & { error: DOMException };
    event.error = error;
    this.dispatchEvent(event);
    if (alsoEmitStop) {
      this.dispatchEvent(new Event("stop"));
    }
  }
}

type AudioGlobalsHarness = {
  readonly track: FakeTrack;
  readonly stats: {
    decodeCalls: number;
    decodedPayloads: Array<Array<number>>;
    captureContextCloses: number;
    rafCancelledIds: Array<number>;
    runNextRaf: () => boolean;
  };
  readonly restore: () => void;
};

function installFakeAudioGlobals(decodedSamples: Float32Array): AudioGlobalsHarness {
  FakeMediaRecorder.instances = [];
  const track = new FakeTrack();
  const stream = new FakeMediaStream([track]);
  const rafQueue = new Map<number, () => void>();
  let nextRafId = 1;
  let audioContextCount = 0;

  const stats = {
    decodeCalls: 0,
    decodedPayloads: [] as Array<Array<number>>,
    captureContextCloses: 0,
    rafCancelledIds: [] as Array<number>,
    runNextRaf: () => {
      const next = rafQueue.entries().next();
      if (next.done) {
        return false;
      }
      const [id, callback] = next.value;
      rafQueue.delete(id);
      callback();
      return true;
    },
  };

  class FakeAudioContext {
    readonly sampleRate: number;
    readonly isCaptureContext: boolean;
    currentTime = 0;

    constructor(options?: { sampleRate?: number }) {
      audioContextCount += 1;
      this.isCaptureContext = audioContextCount === 1;
      this.sampleRate = options?.sampleRate ?? 16_000;
    }

    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {},
      };
    }

    createAnalyser() {
      return {
        fftSize: 2048,
        smoothingTimeConstant: 0.15,
        disconnect() {},
        getFloatTimeDomainData: (target: Float32Array) => {
          this.currentTime += 0.016;
          target.fill(0.1);
        },
      };
    }

    async decodeAudioData(buffer: ArrayBuffer) {
      stats.decodeCalls += 1;
      stats.decodedPayloads.push(Array.from(new Uint8Array(buffer)));
      if (buffer.byteLength === 0) {
        throw new DOMException("Unable to decode empty audio", "EncodingError");
      }
      return {
        sampleRate: 16_000,
        length: decodedSamples.length,
        numberOfChannels: 1,
        getChannelData: () => decodedSamples,
      };
    }

    async close() {
      if (this.isCaptureContext) {
        stats.captureContextCloses += 1;
      }
    }
  }

  const globals = globalThis as unknown as Record<string, unknown>;
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const savedMediaRecorder = globals.MediaRecorder;
  const savedAudioContext = globals.AudioContext;
  const savedRaf = globals.requestAnimationFrame;
  const savedCancelRaf = globals.cancelAnimationFrame;

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => stream,
      },
    },
  });
  globals.MediaRecorder = FakeMediaRecorder;
  globals.AudioContext = FakeAudioContext;
  globals.requestAnimationFrame = (callback: () => void) => {
    const id = nextRafId++;
    rafQueue.set(id, callback);
    return id;
  };
  globals.cancelAnimationFrame = (id: number) => {
    stats.rafCancelledIds.push(id);
    rafQueue.delete(id);
  };

  return {
    track,
    stats,
    restore: () => {
      if (savedNavigatorDesc) {
        Object.defineProperty(globalThis, "navigator", savedNavigatorDesc);
      } else {
        delete globals.navigator;
      }
      globals.MediaRecorder = savedMediaRecorder;
      globals.AudioContext = savedAudioContext;
      globals.requestAnimationFrame = savedRaf;
      globals.cancelAnimationFrame = savedCancelRaf;
    },
  };
}

const flushMicrotasks = async (turns = 8) => {
  for (let index = 0; index < turns; index++) {
    await Promise.resolve();
  }
};

describe("AudioInput recording lifecycle", () => {
  it("observes unexpected MediaRecorder stop from startup, preserves partial clip, and finalizes once", async () => {
    const expectedSamples = new Float32Array(32_000).fill(0.25);
    const harness = installFakeAudioGlobals(expectedSamples);
    const frames: Array<AudioPreviewFrame> = [];

    try {
      const runtime = ManagedRuntime.make(AudioInput.layer);
      const session = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* AudioInput;
          return yield* input.startRecording({
            sampleRate: 16_000,
            previewFftSize: 2048,
            previewWindowMs: 1400,
            previewIntervalMs: 0,
            onFrame: (frame) => frames.push(frame),
          });
        }),
      );

      const recorder = FakeMediaRecorder.instances[0];
      assert.ok(recorder, "expected MediaRecorder instance");

      assert.equal(harness.stats.runNextRaf(), true);
      assert.equal(frames.length, 1);

      recorder.emitData(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }));
      recorder.emitUnexpectedStop(
        new Blob([new Uint8Array([5, 6, 7, 8])], { type: "audio/webm" }),
      );

      const endReason = await runtime.runPromise(session.ended);
      assert.equal(endReason, "unexpected");

      // Preview loop must stop immediately once the recorder stops unexpectedly
      assert.equal(harness.stats.runNextRaf(), false);
      assert.equal(frames.length, 1);

      // Calling stop twice must decode and release resources exactly once
      const [first, second] = await runtime.runPromise(
        Effect.all([session.stop, session.stop], { concurrency: "unbounded" }),
      );
      assert.equal(first.sampleRate, 16_000);
      assert.equal(first.samples.length, expectedSamples.length);
      assert.equal(second.samples.length, expectedSamples.length);
      assert.equal(harness.stats.decodeCalls, 1);
      assert.deepEqual(harness.stats.decodedPayloads, [[1, 2, 3, 4, 5, 6, 7, 8]]);
      assert.equal(harness.stats.captureContextCloses, 1);
      assert.equal(harness.track.stopCalls, 1);
      await runtime.dispose();
    } finally {
      harness.restore();
    }
  });

  it("stops an active recorder when all audio tracks end and preserves the final chunk", async () => {
    const expectedSamples = new Float32Array(16_000).fill(0.5);
    const harness = installFakeAudioGlobals(expectedSamples);

    try {
      const runtime = ManagedRuntime.make(AudioInput.layer);
      const session = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* AudioInput;
          return yield* input.startRecording({
            sampleRate: 16_000,
            previewFftSize: 2048,
            previewWindowMs: 1400,
            previewIntervalMs: 120,
            onFrame: () => {},
          });
        }),
      );

      const recorder = FakeMediaRecorder.instances[0];
      assert.ok(recorder);
      recorder.emitData(new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }));
      recorder.deferStopEvents = true;
      recorder.pendingFinalChunk = new Blob([new Uint8Array([9, 10, 11])], {
        type: "audio/webm",
      });

      harness.track.endExternally();

      assert.equal(recorder.stopCalls, 1);
      assert.equal(harness.stats.runNextRaf(), false);
      const endReason = await runtime.runPromise(session.ended);
      assert.equal(endReason, "unexpected");

      const audio = await runtime.runPromise(session.stop);
      assert.equal(audio.samples.length, expectedSamples.length);
      assert.equal(harness.stats.decodeCalls, 1);
      assert.deepEqual(harness.stats.decodedPayloads, [[1, 2, 9, 10, 11]]);
      assert.equal(harness.stats.captureContextCloses, 1);
      await runtime.dispose();
    } finally {
      harness.restore();
    }
  });

  it("fails once on unexpected MediaRecorder error even when stop follows, without unhandled rejections", async () => {
    const harness = installFakeAudioGlobals(new Float32Array(1600));
    const unhandled: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const runtime = ManagedRuntime.make(AudioInput.layer);
      const session = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* AudioInput;
          return yield* input.startRecording({
            sampleRate: 16_000,
            previewFftSize: 2048,
            previewWindowMs: 1400,
            previewIntervalMs: 120,
            onFrame: () => {},
          });
        }),
      );

      const recorder = FakeMediaRecorder.instances[0];
      assert.ok(recorder);
      recorder.emitUnexpectedError(new DOMException("Encoder crashed", "UnknownError"), true);

      const endReason = await runtime.runPromise(session.ended);
      assert.equal(endReason, "unexpected");
      await flushMicrotasks();

      const error = await runtime.runPromise(Effect.flip(session.stop));
      assert.equal(error._tag, "AudioIoError");
      assert.equal(error.code, "recording-failed");
      assert.match(error.message, /Encoder crashed/);
      assert.equal(harness.stats.decodeCalls, 0);
      assert.equal(harness.stats.captureContextCloses, 1);
      assert.equal(unhandled.length, 0);
      await runtime.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      harness.restore();
    }
  });

  it("settles ended as stopped on manual stop and cancelled on cancel without decoding", async () => {
    const expectedSamples = new Float32Array(8000).fill(0.1);
    const harness = installFakeAudioGlobals(expectedSamples);

    try {
      const runtime = ManagedRuntime.make(AudioInput.layer);
      const manualSession = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* AudioInput;
          return yield* input.startRecording({
            sampleRate: 16_000,
            previewFftSize: 2048,
            previewWindowMs: 1400,
            previewIntervalMs: 120,
            onFrame: () => {},
          });
        }),
      );

      const manualRecorder = FakeMediaRecorder.instances[0];
      assert.ok(manualRecorder);
      manualRecorder.emitData(new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }));

      const audio = await runtime.runPromise(manualSession.stop);
      assert.equal(audio.samples.length, expectedSamples.length);
      assert.equal(await runtime.runPromise(manualSession.ended), "stopped");
      assert.equal(harness.stats.decodeCalls, 1);

      const cancelledSession = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* AudioInput;
          return yield* input.startRecording({
            sampleRate: 16_000,
            previewFftSize: 2048,
            previewWindowMs: 1400,
            previewIntervalMs: 120,
            onFrame: () => {},
          });
        }),
      );

      const cancelRecorder = FakeMediaRecorder.instances[1];
      assert.ok(cancelRecorder);
      cancelRecorder.emitData(new Blob([new Uint8Array([3, 4])], { type: "audio/webm" }));

      await runtime.runPromise(cancelledSession.cancel);
      assert.equal(await runtime.runPromise(cancelledSession.ended), "cancelled");
      assert.equal(harness.stats.decodeCalls, 1);
      await runtime.dispose();
    } finally {
      harness.restore();
    }
  });

  it("fails cleanly with recording-failed when unexpected stop captures zero audio bytes", async () => {
    const harness = installFakeAudioGlobals(new Float32Array(1600));

    try {
      const runtime = ManagedRuntime.make(AudioInput.layer);
      const session = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* AudioInput;
          return yield* input.startRecording({
            sampleRate: 16_000,
            previewFftSize: 2048,
            previewWindowMs: 1400,
            previewIntervalMs: 120,
            onFrame: () => {},
          });
        }),
      );

      const recorder = FakeMediaRecorder.instances[0];
      assert.ok(recorder);
      recorder.emitUnexpectedStop();

      assert.equal(await runtime.runPromise(session.ended), "unexpected");
      const error = await runtime.runPromise(Effect.flip(session.stop));
      assert.equal(error.code, "recording-failed");
      assert.equal(harness.stats.decodeCalls, 0);
      await runtime.dispose();
    } finally {
      harness.restore();
    }
  });

  it("cleans up stream tracks and audio context when MediaRecorder construction throws", async () => {
    const harness = installFakeAudioGlobals(new Float32Array(1600));
    const globals = globalThis as unknown as Record<string, unknown>;
    globals.MediaRecorder = class BrokenMediaRecorder {
      constructor() {
        throw new DOMException("Unsupported mimeType", "NotSupportedError");
      }
    };

    try {
      const runtime = ManagedRuntime.make(AudioInput.layer);
      const error = await runtime.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            const input = yield* AudioInput;
            return yield* input.startRecording({
              sampleRate: 16_000,
              previewFftSize: 2048,
              previewWindowMs: 1400,
              previewIntervalMs: 120,
              onFrame: () => {},
            });
          }),
        ),
      );

      assert.equal(error._tag, "AudioIoError");
      assert.equal(error.code, "recording-failed");
      assert.equal(harness.track.stopCalls, 1);
      assert.equal(harness.stats.captureContextCloses, 1);
      await runtime.dispose();
    } finally {
      harness.restore();
    }
  });
});

type ControlledSession = {
  readonly session: RecordingSession;
  readonly triggerUnexpectedEnd: () => void;
  readonly getStopCalls: () => number;
  readonly getCancelCalls: () => number;
};

function makeControlledSession(
  result: { readonly ok: true; readonly audio: AudioSamples } | { readonly ok: false; readonly message: string },
): ControlledSession {
  let stopCalls = 0;
  let cancelCalls = 0;
  let resolveEnded!: (reason: RecordingEndReason) => void;
  const endedPromise = new Promise<RecordingEndReason>((resolve) => {
    resolveEnded = resolve;
  });

  const session: RecordingSession = {
    stop: Effect.suspend(() => {
      stopCalls += 1;
      resolveEnded("stopped");
      return result.ok
        ? Effect.succeed(result.audio)
        : Effect.fail(new AudioIoError("recording-failed", result.message));
    }),
    cancel: Effect.sync(() => {
      cancelCalls += 1;
      resolveEnded("cancelled");
    }),
    ended: Effect.promise(() => endedPromise),
  };

  return {
    session,
    triggerUnexpectedEnd: () => resolveEnded("unexpected"),
    getStopCalls: () => stopCalls,
    getCancelCalls: () => cancelCalls,
  };
}

function makeFakeAnalysis(): SignalAnalysis {
  return {
    stft: {
      frames: [],
      sampleRate: 16_000,
      fftSize: 1024,
      hopSize: 256,
    },
    pitchTrack: { frames: [], sampleRate: 16_000, hopSize: 256 },
    formants: { frames: [], sampleRate: 16_000, hopSize: 256 },
    medianF0: 150,
    formantMedians: [500, 1500, 2500],
  } as unknown as SignalAnalysis;
}

function makeWorkbenchHarness(sessions: Array<ControlledSession>) {
  let sessionIndex = 0;
  let analyzeCalls = 0;
  let applyEditCalls = 0;
  let clearLiveCalls = 0;
  let state: WorkbenchState = initialWorkbenchState();
  const phases: Array<WorkbenchState["phase"]> = [];

  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  const clearedTimers: Array<number> = [];

  const fakeAnalysis = makeFakeAnalysis();

  const layer = Layer.mergeAll(
    Layer.succeed(AudioInput)({
      startRecording: () =>
        Effect.sync(() => {
          const next = sessions[sessionIndex++];
          assert.ok(next, "unexpected startRecording call");
          return next.session;
        }),
    }),
    Layer.succeed(SpeechAnalysis)({
      analyzeSignal: () =>
        Effect.sync(() => {
          analyzeCalls += 1;
          return fakeAnalysis;
        }),
      applyEdit: (audio) =>
        Effect.sync(() => {
          applyEditCalls += 1;
          return {
            audio,
            analysis: fakeAnalysis,
            difference: new Float32Array(audio.samples.length),
          } as EditedSignal;
        }),
    }),
  );

  const runtime = ManagedRuntime.make(layer);

  const controller = createRecordingController({
    runtime,
    getSelectedEdit: () => state.selectedEdit,
    updateState: (updater) => {
      state = updater(state);
      phases.push(state.phase);
    },
    onFrame: () => {},
    onClearLiveAnalysis: () => {
      clearLiveCalls += 1;
    },
    onError: (error) => {
      state = {
        ...state,
        phase: state.recorded ? "ready" : "idle",
        error: error instanceof Error ? error.message : String(error),
        stopNotice: null,
        applyingEdit: false,
      };
      phases.push(state.phase);
    },
    setTimeoutFn: (callback) => {
      const id = nextTimerId++;
      timers.set(id, callback);
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeoutFn: (id) => {
      const numericId = id as unknown as number;
      clearedTimers.push(numericId);
      timers.delete(numericId);
    },
  });

  return {
    controller,
    runtime,
    getState: () => state,
    phases,
    timers,
    clearedTimers,
    getCounts: () => ({ analyzeCalls, applyEditCalls, clearLiveCalls }),
  };
}

describe("Workbench recording controller", () => {
  it("finalizes partial clip once on unexpected end, cancels the 60s timer, and sets input-ended notice", async () => {
    const clip: AudioSamples = { samples: new Float32Array(32_000), sampleRate: 16_000 };
    const controlled = makeControlledSession({ ok: true, audio: clip });
    const harness = makeWorkbenchHarness([controlled]);

    harness.controller.start();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "recording");
    assert.equal(harness.timers.size, 1);

    controlled.triggerUnexpectedEnd();
    await flushMicrotasks();

    assert.equal(harness.timers.size, 0);
    assert.equal(harness.clearedTimers.length, 1);
    assert.equal(harness.getState().phase, "ready");
    assert.equal(harness.getState().recorded, clip);
    assert.equal(harness.getState().stopNotice, "input-ended");
    assert.equal(harness.getState().error, null);
    assert.equal(controlled.getStopCalls(), 1);
    assert.deepEqual(harness.getCounts().analyzeCalls, 1);
    assert.deepEqual(harness.getCounts().applyEditCalls, 1);

    // Clicking Stop afterwards must be a no-op
    harness.controller.stop();
    await flushMicrotasks();
    assert.equal(controlled.getStopCalls(), 1);
    assert.equal(harness.getCounts().analyzeCalls, 1);
    await harness.runtime.dispose();
  });

  it("finalizes only once when manual stop and unexpected end race", async () => {
    const clip: AudioSamples = { samples: new Float32Array(16_000), sampleRate: 16_000 };
    const controlled = makeControlledSession({ ok: true, audio: clip });
    const harness = makeWorkbenchHarness([controlled]);

    harness.controller.start();
    await flushMicrotasks();

    controlled.triggerUnexpectedEnd();
    harness.controller.stop();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "ready");
    assert.equal(controlled.getStopCalls(), 1);
    assert.equal(harness.getCounts().analyzeCalls, 1);
    assert.equal(harness.getCounts().applyEditCalls, 1);
    await harness.runtime.dispose();
  });

  it("distinguishes manual stop (no notice) from 60s time-limit stop", async () => {
    const clipA: AudioSamples = { samples: new Float32Array(16_000), sampleRate: 16_000 };
    const clipB: AudioSamples = { samples: new Float32Array(32_000), sampleRate: 16_000 };
    const manual = makeControlledSession({ ok: true, audio: clipA });
    const timedOut = makeControlledSession({ ok: true, audio: clipB });
    const harness = makeWorkbenchHarness([manual, timedOut]);

    harness.controller.start();
    await flushMicrotasks();
    harness.controller.stop();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "ready");
    assert.equal(harness.getState().stopNotice, null);
    assert.equal(harness.getState().recorded, clipA);

    harness.controller.start();
    await flushMicrotasks();
    const timerCallback = [...harness.timers.values()][0];
    assert.ok(timerCallback, "expected 60s timer callback");
    timerCallback();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "ready");
    assert.equal(harness.getState().stopNotice, "time-limit");
    assert.equal(harness.getState().recorded, clipB);
    await harness.runtime.dispose();
  });

  it("surfaces errors on unexpected failure without stale notice and supports retry", async () => {
    const failed = makeControlledSession({ ok: false, message: "Microphone disconnected" });
    const retryClip: AudioSamples = { samples: new Float32Array(24_000), sampleRate: 16_000 };
    const retry = makeControlledSession({ ok: true, audio: retryClip });
    const harness = makeWorkbenchHarness([failed, retry]);

    harness.controller.start();
    await flushMicrotasks();
    failed.triggerUnexpectedEnd();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "idle");
    assert.equal(harness.getState().stopNotice, null);
    assert.equal(harness.getState().error, "Microphone disconnected");
    assert.equal(harness.timers.size, 0);

    // Retry starts cleanly and succeeds
    harness.controller.start();
    await flushMicrotasks();
    assert.equal(harness.getState().phase, "recording");
    assert.equal(harness.getState().error, null);

    harness.controller.stop();
    await flushMicrotasks();
    assert.equal(harness.getState().phase, "ready");
    assert.equal(harness.getState().recorded, retryClip);
    assert.equal(harness.getState().stopNotice, null);
    await harness.runtime.dispose();
  });

  it("cancels active recording on reset without analyzing or producing a clip", async () => {
    const clip: AudioSamples = { samples: new Float32Array(16_000), sampleRate: 16_000 };
    const controlled = makeControlledSession({ ok: true, audio: clip });
    const harness = makeWorkbenchHarness([controlled]);

    harness.controller.start();
    await flushMicrotasks();
    harness.controller.reset();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "idle");
    assert.equal(harness.getState().recorded, null);
    assert.equal(harness.timers.size, 0);
    assert.equal(controlled.getCancelCalls(), 1);
    assert.equal(controlled.getStopCalls(), 0);
    assert.equal(harness.getCounts().analyzeCalls, 0);
    await harness.runtime.dispose();
  });

  it("finalizes even if the session already ended before startRecording resolves", async () => {
    const clip: AudioSamples = { samples: new Float32Array(8000), sampleRate: 16_000 };
    const controlled = makeControlledSession({ ok: true, audio: clip });
    controlled.triggerUnexpectedEnd();
    const harness = makeWorkbenchHarness([controlled]);

    harness.controller.start();
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "ready");
    assert.equal(harness.getState().recorded, clip);
    assert.equal(harness.getState().stopNotice, "input-ended");
    assert.equal(harness.timers.size, 0);
    assert.equal(controlled.getStopCalls(), 1);
    assert.equal(harness.getCounts().analyzeCalls, 1);
    await harness.runtime.dispose();
  });

  it("integrated AudioInput + controller: latches input-ended and clears 60s timer before delayed recorder stop", async () => {
    const expectedSamples = new Float32Array(32_000).fill(0.25);
    const audioHarness = installFakeAudioGlobals(expectedSamples);
    let analyzeCalls = 0;
    let applyEditCalls = 0;
    let state: WorkbenchState = initialWorkbenchState();
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    const fakeAnalysis = makeFakeAnalysis();
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const layer = Layer.mergeAll(
      AudioInput.layer,
      Layer.succeed(SpeechAnalysis)({
        analyzeSignal: () =>
          Effect.sync(() => {
            analyzeCalls += 1;
            return fakeAnalysis;
          }),
        applyEdit: (audio) =>
          Effect.sync(() => {
            applyEditCalls += 1;
            return {
              audio,
              analysis: fakeAnalysis,
              difference: new Float32Array(audio.samples.length),
            } as EditedSignal;
          }),
      }),
    );

    const runtime = ManagedRuntime.make(layer);

    try {
      const controller = createRecordingController({
        runtime,
        getSelectedEdit: () => state.selectedEdit,
        updateState: (updater) => {
          state = updater(state);
          if (state.phase === "ready") {
            resolveReady();
          }
        },
        onFrame: () => {},
        onClearLiveAnalysis: () => {},
        onError: (error) => {
          throw error;
        },
        setTimeoutFn: (callback) => {
          const id = nextTimerId++;
          timers.set(id, callback);
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeoutFn: (id) => {
          timers.delete(id as unknown as number);
        },
      });

      controller.start();
      await flushMicrotasks();

      const recorder = FakeMediaRecorder.instances[0];
      assert.ok(recorder);
      assert.equal(state.phase, "recording");
      assert.equal(timers.size, 1);
      const staleTimerCallback = [...timers.values()][0];
      assert.ok(staleTimerCallback);

      recorder.emitData(new Blob([new Uint8Array([10, 20])], { type: "audio/webm" }));
      recorder.manualFlushStop = true;
      recorder.pendingFinalChunk = new Blob([new Uint8Array([30, 40])], { type: "audio/webm" });

      // Track ends while recorder's final dataavailable + stop are still queued
      audioHarness.track.endExternally();

      // Preview must stop immediately, before delayed recorder events arrive
      assert.equal(audioHarness.stats.runNextRaf(), false);

      // Microtasks settle controller before any macrotask 60s timer could fire
      await flushMicrotasks();
      assert.equal(timers.size, 0);
      assert.equal(state.phase, "analyzing");
      assert.equal(state.stopNotice, "input-ended");

      // Even if a stale timer callback fired before recorder stop arrived, it must be ignored
      staleTimerCallback();
      await flushMicrotasks();
      assert.equal(state.stopNotice, "input-ended");

      // Now deliver the delayed final chunk and stop event
      recorder.flushDelayedStop();
      await readyPromise;

      assert.equal(state.phase, "ready");
      assert.equal(state.stopNotice, "input-ended");
      assert.equal(state.recorded?.samples.length, expectedSamples.length);
      assert.equal(audioHarness.stats.decodeCalls, 1);
      assert.deepEqual(audioHarness.stats.decodedPayloads, [[10, 20, 30, 40]]);
      assert.equal(analyzeCalls, 1);
      assert.equal(applyEditCalls, 1);
      await runtime.dispose();
    } finally {
      audioHarness.restore();
    }
  });

  it("skips speech analysis and spectral edit when reset occurs during pending stop", async () => {
    const clip: AudioSamples = { samples: new Float32Array(16_000), sampleRate: 16_000 };
    let resolveStop!: (audio: AudioSamples) => void;
    const stopPromise = new Promise<AudioSamples>((resolve) => {
      resolveStop = resolve;
    });
    let resolveEnded!: (reason: RecordingEndReason) => void;
    const endedPromise = new Promise<RecordingEndReason>((resolve) => {
      resolveEnded = resolve;
    });

    const pendingSession: ControlledSession = {
      session: {
        stop: Effect.promise(() => stopPromise),
        cancel: Effect.sync(() => {
          resolveEnded("cancelled");
        }),
        ended: Effect.promise(() => endedPromise),
      },
      triggerUnexpectedEnd: () => resolveEnded("unexpected"),
      getStopCalls: () => 1,
      getCancelCalls: () => 0,
    };

    const harness = makeWorkbenchHarness([pendingSession]);
    harness.controller.start();
    await flushMicrotasks();

    harness.controller.stop();
    await flushMicrotasks();
    assert.equal(harness.getState().phase, "analyzing");

    harness.controller.reset();
    resolveEnded("stopped");
    resolveStop(clip);
    await flushMicrotasks();

    assert.equal(harness.getState().phase, "idle");
    assert.equal(harness.getCounts().analyzeCalls, 0);
    assert.equal(harness.getCounts().applyEditCalls, 0);
    await harness.runtime.dispose();
  });
});
