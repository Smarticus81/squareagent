import { describe, it, expect, vi } from "vitest";
import { RelayPlayback } from "../src/relay-playback";

function playback() {
  const source = () => ({ start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), onended: null as null | (() => void) });
  const nodes: ReturnType<typeof source>[] = [];
  const ramp = vi.fn();
  const context = {
    currentTime: 1,
    createGain: () => ({ connect: vi.fn(), gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: ramp } }),
    createBuffer: (_: number, size: number, rate: number) => ({ duration: size / rate, getChannelData: () => new Float32Array(size) }),
    createBufferSource: () => { const node = source(); nodes.push(node); return node; },
  };
  const queue = new RelayPlayback(context as unknown as AudioContext, {} as MediaStreamAudioDestinationNode);
  const frame = new Float32Array(4800);
  return { queue, context, nodes, frame, ramp };
}

describe("relay barge-in", () => {
  it("fades and stops both playing and scheduled audio, then starts the reply immediately", () => {
    const { queue, context, frame, nodes, ramp } = playback();
    queue.enqueue(frame);
    queue.enqueue(frame);
    expect(nodes[1].start).toHaveBeenCalledWith(1.212);
    context.currentTime = 1.1;
    queue.interrupt(false);
    expect(ramp).toHaveBeenCalledWith(0, expect.closeTo(1.105));
    for (const n of nodes) expect(n.stop).toHaveBeenCalledWith(expect.closeTo(1.105));
    expect(queue.remainingSeconds).toBe(0);
    expect(queue.enqueue(frame)).toBe(true);
    expect(nodes[2].start).toHaveBeenCalledWith(expect.closeTo(1.112));
  });
  it("blocks late frames after tapping but accepts the next turn", () => {
    const { queue, frame } = playback();
    queue.enqueue(frame);
    queue.interrupt(true);
    expect(queue.enqueue(frame)).toBe(false);
    queue.finishTurn();
    expect(queue.enqueue(frame)).toBe(true);
  });
  it("can interrupt buffered speech after generation ends without muting the next reply", () => {
    const { queue, frame, nodes } = playback();
    queue.enqueue(frame);
    queue.finishTurn();
    queue.interrupt(true);
    expect(nodes[0].stop).toHaveBeenCalledOnce();
    expect(queue.enqueue(frame)).toBe(true);
  });
  it("doesn't stop a completed source a second time", () => {
    const { queue, frame, nodes } = playback();
    queue.enqueue(frame);
    nodes[0].onended?.();
    queue.interrupt(false);
    expect(nodes[0].stop).not.toHaveBeenCalled();
  });
});
