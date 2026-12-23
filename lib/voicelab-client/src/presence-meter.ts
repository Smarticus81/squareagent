/** Smoothed overall energy and optional bass, midrange and treble envelopes
 * from an existing stream. No microphone acquisition or playback routing. */
export interface PresenceMeter {
  /** Current smoothed level in 0..1. Safe to call every animation frame. */
  level(bands?: Float32Array): number;
  /** Release the analyser and audio context. */
  dispose(): void;
}

const NOISE_FLOOR = 18; // byte-frequency magnitude below which we treat audio as silence
const ATTACK = 0.35;
const RELEASE = 0.10;

export function createPresenceMeter(stream: MediaStream): PresenceMeter | null {
  const Ctx =
    (globalThis as { AudioContext?: typeof AudioContext }).AudioContext ??
    (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;

  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let buffer: Uint8Array<ArrayBuffer> | null = null;
  let smoothed = 0;

  try {
    ctx = new Ctx();
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);
    buffer = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    void ctx.resume().catch(() => {});
  } catch {
    dispose();
    return null;
  }

  function dispose() {
    try { source?.disconnect(); } catch { /* ignore */ }
    try { analyser?.disconnect(); } catch { /* ignore */ }
    try { void ctx?.close(); } catch { /* ignore */ }
    source = null;
    analyser = null;
    ctx = null;
    buffer = null;
  }

  function level(bands?: Float32Array): number {
    if (!analyser || !buffer) return 0;
    if (ctx?.state === "suspended") void ctx.resume().catch(() => {});
    analyser.getByteFrequencyData(buffer);
    // Three independent envelopes let pitch and consonants move different
    // parts of the wave. Use frequencies, not hard-coded bin offsets.
    if (bands && bands.length >= 3 && ctx) {
      const binHz = ctx.sampleRate / analyser.fftSize;
      let first = 1;
      for (let band = 0; band < 3; band++) {
        const end = Math.min(buffer.length, Math.ceil((band === 0 ? 400 : band === 1 ? 1800 : 7000) / binHz));
        let max = 0;
        for (let i = first; i < end; i++) max = Math.max(max, buffer[i]);
        const value = Math.max(0, (max - NOISE_FLOOR) / (255 - NOISE_FLOOR));
        bands[band] += (value - bands[band]) * (value > bands[band] ? ATTACK : RELEASE);
        first = end;
      }
    }
    // Speech energy lives in the lower ~60% of the spectrum at this fft size.
    const end = Math.max(2, Math.floor(buffer.length * 0.6));
    let peak = 0;
    let sum = 0;
    for (let i = 2; i < end; i++) {
      const v = buffer[i];
      sum += v;
      if (v > peak) peak = v;
    }
    const mean = sum / (end - 2);
    const raw = peak < NOISE_FLOOR ? 0 : Math.min(1, Math.pow((mean / 255) * 1.8 + (peak / 255) * 0.4, 0.75));
    smoothed += (raw - smoothed) * (raw > smoothed ? ATTACK : RELEASE);
    if (smoothed < 0.004) smoothed = 0;
    return smoothed;
  }

  return { level, dispose };
}
