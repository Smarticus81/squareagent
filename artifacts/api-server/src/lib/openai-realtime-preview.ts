import WebSocket from "ws";
import { requireServerApiKey } from "./api-keys";
import { buildNativeRealtimeSession } from "./openai-native-realtime";
import { OPENAI_REALTIME_MODEL } from "./voice-models";

export function renderRealtimePreview(voice: string, text: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(OPENAI_REALTIME_MODEL)}`, { headers: { Authorization: `Bearer ${requireServerApiKey("openai").value}` } });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); ws.terminate();
      if (error) reject(error); else if (!size) reject(new Error("Realtime preview returned no audio")); else resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => finish(new Error("Realtime preview timed out")), 20000);
    ws.on("message", raw => {
      let event: any;
      try { event = JSON.parse(raw.toString()); } catch { return; }
      if (event.type === "session.created") {
        const session = buildNativeRealtimeSession({ instructions: "Record a short voice sample. Speak warmly and naturally.", voice });
        ws.send(JSON.stringify({ type: "session.update", session: { ...session, audio: { ...session.audio, input: { turn_detection: null }, output: { ...session.audio.output, format: { type: "audio/pcm", rate: 24000 } } } } }));
      }
      if (event.type === "session.updated") ws.send(JSON.stringify({ type: "response.create", response: { instructions: `Say exactly: ${text}` } }));
      if (event.type === "response.output_audio.delta") {
        const bytes = Buffer.from(event.delta, "base64"); size += bytes.length;
        if (size > 24000 * 2 * 20) { finish(new Error("Realtime preview exceeded duration limit")); return; }
        chunks.push(bytes);
      }
      if (event.type === "response.done") finish(event.response?.status === "failed" ? new Error("Realtime preview generation failed") : undefined);
      if (event.type === "error") finish(new Error("Realtime preview rejected"));
    });
    ws.on("error", () => finish(new Error("Realtime preview connection failed")));
    ws.on("close", () => { if (!settled) finish(new Error("Realtime preview closed early")); });
  });
}
