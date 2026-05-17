# Speech Spectrogram

Speech Spectrogram is a browser-based React workbench for recording short speech samples, visualizing them as waveforms and spectrograms, and comparing simple frequency-domain edits against the original signal.

The app runs entirely in the browser. It records microphone input with Web Audio and MediaRecorder APIs, analyzes the signal with `pragma-dsp`, renders the results to Canvas, and plays back the original or edited audio locally.

## What It Does

- Records microphone audio at a 16 kHz target sample rate.
- Shows a rolling live waveform and spectrogram while recording.
- Stops recordings automatically after 60 seconds.
- Computes post-recording speech analysis:
  - STFT spectrogram frames
  - pitch track and median F0
  - formant tracks and median formants
- Lets the user apply a simple spectral edit by multiplying the FFT by a complex value and optionally conjugating it.
- Re-analyzes the edited signal and displays waveform, spectrogram, pitch, formants, RMS delta, and peak delta.
- Provides in-browser playback for the currently displayed signal.

## Project Shape

The app is intentionally small and local-first:

- `src/App.tsx` mounts the speech workbench.
- `src/modules/speech-workbench` owns recording state, UI flow, and spectral-edit controls.
- `src/modules/audio` wraps browser microphone capture, rolling live preview buffers, recording stop/cancel behavior, decoding, and resampling.
- `src/modules/speech-analysis` wraps `pragma-dsp` speech analysis and FFT edit/inverse logic.
- `src/modules/signal-views` renders waveform and spectrogram canvases.
- `src/components/ui` contains shadcn-style UI primitives.
- `src/components/ai-elements/audio-player.tsx` adapts `media-chrome` controls for local audio playback.

There is no backend service. Microphone samples, analysis results, edited signals, and playback blobs all stay on the user's machine.

## DSP Pipeline

Recording creates `Float32Array` audio samples. The analysis service pads short clips as needed, then calls `analyzeSpeech()` from `pragma-dsp/analysis` with a Hann-window STFT configuration:

- `fftSize`: `1024`
- `hopSize`: `256`
- live preview FFT size: `2048`
- live preview window: `1400 ms`
- live preview interval: `120 ms`

Spectral edits use `FluentFFT` from `pragma-dsp/xform/fourier-fluent`:

1. Pad the clip to the next power of two.
2. Run the forward FFT.
3. Multiply by the selected complex scalar.
4. Optionally conjugate the spectrum.
5. Run the inverse FFT.
6. Trim the output back to the original recording length.
7. Analyze the edited audio and compare it to the original.

## Tech Stack

- React 19
- TypeScript
- Vite
- Tailwind CSS 4
- shadcn UI primitives
- Effect services and runtime
- `pragma-dsp` for speech and Fourier analysis
- `media-chrome` for audio controls
- Lucide icons

## Browser Requirements

Use a browser that supports:

- `navigator.mediaDevices.getUserMedia`
- `MediaRecorder`
- `AudioContext`
- `OfflineAudioContext`
- Canvas 2D rendering

Microphone capture also requires a secure context. Localhost works during development; deployed builds should be served over HTTPS.

## Development

Install dependencies:

```bash
pnpm install
```

Run the development server:

```bash
pnpm dev
```

Build for production:

```bash
pnpm build
```

Run TypeScript checks:

```bash
pnpm typecheck
```

Run linting:

```bash
pnpm lint
```

Preview a production build:

```bash
pnpm preview
```

## Notes

- The repository currently includes both `pnpm-lock.yaml` and `bun.lock`. The examples above use `pnpm`; keep one package-manager workflow consistent when changing dependencies.
- `API_OBSERVATIONS.md` records implementation notes and feedback from using `pragma-dsp` in this app.
- The spectral editor is deliberately simple: it applies one complex multiplication and optional conjugation to the whole spectrum, not per-bin drawing or filtering.
