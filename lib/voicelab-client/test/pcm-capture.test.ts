import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, it, expect } from "vitest";

const script = readFileSync(new URL("../../../artifacts/voice-agent-pwa/public/audio/pcm-capture.js", import.meta.url), "utf8");
describe("relay microphone capture", () => {
  it.each([16000, 24000, 48000])("emits lossless 20ms frames at %iHz across worklet quantum boundaries", sampleRate => {
    const frames: Float32Array[] = []; let Processor: any;
    runInNewContext(script, { sampleRate, Float32Array, AudioWorkletProcessor: class { port = { postMessage: (frame: Float32Array) => frames.push(frame.slice()) }; }, registerProcessor: (_name: string, ctor: any) => { Processor = ctor; } });
    const processor = new Processor();
    for (let quantum = 0; quantum < 100; quantum++) {
      const samples = Float32Array.from({ length: 128 }, (_, index) => (quantum * 128 + index) / 16384);
      expect(processor.process([[samples]])).toBe(true);
    }
    const frameSize = sampleRate * .02;
    expect(frames).toHaveLength(Math.floor(12800 / frameSize));
    expect(frames.every(frame => frame.length === frameSize)).toBe(true);
    const received = frames.flatMap(frame => Array.from(frame));
    expect(received).toEqual(Array.from({ length: received.length }, (_, index) => index / 16384));
    expect(processor.process([])).toBe(true);
  });
});
