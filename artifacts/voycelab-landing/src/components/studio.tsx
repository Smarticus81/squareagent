import { Horizon, Presence } from "./presence";
import { useAudition } from "@/hooks/use-voice-preview";

/** A persistent preview alongside each form. Stage changes never remount the scene. */
export function Studio({ name, detail, phase = 0, busy = false }: {
  name?: string;
  detail?: string;
  phase?: number;
  busy?: boolean;
}) {
  const sample = useAudition();
  return (
    <aside className="studio-art" data-light={phase === 1 ? "lagoon" : phase === 2 ? "sunset" : "dawn"}>
      <Horizon />
      <Presence waves state={sample ? "speaking" : busy ? "thinking" : "ready"} stream={sample?.stream} label={sample ? "Playing voice sample" : "Assistant preview"} />
      {(detail || sample) && <div className="studio-caption">
        <p>{name}</p>
        <span key={sample?.voice ?? detail}>{sample ? "Playing " + sample.voice : detail}</span>
      </div>}
    </aside>
  );
}
