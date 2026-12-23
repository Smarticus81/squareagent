import WebSocket from "ws";
import { buildGeminiLiveSetupMessage, buildGeminiLiveUrl } from "../voice-pipelines/google/gemini-live";
import { GEMINI_LIVE_MODEL } from "./voice-models";

/** Preview the selected voice on the actual conversation model, not a separate TTS model. */
export function renderGeminiLivePreview(voiceName: string, text: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(buildGeminiLiveUrl());
    const chunks: Buffer[] = [];
    let settled = false;
    let size = 0;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      if (error) reject(error);
      else if (!size) reject(new Error("Gemini Live returned no preview audio"));
      else resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => finish(new Error("Gemini Live preview timed out")), 20000);
    ws.on("open", () => ws.send(JSON.stringify(buildGeminiLiveSetupMessage({ modelId: GEMINI_LIVE_MODEL, instructions: "Record one short voice sample, warmly and naturally. No additional commentary.", tools: [], voiceName, thinkingLevel: "minimal", capabilityProfile: "live_1" }))));
    ws.on("message", raw => {
      let event: any;
      try { event = JSON.parse(raw.toString()); } catch { finish(new Error("Invalid Gemini Live message")); return; }
      if (event.error) { finish(new Error("Gemini Live preview rejected")); return; }
      if (event.setupComplete) ws.send(JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text: `Say exactly: ${text}` }] }], turnComplete: true } }));
      for (const part of event.serverContent?.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) {
          const bytes = Buffer.from(part.inlineData.data, "base64");
          size += bytes.length;
          if (size > 24000 * 2 * 20) { finish(new Error("Gemini Live preview exceeded duration limit")); return; }
          chunks.push(bytes);
        }
      }
      if (event.serverContent?.turnComplete) finish();
    });
    ws.on("error", () => finish(new Error("Gemini Live preview connection failed")));
    ws.on("close", () => { if (!settled) finish(new Error("Gemini Live preview closed early")); });
  });
}
