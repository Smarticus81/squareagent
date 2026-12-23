/**
 * Own the actual Web Audio sources, including speech scheduled ahead of time.
 * Provider generation can finish seconds before the user hears its last word.
 */
export class RelayPlayback {
  private sources = new Set<AudioBufferSourceNode>();
  private gain: GainNode | null = null;
  private generating = false;
  private discard = false;
  private nextTime = 0;

  constructor(
    private readonly context: AudioContext,
    private readonly meter: MediaStreamAudioDestinationNode,
  ) {}

  get discarding() {
    return this.discard;
  }

  get remainingSeconds() {
    return Math.max(0, this.nextTime - this.context.currentTime);
  }

  enqueue(samples: Float32Array): boolean {
    if (this.discard || samples.length === 0) return false;
    this.generating = true;
    const ctx = this.context;
    if (!this.gain) {
      this.gain = ctx.createGain();
      this.gain.connect(ctx.destination);
      this.gain.connect(this.meter);
    }
    const buffer = ctx.createBuffer(1, samples.length, 24000);
    buffer.getChannelData(0).set(samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
    };
    // Add one small lead only at startup or after underrun. Moving every
    // chunk forward by a fixed lead can insert audible gaps between frames.
    const start = this.nextTime > ctx.currentTime ? this.nextTime : ctx.currentTime + 0.012;
    this.sources.add(source);
    source.start(start);
    this.nextTime = start + buffer.duration;
    return true;
  }

  finishTurn() {
    this.generating = false;
    this.discard = false;
  }

  interrupt(waitForTurnEnd: boolean) {
    // A local tap can beat Gemini's final packets. A provider interruption
    // is itself a boundary and the next audio already belongs to the reply.
    this.discard = waitForTurnEnd && this.generating;
    const now = this.context.currentTime;
    const stopAt = now + 0.005;
    if (this.gain) {
      this.gain.gain.setValueAtTime(1, now);
      this.gain.gain.linearRampToValueAtTime(0, stopAt);
      this.gain = null;
    }
    for (const source of this.sources) source.stop(stopAt);
    this.sources.clear();
    this.nextTime = 0;
  }
}
