import { useVoicePreview } from "@/hooks/use-voice-preview";
import { motion, useReducedMotion } from "framer-motion";
import { Check, Loader2, Pause, Play, Volume2 } from "lucide-react";

export interface VoiceChoice {
  id: string;
  label: string;
  tone: string;
  gender: string;
}

const BAR_DELAYS = [0, 0.18, 0.09, 0.27, 0.14];

/**
 * A selectable voice with an inline audio preview. While the sample plays,
 * an equalizer of five bars breathes next to the name — the card itself
 * feels like it is speaking.
 */
export function VoiceCard({
  voice,
  selected,
  onSelect,
}: {
  voice: VoiceChoice;
  sampleLine: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const reduced = useReducedMotion();
  const { state: playState, toggle } = useVoicePreview("openai_realtime_webrtc", voice.id);
  function toggleSample(e: React.MouseEvent) { e.stopPropagation(); void toggle(); }

  const isPlaying = playState === "playing";

  return (
    <motion.div
      whileHover={reduced ? undefined : { y: -2 }}
      whileTap={reduced ? undefined : { scale: 0.985 }}
      className="vl-card relative flex w-full items-center gap-4 p-4 text-left sm:p-4"
      style={{
        borderColor: selected ? "#7884c4" : "var(--vl-line)",
        background: selected
          ? "#e8edff"
          : undefined,
        boxShadow: selected
          ? "none"
          : undefined,
      }}
    >
      {/* Selection tick */}
      <motion.span
        initial={false}
        animate={{ scale: selected ? 1 : 0, opacity: selected ? 1 : 0 }}
        transition={{ type: "spring", stiffness: 500, damping: 26 }}
        className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-lg"
        style={{ background: "var(--color-vl-coral)" }}
      >
        <Check className="h-3 w-3 text-white" />
      </motion.span>

      {/* Preview control */}
      <button
        type="button"
        disabled={playState === "loading"}
        aria-label={isPlaying ? `Stop ${voice.label} preview` : `Play ${voice.label} preview`}
        onClick={toggleSample}
        className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors"
        style={{
          background: isPlaying ? "var(--color-vl-coral)" : "var(--color-vl-coral-tint)",
          color: isPlaying ? "var(--vl-surface-solid)" : "var(--color-vl-coral-deep)",
          border: "1px solid var(--vl-line)",
        }}
      >
        {playState === "loading" ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : isPlaying ? (
          <Pause className="h-4 w-4" />
        ) : playState === "error" ? (
          <Volume2 className="h-4 w-4" style={{ color: "var(--color-vl-danger)" }} />
        ) : (
          <Play className="h-4 w-4 translate-x-[1px]" />
        )}
      </button>

      <button type="button" onClick={onSelect} aria-pressed={selected} className="min-h-11 min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2.5">
          <span className="text-[15px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
            {voice.label}
          </span>
          {/* Equalizer — only breathes while the voice is speaking */}
          <span className="flex h-4 items-end gap-[2.5px]" aria-hidden="true">
            {BAR_DELAYS.map((delay, i) => (
              <motion.span
                key={i}
                className="w-[3px] rounded-full"
                style={{
                  background: isPlaying
                    ? "var(--color-vl-coral)"
                    : "var(--vl-line)",
                }}
                initial={false}
                animate={
                  isPlaying && !reduced
                    ? { height: ["30%", "100%", "45%", "85%", "30%"] }
                    : { height: "30%" }
                }
                transition={
                  isPlaying && !reduced
                    ? { duration: 0.9, repeat: Infinity, delay, ease: "easeInOut" }
                    : { duration: 0.2 }
                }
              />
            ))}
          </span>
        </span>
        <span className="mt-0.5 block text-[12.5px]" style={{ color: "var(--color-vl-ink-muted)" }}>
          {voice.tone} · {voice.gender}
        </span>
        {playState === "error" && <span role="status" className="mt-1 block text-[11px] text-vl-danger">Preview unavailable. Try again.</span>}
      </button>
    </motion.div>
  );
}
