import { useCallback, useEffect, useRef, useState } from "react";

const auditions = new EventTarget();
export type PreviewState = "idle" | "loading" | "playing" | "error";
/** One audition at a time, with cancellation and object-URL cleanup. */
export function useVoicePreview(provider: string, voice: string) {
  const [state, setState] = useState<PreviewState>("idle");
  const resource = useRef<{ controller?: AbortController; audio?: HTMLAudioElement; url?: string }>({});
  const stop = useCallback(() => {
    resource.current.controller?.abort();
    if (resource.current.audio) auditions.dispatchEvent(new CustomEvent("sample", { detail: null }));
    resource.current.audio?.pause();
    if (resource.current.audio) resource.current.audio.src = "";
    if (resource.current.url) URL.revokeObjectURL(resource.current.url);
    resource.current = {};
    setState("idle");
  }, []);
  useEffect(() => {
    auditions.addEventListener("start", stop);
    return () => { auditions.removeEventListener("start", stop); stop(); };
  }, [stop, provider, voice]);
  const toggle = async () => {
    if (state === "playing" || state === "loading") { stop(); return; }
    auditions.dispatchEvent(new Event("start"));
    const controller = new AbortController();
    resource.current.controller = controller;
    setState("loading");
    try {
      const token = localStorage.getItem("voycelab_token");
      const response = await fetch(`/api/v1/voice-pipelines/${encodeURIComponent(provider)}/sample?voice=${encodeURIComponent(voice)}`, { signal: controller.signal, headers: token ? { Authorization: `Bearer ${token}` } : undefined });
      if (!response.ok) throw new Error("Voice preview unavailable");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      resource.current = { controller, audio, url };
      audio.onended = stop;
      audio.onerror = () => { stop(); setState("error"); };
      await audio.play();
      if (controller.signal.aborted) return;
      setState("playing");
      // Chromium can expose an already-playing media element without rerouting
      // playback. Other browsers still have the play/pause and voice indicators.
      let stream: MediaStream | undefined;
      try { stream = (audio as HTMLAudioElement & {captureStream?: () => MediaStream}).captureStream?.(); } catch {}
      auditions.dispatchEvent(new CustomEvent("sample", { detail: { voice, stream } }));
    } catch {
      if (controller.signal.aborted) return;
      stop(); setState("error");
    }
  };
  return { state, toggle };
}

type Sample = { voice: string; stream?: MediaStream };
export function useAudition() {
  const [sample, setSample] = useState<Sample | null>(null);
  useEffect(() => {
    function update(e: Event) { setSample((e as CustomEvent<Sample | null>).detail); }
    auditions.addEventListener("sample", update);
    return () => auditions.removeEventListener("sample", update);
  }, []);
  return sample;
}
