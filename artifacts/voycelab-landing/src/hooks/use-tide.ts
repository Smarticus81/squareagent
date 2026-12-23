import { useCallback, useEffect, useRef, useState } from "react";

// A quiet, user-initiated soundscape. The audio graph never touches microphone audio.
export function useTide() {
  const [playing, setPlaying] = useState(false);
  const graph = useRef<{ ctx: AudioContext; master: GainNode } | null>(null);
  const stop = useCallback(() => {
    const audio = graph.current;
    graph.current = null;
    if (!audio) return;
    const {ctx,master} = audio;
    master.gain.cancelScheduledValues(ctx.currentTime);
    master.gain.setTargetAtTime(0, ctx.currentTime, .045);
    window.setTimeout(() => void ctx.close(), 300);
    setPlaying(false);
  }, []);
  useEffect(() => {
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", hide);
    return () => { document.removeEventListener("visibilitychange", hide); stop(); };
  }, [stop]);
  function start() {
    const ctx = new AudioContext();
    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    graph.current = {ctx, master};
    const noise = ctx.createBuffer(1, ctx.sampleRate * 5, ctx.sampleRate);
    const samples = noise.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    const foam = ctx.createBufferSource();
    foam.buffer = noise;
    foam.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 490;
    foam.connect(filter).connect(master);
    foam.start();
    const tide = ctx.createOscillator();
    tide.frequency.value = .087;
    const swell = ctx.createGain();
    swell.gain.value = 320;
    tide.connect(swell).connect(filter.frequency);
    tide.start();
    for (const hz of [146.83,220,293.8,369.99,440.4]) {
      const tone = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 8 / hz;
      tone.frequency.value = hz;
      tone.connect(gain).connect(master);
      tone.start();
    }
    master.gain.setTargetAtTime(.23, ctx.currentTime, .54);
    setPlaying(true);
    void ctx.resume().catch(() => { if (graph.current?.ctx === ctx) stop(); });
  }
  return {playing, stop, toggle: playing ? stop : start};
}
