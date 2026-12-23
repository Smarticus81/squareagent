import { sanitizeLiveVoice } from "./openai-realtime";
import { validLiveSdp } from "./openai-live";
import { OPENAI_REALTIME_MODEL } from "./voice-models";

const REALTIME_VOICES = new Set(["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"]);
export function buildNativeRealtimeSession(options: { instructions: string; tools?: unknown[]; voice?: unknown; noiseMode?: string }) {
  const voice = sanitizeLiveVoice(options.voice);
  return {
    type: "realtime", model: OPENAI_REALTIME_MODEL,
    instructions: `${options.instructions}\nSpeak warmly, naturally and briefly. Let the user interrupt. For unclear speech ask one short clarification. Execute one business command at a time and wait for its result before issuing another write. Never announce a successful action before its command returns success.`,
    output_modalities: ["audio"], reasoning: { effort: "low" },
    tools: (options.tools ?? []).filter((tool: any) => tool.name !== "wait_for_user"), tool_choice: "auto",
    audio: {
      input: {
        transcription: { model: "gpt-4o-transcribe" },
        noise_reduction: { type: "near_field" },
        // A deliberate tap mode leaves turn completion to the client.
        turn_detection: options.noiseMode === "loud"
          ? { type: "server_vad", threshold: .7, prefix_padding_ms: 300, silence_duration_ms: 650, create_response: true, interrupt_response: true }
          : { type: "semantic_vad", eagerness: "high", create_response: true, interrupt_response: true },
      },
      output: { voice: REALTIME_VOICES.has(voice) ? voice : "marin" },
    },
  };
}

/** Unified GA interface: credentials and authoritative configuration stay on the server. */
export async function createNativeRealtimeSession(apiKey: string, session: ReturnType<typeof buildNativeRealtimeSession>, sdp: string) {
  if (!validLiveSdp(sdp)) throw new Error("A valid audio SDP offer is required");
  const form = new FormData();
  form.set("sdp", sdp);
  form.set("session", JSON.stringify(session));
  const response = await fetch("https://api.openai.com/v1/realtime/calls", {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`OpenAI Realtime session creation failed (HTTP ${response.status})`);
  const answer = await response.text();
  if (!validLiveSdp(answer)) throw new Error("OpenAI Realtime returned an incomplete session handshake");
  const id = response.headers.get("Location")?.split("/").pop();
  if (!id) throw new Error("OpenAI Realtime returned no session identifier");
  return { id, model: OPENAI_REALTIME_MODEL, transport: { type: "webrtc", sdp: answer } };
}
