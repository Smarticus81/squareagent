import { afterEach, describe, it, expect, vi } from "vitest";
import { createPresenceMeter } from "../src/presence-meter";

afterEach(() => vi.unstubAllGlobals());

describe("sound field", () => {
  it.each([16000, 24000, 48000])("isolates independent frequency bands at %i Hz and releases audio resources", sampleRate => {
    const data = new Uint8Array(256);
    const close = vi.fn(async () => {});
    const disconnect = vi.fn();
    vi.stubGlobal("AudioContext", class {
      sampleRate = sampleRate;
      resume = async () => {};
      close = close;
      createMediaStreamSource() { return { connect: vi.fn(), disconnect }; }
      createAnalyser() {
        return { frequencyBinCount: 256, getByteFrequencyData: (output: Uint8Array) => output.set(data), disconnect };
      }
    });
    const meter = createPresenceMeter({} as MediaStream)!;
    const bands = new Float32Array(3);
    expect(meter.level(bands)).toBe(0);
    [220, 900, 3400].forEach((freq, i) => {
      data.fill(0);
      data[Math.round(freq * 512 / sampleRate)] = 255;
      bands.fill(0);
      expect(meter.level(bands)).toBeGreaterThan(0);
      expect(Array.from(bands).map(x => x > 0)).toEqual([i === 0, i === 1, i === 2]);
    });
    data.fill(0);
    for (let i = 0; i < 96; i++) meter.level(bands);
    expect(meter.level(bands)).toBe(0);
    expect(Math.max(...bands)).toBeLessThan(.001);
    meter.dispose();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
  });
  it("keeps the screen usable without an analyser", () => {
    vi.stubGlobal("AudioContext", undefined);
    expect(createPresenceMeter({} as MediaStream)).toBeNull();
  });
});
