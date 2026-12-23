import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { createDemoUpgrade } from "../src/routes/gemini-demo";

const close: (() => void)[] = [];
afterEach(() => {
  while (close.length) close.pop()!();
  vi.unstubAllEnvs();
});

async function fixture() {
  const google = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(google, "listening");
  vi.stubEnv("GOOGLE_GEMINI_API_KEY", "fixture-key");
  vi.stubEnv("GEMINI_LIVE_ENDPOINT_OVERRIDE", "ws://127.0.0.1:" + (google.address() as AddressInfo).port);
  vi.stubEnv("VOYCELAB_DEMO_ENABLED", "1");
  const server = createServer();
  const active = new Set<WebSocket>();
  server.on("upgrade", createDemoUpgrade(active));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "127.0.0.1:" + (server.address() as AddressInfo).port;
  close.push(() => {
    for (const ws of [...active, ...google.clients]) ws.terminate();
    google.close();
    server.close();
  });

  const connect = (origin = "https://" + host, query = "") =>
    new WebSocket("ws://" + host + "/api/realtime/demo/gemini" + query, { origin });
  async function start() {
    const client = connect();
    const [provider] = await once(google, "connection") as [WebSocket];
    const setup = JSON.parse(String((await once(provider, "message"))[0])).setup;
    provider.send(JSON.stringify({ setupComplete: {} }));
    const ready = JSON.parse(String((await once(client, "message"))[0]));
    expect(ready).toEqual({ type: "ready", model: "gemini-live-1", voice: "Aoede" });
    return { provider, client, setup };
  }
  return { google, active, connect, start };
}

describe("public Nova demo", () => {
  it("streams PCM, isolates tickets, drops interrupted audio and accepts a follow-up", async () => {
    const { active, start } = await fixture();
    const { client, provider, setup } = await start();
    expect(setup.model).toBe("models/gemini-live-1");
    expect(setup.realtimeInputConfig.activityHandling).toBe("START_OF_ACTIVITY_INTERRUPTS");
    expect(setup.generationConfig.thinkingConfig.thinkingLevel).toBe("MINIMAL");
    for (const tool of setup.tools[0].functionDeclarations) expect(tool.behavior).toBe("BLOCKING");
    expect(setup.tools[0].functionDeclarations.map((t: { name: string }) => t.name)).toEqual([
      "add_item", "remove_item", "get_order", "clear_order", "submit_order", "search_menu",
    ]);
    const audio = Buffer.alloc(640, 12);
    client.send(audio);
    expect(JSON.parse(String((await once(provider, "message"))[0])).realtimeInput.audio)
      .toEqual({ mimeType: "audio/pcm;rate=16000", data: audio.toString("base64") });
    const call = async (c: WebSocket, p: WebSocket, name: string, quantity = 1) => {
      const ticket = once(c, "message");
      const response = once(p, "message");
      p.send(JSON.stringify({ toolCall: { functionCalls: [{ name, id: "id-" + name, args: { item_name: "Old Fashioned", quantity } }] } }));
      const answer = JSON.parse(String((await response)[0])).toolResponse.functionResponses[0];
      expect(answer).toMatchObject({ id: "id-" + name, name });
      return JSON.parse(String((await ticket)[0])).items;
    };
    expect(await call(client, provider, "add_item", 2)).toMatchObject([{ quantity: 2, price: 14 }]);
    const other = await start();
    expect(await call(other.client, other.provider, "get_order")).toEqual([]);
    const turn = (byte: number, interrupted: boolean) => JSON.stringify({ serverContent: {
      interrupted, modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(48, byte).toString("base64") } }] },
    } });
    provider.send(turn(1, true));
    expect(JSON.parse(String((await once(client, "message"))[0]))).toEqual({ type: "interrupted" });
    expect(await call(client, provider, "remove_item")).toMatchObject([{ quantity: 1 }]);
    provider.send(turn(2, false));
    const [frame, binary] = await once(client, "message");
    expect(binary).toBe(true);
    expect(frame).toEqual(Buffer.alloc(48, 2));
    expect(await call(client, provider, "submit_order")).toEqual([]);
    client.close();
    await once(provider, "close");
    expect(active.size).toBe(1);
    other.client.close();
    await once(other.provider, "close");
    expect(active.size).toBe(0);
  });

  it("rejects unrelated origins, overrides and disabled demos before opening a provider socket", async () => {
    const { google, connect } = await fixture();
    const rejected = async (socket: WebSocket) => {
      const [err] = await once(socket, "error");
      expect(err.message).toContain("403");
    };
    await rejected(connect("https://unrelated.invalid"));
    await rejected(connect(undefined, "?venueId=3"));
    vi.stubEnv("VOYCELAB_DEMO_ENABLED", "false");
    await rejected(connect());
    expect(google.clients.size).toBe(0);
  });

  it("never relays arbitrary client instructions or tools and honors the demo budget", async () => {
    const { start, connect } = await fixture();
    const { client, provider } = await start();
    const spy = vi.fn();
    provider.on("message", spy);
    client.send(JSON.stringify({ toolResponse: {}, setup: { model: "other" } }));
    expect((await once(client, "close"))[0]).toBe(1008);
    expect(spy).not.toHaveBeenCalled();
    vi.stubEnv("VOYCELAB_DEMO_RATE_MAX", "0");
    expect((await once(connect(), "close"))[0]).toBe(4429);
  });
});
