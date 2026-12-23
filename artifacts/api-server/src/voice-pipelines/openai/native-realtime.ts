import type { VoicePipelineSessionContext, VoicePipelineSession } from "@workspace/voicelab-core/voice-pipeline";
import { OpenAiRealtimeWebRtcAdapter } from "./realtime-webrtc";
import { requireServerApiKey } from "../../lib/api-keys";
import { buildNativeRealtimeSession, createNativeRealtimeSession } from "../../lib/openai-native-realtime";

// Shares credential and capability behavior with the direct Live connection.
export class OpenAiNativeRealtimeAdapter extends OpenAiRealtimeWebRtcAdapter {
  readonly provider = "openai_realtime_native" as const;
  readonly displayName = "OpenAI GPT-Realtime 2.1";
  readonly supportsServerVAD = true;
  readonly supportsTurnDetection = true;
  readonly supportsNoiseSuppression = true;
  async createSession(ctx: VoicePipelineSessionContext): Promise<VoicePipelineSession> {
    const data = await createNativeRealtimeSession(requireServerApiKey("openai").value, buildNativeRealtimeSession({
      instructions: ctx.instructions, tools: ctx.providerOptions.tools as unknown[], voice: ctx.providerOptions.voice,
      noiseMode: String(ctx.providerOptions.noiseMode ?? "standard"),
    }), ctx.providerOptions.sdp as string);
    return { sessionId: data.id, provider: this.provider, clientHandshake: { kind: "sdp_answer", payload: { ...data } }, capabilities: { nativeAudio: true, realtimeToolCalling: true, bargeIn: true, serverVAD: true } };
  }
}
