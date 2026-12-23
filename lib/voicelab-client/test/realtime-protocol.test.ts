import { describe, it, expect, vi } from "vitest";
import { RealtimeProtocol } from "../src/live-protocol";

describe("GA Realtime transport", () => {
  it("normalizes current audio events and leaves transcript evidence intact", () => {
    const protocol = new RealtimeProtocol(() => {});
    expect(protocol.receive({ type: "response.output_audio_transcript.done", transcript: "Done" })).toEqual([{ type: "response.audio_transcript.done", transcript: "Done" }]);
    expect(protocol.receive({ type: "response.output_audio.delta", delta: "pcm" })[0].type).toBe("response.audio.delta");
  });
  it.each([true, false])("continues a tool batch exactly once when response completion happens before results: %s", earlyCompletion => {
    const write = vi.fn();
    const protocol = new RealtimeProtocol(write);
    protocol.receive({ type: "response.created" });
    for (const call_id of ["a", "b"]) protocol.receive({ type: "response.function_call_arguments.done", call_id });
    if (earlyCompletion) protocol.receive({ type: "response.done" });
    for (const call_id of ["a", "b"]) {
      protocol.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id, output: "ok" } });
      protocol.send({ type: "response.create" });
    }
    if (!earlyCompletion) protocol.receive({ type: "response.done" });
    expect(write.mock.calls.filter(([event]) => event.type === "response.create")).toHaveLength(1);
    protocol.receive({ type: "response.done" });
    expect(write.mock.calls.filter(([event]) => event.type === "response.create")).toHaveLength(1);
    expect(write.mock.calls.filter(([event]) => event.item?.type === "function_call_output")).toHaveLength(2);
  });
  it("deduplicates tool dispatch and ignores results from an old session", () => {
    const write = vi.fn(); const protocol = new RealtimeProtocol(write);
    const call = { type: "response.function_call_arguments.done", call_id: "a", name: "refund_payment" };
    expect(protocol.receive(call)).toHaveLength(1); expect(protocol.receive(call)).toHaveLength(0);
    protocol.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: "old" } });
    expect(write).not.toHaveBeenCalled();
  });
  it("clears buffered WebRTC speech even after generation has completed", () => {
    const write = vi.fn(); const protocol = new RealtimeProtocol(write);
    protocol.send({ type: "response.cancel" });
    expect(write.mock.calls.map(([event]) => event.type)).toEqual(["output_audio_buffer.clear"]);
    protocol.receive({ type: "response.created" }); write.mockClear();
    protocol.send({ type: "response.cancel" });
    expect(write.mock.calls.map(([event]) => event.type)).toEqual(["response.cancel", "output_audio_buffer.clear"]);
    expect(protocol.receive({ type: "error", error: { code: "response_cancel_not_active" } })).toEqual([]);
  });
  it("translates the wake greeting and does not send Live-only shutdown events", () => {
    const write = vi.fn(); const protocol = new RealtimeProtocol(write);
    protocol.send({ type: "session.commentary.append", content: "Hello" });
    expect(write).toHaveBeenCalledWith({ type: "response.create", response: { instructions: "Hello" } });
    protocol.send({ type: "session.close" }); expect(write).toHaveBeenCalledTimes(1);
  });
});
