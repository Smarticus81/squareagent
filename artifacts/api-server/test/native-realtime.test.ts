import { afterEach, describe, it, expect, vi } from "vitest";
import { buildNativeRealtimeSession, createNativeRealtimeSession } from "../src/lib/openai-native-realtime";
import { buildGeminiLiveSetupMessage, geminiUnavailableReason } from "../src/voice-pipelines/google/gemini-live";

import { relayKindForPath } from "../src/routes/ws-relay";

afterEach(() => vi.unstubAllGlobals());
describe("current voice session contracts", () => {
  it("dispatches each authenticated relay endpoint to its own provider", () => {
    expect(relayKindForPath("/api/realtime/gemini")).toBe("gemini");
    expect(relayKindForPath("/api/realtime/xai")).toBe("xai");
    expect(relayKindForPath("/api/realtime")).toBe("openai");
    expect(relayKindForPath("/api/realtime/unknown")).toBeNull();
  });
  it("uses native reasoning and the current GA shapes with compatible voices", () => {
    const session = buildNativeRealtimeSession({ instructions: "Ask before refunds", voice: "quartz", tools: [{ name: "wait_for_user" }, { name: "refund_payment" }] });
    expect(session.model).toBe("gpt-realtime-2.1"); expect(session.type).toBe("realtime");
    expect(session.reasoning).toEqual({ effort: "low" });
    expect(session.audio.output.voice).toBe("marin");
    expect(session.audio.input.turn_detection.type).toBe("semantic_vad");
    expect(session.tools).toEqual([{ name: "refund_payment" }]);
    expect(session.instructions).toContain("Ask before refunds");
  });
  it("exchanges SDP using the GA multipart interface and returns no credentials", async () => {
    const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
    const fetch = vi.fn().mockResolvedValue(new Response(sdp, { headers: { Location: "/v1/realtime/calls/rtc_test" } }));
    vi.stubGlobal("fetch", fetch);
    const session = buildNativeRealtimeSession({ instructions: "Venue rules" });
    const result = await createNativeRealtimeSession("server-only", session, sdp);
    expect(result).toMatchObject({ id: "rtc_test", model: "gpt-realtime-2.1", transport: { sdp } });
    expect(JSON.stringify(result)).not.toContain("server-only");
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/realtime/calls");
    expect(request.body.get("sdp")).toBe(sdp);
    expect(JSON.parse(request.body.get("session"))).toEqual(session);
    expect(request.headers["Content-Type"]).toBeUndefined();
  });
  it("rejects malformed handshakes before publishing a session", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("bad sdp")); vi.stubGlobal("fetch", fetch);
    await expect(createNativeRealtimeSession("key", buildNativeRealtimeSession({ instructions: "Test" }), "bad")).rejects.toThrow("SDP");
    expect(fetch).not.toHaveBeenCalled();
    await expect(createNativeRealtimeSession("key", buildNativeRealtimeSession({ instructions: "Test" }), "v=0\nm=audio")).rejects.toThrow("incomplete");
  });
  it("classifies Gemini startup failures without exposing raw upstream details", () => {
    const message = geminiUnavailableReason("Your prepayment credits are depleted. Private project info");
    expect(message).toContain("prepaid credits");
    expect(message).not.toContain("Private");
    expect(geminiUnavailableReason("an internal error")).toBeUndefined();
  });
  it("uses Gemini Live 1 thinking without legacy unsupported affective fields", () => {
    const message = buildGeminiLiveSetupMessage({ modelId: "gemini-live-1", capabilityProfile: "live_1", instructions: "Test", tools: [], voiceName: "Kore", thinkingLevel: "minimal", proactiveAudio: true, affectiveDialog: true }) as any;
    expect(message.setup.model).toBe("models/gemini-live-1");
    expect(message.setup.generationConfig.thinkingConfig.thinkingLevel).toBe("MINIMAL");
    expect(message.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
    expect(message.setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs).toBe(320);
    expect(message.setup.realtimeInputConfig.activityHandling).toBe("START_OF_ACTIVITY_INTERRUPTS");
    expect(message.setup.systemInstruction.parts[0].text).toContain("Vary pitch");
    const loud = buildGeminiLiveSetupMessage({ modelId: "gemini-live-1", capabilityProfile: "live_1", instructions: "", tools: [], noiseMode: "loud" }) as any;
    expect(loud.setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs).toBe(1100);
    expect(message.setup).not.toHaveProperty("enableAffectiveDialog");
    expect(message.setup).not.toHaveProperty("proactivity");
    expect(message.setup).not.toHaveProperty("tools");
    expect(message.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
  });
});
