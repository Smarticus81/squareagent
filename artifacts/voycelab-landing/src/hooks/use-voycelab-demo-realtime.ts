import { useCallback, useEffect, useRef, useState } from "react";
import pcmCaptureUrl from "@workspace/voicelab-client/pcm-capture.js?url&no-inline";
import { RelayPlayback } from "@workspace/voicelab-client/relay-playback";

type DemoAgentState = "idle" | "connecting" | "listening" | "speaking" | "error";
interface DemoOrderItem {
  name: string;
  price: number;
  quantity: number;
}

const unavailable = "Voice is unavailable right now. Try again or explore an example below.";

// One output frame per 20 ms worklet message. Integrate over each input
// interval, including its fractional edges on 44.1 kHz devices.
function pcm16(frame: Float32Array) {
  const pcm = new Int16Array(320);
  const ratio = frame.length / pcm.length;
  for (let i = 0; i < pcm.length; i++) {
    const left = i * ratio;
    const right = (i + 1) * ratio;
    let sum = 0;
    for (let j = Math.floor(left); j < right && j < frame.length; j++) {
      sum += frame[j] * (Math.min(right, j + 1) - Math.max(left, j));
    }
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(sum * 32768 / ratio)));
  }
  return pcm;
}

export function useVoycelabDemoRealtime() {
  const [agentState, setAgentState] = useState<DemoAgentState>("idle");
  const [input, setInput] = useState("");
  const [reply, setReply] = useState("");
  const [error, setError] = useState("");
  const [microphone, setMicrophone] = useState<MediaStream | null>(null);
  const [assistantStream, setAssistantStream] = useState<MediaStream | null>(null);
  const [order, setOrder] = useState<DemoOrderItem[]>([]);
  const current = useRef<{ stop: () => void; interrupt: () => void } | null>(null);

  const disconnect = useCallback(() => {
    current.current?.stop();
    setAgentState("idle");
    setError("");
  }, []);

  useEffect(() => {
    const stop = () => current.current?.stop();
    window.addEventListener("pagehide", disconnect);
    return () => {
      window.removeEventListener("pagehide", disconnect);
      stop();
    };
  }, [disconnect]);

  const connect = useCallback(async () => {
    if (current.current) return;
    setError("");
    setInput("");
    setReply("");
    setOrder([]);
    setAgentState("connecting");

    let context: AudioContext | undefined;
    let mic: MediaStream | undefined;
    let meter: MediaStreamAudioDestinationNode | undefined;
    let processor: AudioWorkletNode | undefined;
    let socket: WebSocket | undefined;
    let playback: RelayPlayback | undefined;
    let timeout: number | undefined;
    let endOfPlayback: number | undefined;
    let ready = false;
    let nextInput = true;
    let nextOutput = true;
    let speaking = false;
    let voicedFrames = 0;

    // Each attempt owns its devices. A delayed permission result or socket
    // callback from a dismissed demo must never replace a newer connection.
    const stop = () => {
      if (current.current !== session) return;
      current.current = null;
      clearTimeout(timeout);
      clearTimeout(endOfPlayback);
      processor?.port.close();
      processor?.disconnect();
      mic?.getTracks().forEach(track => track.stop());
      meter?.stream.getTracks().forEach(track => track.stop());
      playback?.interrupt(false);
      socket?.close();
      void context?.close().catch(() => {});
      setMicrophone(null);
      setAssistantStream(null);
    };
    const fail = (message = unavailable) => {
      if (current.current !== session) return;
      stop();
      setError(message);
      setAgentState("error");
    };
    const listen = () => {
      speaking = false;
      voicedFrames = 0;
      setAgentState("listening");
    };
    const cut = (local: boolean) => {
      clearTimeout(endOfPlayback);
      playback?.interrupt(local);
      nextInput = nextOutput = true;
      setReply("");
      listen();
    };
    const session = { stop, interrupt: () => cut(true) };
    current.current = session;

    try {
      const ctx = context = new AudioContext({ latencyHint: "interactive" });
      // Unlock output inside the click gesture, in parallel with mic permission.
      const init = Promise.all([ctx.resume(), ctx.audioWorklet.addModule(pcmCaptureUrl)]);
      const capture = navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      }).then(stream => {
        if (current.current !== session) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        mic = stream;
        stream.getAudioTracks()[0].onended = () => fail("Your microphone disconnected. Reconnect it and try again.");
      });
      await Promise.all([init, capture]);
      if (current.current !== session || !mic) return;

      setMicrophone(mic);
      meter = ctx.createMediaStreamDestination();
      setAssistantStream(meter.stream);
      const queue = playback = new RelayPlayback(ctx, meter);
      const url = new URL("/api/realtime/demo/gemini", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = socket = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      timeout = window.setTimeout(() => fail(), 12000);

      processor = new AudioWorkletNode(ctx, "voycelab-pcm", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
      processor.onprocessorerror = () => fail();
      processor.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        if (current.current !== session || !ready || ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 32000) return fail();
        ws.send(pcm16(data));
        // Keep capturing during playback. Three voiced frames stop even speech
        // queued after Gemini has finished generating and can no longer cancel it.
        if (speaking) {
          let energy = 0;
          for (const sample of data) energy += sample * sample;
          voicedFrames = energy / data.length > 0.022 ** 2 ? voicedFrames + 1 : 0;
          if (voicedFrames >= 3) cut(true);
        }
      };
      ctx.createMediaStreamSource(mic).connect(processor);

      ws.onclose = event => {
        if (current.current !== session) return;
        if (event.code === 1000 && ready) {
          stop();
          setAgentState("idle");
        } else {
          fail(event.code === 4429 ? "Too many demos from this network. Try again in a few minutes." : unavailable);
        }
      };
      ws.onerror = () => fail();
      ws.onmessage = ({ data }) => {
        if (current.current !== session) return;
        if (data instanceof ArrayBuffer) {
          if (!queue.enqueue(Float32Array.from(new Int16Array(data), x => x / 32768))) return;
          if (!speaking) {
            speaking = true;
            setAgentState("speaking");
          }
          clearTimeout(endOfPlayback);
          endOfPlayback = window.setTimeout(listen, queue.remainingSeconds * 1000 + 60);
          return;
        }
        const event = JSON.parse(data);
        switch (event.type) {
          case "ready":
            clearTimeout(timeout);
            ready = true;
            listen();
            break;
          case "interrupted":
            cut(false);
            break;
          case "input":
            if (nextInput) {
              if (speaking) cut(true);
              setReply("");
              setInput(event.text);
              nextInput = false;
            } else setInput(previous => previous + event.text);
            break;
          case "output":
            if (queue.discarding) break;
            if (nextOutput) {
              setReply(event.text);
              nextOutput = false;
            } else setReply(previous => previous + event.text);
            break;
          case "order":
            setOrder(event.items);
            break;
          case "done":
            queue.finishTurn();
            nextInput = nextOutput = true;
            break;
        }
      };
    } catch (err) {
      const permission = err instanceof DOMException && ["NotAllowedError", "NotFoundError", "NotReadableError"].includes(err.name);
      fail(permission ? "Allow microphone access in your browser to talk to Nova." : unavailable);
    }
  }, []);

  return {
    agentState, input, reply, error, assistantStream, microphone, order,
    orderTotal: order.reduce((sum, item) => sum + item.price * item.quantity, 0),
    connect, disconnect, interrupt: () => current.current?.interrupt(),
    isLive: agentState !== "idle" && agentState !== "error",
  };
}
