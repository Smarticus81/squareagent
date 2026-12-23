import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { readServerApiKey } from "../lib/api-keys";
import { clientIp, demoEnabled, demoRateLimitOk, executeMockBarTool, MOCK_BAR_PERSONA, MOCK_BAR_TOOLS, type MockOrderItem } from "../lib/demo-bar";
import { GEMINI_LIVE_MODEL } from "../lib/voice-models";
import { buildGeminiLiveSetupMessage, buildGeminiLiveUrl } from "../voice-pipelines/google/gemini-live";

const FRAME_BYTES = 320 * 2; // 20 ms of mono PCM16 at 16 kHz
const VOICE = "Aoede";

function sameOrigin(req: IncomingMessage) {
  try {
    const origin = new URL(req.headers.origin ?? "");
    if (origin.host === req.headers.host && origin.protocol === "https:") return true;
    return process.env.NODE_ENV !== "production" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  } catch {
    return false;
  }
}

// Dedicated public protocol. No profile, credentials, instructions, tools or
// model choices can be supplied by the browser, even for signed-in visitors.
export function createDemoUpgrade(active: Set<WebSocket>) {
  const server = new WebSocketServer({ noServer: true, maxPayload: FRAME_BYTES, perMessageDeflate: false });
  return (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!sameOrigin(req) || req.url?.includes("?") || !demoEnabled() || !readServerApiKey("gemini")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    server.handleUpgrade(req, socket, head, client => {
      if (!demoRateLimitOk(clientIp(req))) {
        client.on("error", () => client.terminate());
        client.close(4429, "Demo limit reached");
        return;
      }
      active.add(client);
      client.once("close", () => active.delete(client));
      startDemo(client);
    });
  };
}

function startDemo(client: WebSocket) {
  const ticket: MockOrderItem[] = [];
  const upstream = new WebSocket(buildGeminiLiveUrl(), { perMessageDeflate: false, handshakeTimeout: 8000 });
  const send = (message: object) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  };
  let ready = false;
  let closed = false;
  const finish = (code = 1011) => {
    if (closed) return;
    closed = true;
    clearTimeout(startup);
    clearTimeout(duration);
    clearTimeout(idle);
    upstream.terminate();
    if (client.readyState === WebSocket.OPEN) client.close(code);
  };
  const startup = setTimeout(() => finish(), 10_000);
  const duration = setTimeout(() => finish(1000), 3 * 60_000);
  const idle = setTimeout(() => finish(1000), 45_000);
  client.on("close", () => finish());
  client.on("error", () => finish());
  upstream.on("error", () => finish());
  upstream.on("close", code => {
    if (!closed) console.warn("[GeminiDemo] Provider closed", { code, ready });
    finish();
  });

  upstream.on("open", () => {
    upstream.send(JSON.stringify(buildGeminiLiveSetupMessage({
      modelId: GEMINI_LIVE_MODEL,
      voiceName: VOICE,
      capabilityProfile: "live_1",
      thinkingLevel: "minimal",
      silenceDurationMs: 240,
      // In-memory tools finish synchronously. Continue the same turn with
      // their result instead of starting a second turn for the confirmation.
      toolBehavior: "BLOCKING",
      tools: MOCK_BAR_TOOLS,
      instructions: MOCK_BAR_PERSONA + `
Use a warm, lively voice, an easy smile in your tone and a quick, relaxed cadence. Give the drink name a little emphasis. Listen first, then respond in the guest's language. Pause for their next order instead of filling silence. If they cut in, drop the previous sentence and follow their latest request.`,
    })));
  });

  // Limit the rate even if a caller bypasses browser capture. Allow short
  // network bursts but never let a backlog turn into seconds of stale speech.
  let credit = 50;
  let last = Date.now();
  client.on("message", (data, binary) => {
    const now = Date.now();
    credit = Math.min(50, credit + (now - last) / 19) - 1;
    last = now;
    if (!ready || !binary || !Buffer.isBuffer(data) || data.length !== FRAME_BYTES || credit < 0) {
      finish(1008);
      return;
    }
    if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 64_000) return finish();
    upstream.send(JSON.stringify({ realtimeInput: { audio: {
      data: data.toString("base64"), mimeType: "audio/pcm;rate=16000",
    } } }));
  });

  upstream.on("message", raw => {
    if (closed || client.readyState !== WebSocket.OPEN) return;
    try {
      const event = JSON.parse(raw.toString());
      if (event.error || event.goAway || client.bufferedAmount > 512_000) return finish();
      if (event.setupComplete) {
        clearTimeout(startup);
        ready = true;
        send({ type: "ready", model: GEMINI_LIVE_MODEL, voice: VOICE });
      }
      const content = event.serverContent;
      if (content?.interrupted) send({ type: "interrupted" });
      if (content?.inputTranscription?.text) {
        idle.refresh();
        send({ type: "input", text: content.inputTranscription.text });
      }
      // The interrupted envelope may contain the last audio of the old turn.
      if (content?.interrupted) return;
      const calls = event.toolCall?.functionCalls;
      if (calls?.length) {
        const functionResponses = calls.map(({ id, name, args }: { id: string; name: string; args?: Record<string, unknown> }) => {
          const { result } = executeMockBarTool(ticket, name, args ?? {});
          return { id, name, response: { result } };
        });
        upstream.send(JSON.stringify({ toolResponse: { functionResponses } }));
        send({ type: "order", items: ticket });
      }
      if (content?.outputTranscription?.text) send({ type: "output", text: content.outputTranscription.text });
      for (const part of content?.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) client.send(Buffer.from(part.inlineData.data, "base64"));
      }
      if (content?.turnComplete) send({ type: "done" });
    } catch {
      finish();
    }
  });
}
