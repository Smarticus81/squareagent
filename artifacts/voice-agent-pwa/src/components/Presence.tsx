import { useEffect, useRef } from "react";
import { mountOrb, mountWater, type PresenceState } from "@workspace/voicelab-client/scene";
export type { PresenceState } from "@workspace/voicelab-client/scene";

export function Horizon() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => mountWater(ref.current!), []);
  return <div className="tidal-sky" aria-hidden="true"><canvas ref={ref} /></div>;
}

interface Props {
  state: PresenceState;
  remoteStream: MediaStream | null;
  onTap: () => void;
  label: string;
}

export function Presence({ state, remoteStream, onTap, label }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const orb = useRef<ReturnType<typeof mountOrb> | null>(null);
  useEffect(() => {
    orb.current = mountOrb(ref.current!);
    return () => orb.current?.dispose();
  }, []);
  useEffect(() => { orb.current?.listen(remoteStream); }, [remoteStream]);
  return (
    <button className={`tidal-orb is-${state}`} data-waves="" onClick={onTap} aria-label={label}>
      <canvas ref={ref} data-state={state} aria-hidden="true" />
    </button>
  );
}
