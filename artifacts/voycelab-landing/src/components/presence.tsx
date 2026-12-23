import { useEffect, useRef } from "react";
import { mountOrb, mountWater, type PresenceState } from "@workspace/voicelab-client/scene";
export type { PresenceState } from "@workspace/voicelab-client/scene";

export function Horizon() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => mountWater(ref.current!), []);
  return <div className="tidal-sky" aria-hidden="true"><canvas ref={ref} /></div>;
}

export function Presence({ state, stream = null, size, onClick, label, className = "", waves = false }: {
  state: PresenceState;
  stream?: MediaStream | null;
  size?: number;
  onClick?: () => void;
  label: string;
  className?: string;
  waves?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const orb = useRef<ReturnType<typeof mountOrb> | null>(null);
  useEffect(() => {
    orb.current = mountOrb(ref.current!);
    return () => orb.current?.dispose();
  }, []);
  useEffect(() => { orb.current?.listen(stream); }, [stream]);
  const props = {
    className: `tidal-orb is-${state} ${className}`,
    style: size ? { ["--orb-size" as string]: `${size}px` } : undefined,
    "data-waves": waves ? "" : undefined,
    "aria-label": label,
  };
  const image = <canvas ref={ref} data-state={state} aria-hidden="true" />;
  return onClick ? <button type="button" {...props} onClick={onClick}>{image}</button>
    : <div role="img" {...props}>{image}</div>;
}
