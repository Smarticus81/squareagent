import { Studio } from "@/components/studio";
import { useQueryClient } from "@tanstack/react-query";
import { useVoicePreview } from "@/hooks/use-voice-preview";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { rememberIntendedPath } from "@/lib/post-login-redirect";
import { useVenues } from "@/hooks/use-venues";
import { withClerkBillingHeader } from "@/lib/clerk-session";
import { getPlanAllowedPipelines } from "@workspace/voicelab-core/pricing";
import { defaultWakePhraseFor } from "@workspace/voicelab-core/agent-profile";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Lock,
  Loader2,
  Pause,
  Play,
  Volume2,
} from "lucide-react";

const VOICES = [
  { id: "marin", label: "Marin", gender: "Warm · recommended" },
  { id: "cedar", label: "Cedar", gender: "Grounded" },
  { id: "verse", label: "Verse", gender: "male" },
  { id: "ballad", label: "Ballad", gender: "male" },
  { id: "ash", label: "Ash", gender: "male" },
  { id: "coral", label: "Coral", gender: "female" },
] as const;

const GEMINI_VOICES = [
  { id: "Kore", label: "Kore", gender: "neutral" },
  { id: "Aoede", label: "Aoede", gender: "female" },
  { id: "Puck", label: "Puck", gender: "male" },
  { id: "Charon", label: "Charon", gender: "male" },
  { id: "Leda", label: "Leda", gender: "female" },
  { id: "Fenrir", label: "Fenrir", gender: "male" },
] as const;

const XAI_VOICES = [
  { id: "eve", label: "Eve", gender: "female" },
  { id: "ara", label: "Ara", gender: "female" },
  { id: "leo", label: "Leo", gender: "male" },
  { id: "rex", label: "Rex", gender: "male" },
  { id: "sal", label: "Sal", gender: "neutral" },
] as const;

type VoiceEngineId = string;

interface VoiceEngine {
  id: VoiceEngineId;
  label: string;
  description: string;
  defaultVoice: string;
  status?: "available" | "needs_configuration" | "request_access" | "experimental" | "unavailable";
  reason?: string;
  missing?: string[];
  sampleVoices?: string[];
  sampleAvailable?: boolean;
  capabilities?: VoicePipelineCapabilities;
}

interface VoicePipelineCapabilities {
  nativeAudio: boolean;
  realtimeToolCalling: boolean;
  bargeIn: boolean;
  serverVAD: boolean;
  clientVAD: boolean;
  turnDetection: boolean;
  noiseSuppression: boolean;
  wakeWord: boolean;
  multilingual: boolean;
  mobile: boolean;
  browser: boolean;
}

interface VoicePipelineApiItem {
  provider: string;
  displayName?: string;
  shortDescription?: string;
  category?: string;
  status?: VoiceEngine["status"];
  reason?: string;
  missing?: string[];
  isFallback?: boolean;
  sampleVoices?: string[];
  sampleAvailable?: boolean;
  capabilities?: VoicePipelineCapabilities;
}

const FALLBACK_VOICE_ENGINES: VoiceEngine[] = [
  {
    id: "openai_realtime_webrtc",
    label: "Natural conversation",
    description: "Full-duplex listening. Direct audio. Our recommended experience.",
    defaultVoice: "marin",
  },
  {
    id: "openai_realtime_server_ws",
    label: "OpenAI GPT-Live 1.2 Relay",
    description: "Server-routed OpenAI voice for managed observability.",
    defaultVoice: "marin",
  },
  { id: "openai_realtime_native", label: "Precise conversation", description: "Native reasoning and responsive turn taking for detailed commands.", defaultVoice: "marin" },
] as const;



function defaultVoiceForPipeline(provider: string, sampleVoices?: string[]): string {
  if (provider === "openai_realtime_native" || provider === "openai_realtime_webrtc" || provider === "openai_realtime_server_ws") {
    return sampleVoices?.[0] ?? "marin";
  }
  if (provider === "google_gemini_3_1_flash_live") return sampleVoices?.[0] ?? "Kore";
  if (provider.startsWith("google_gemini_")) return sampleVoices?.[0] ?? "Aoede";
  if (provider === "xai_grok_realtime_ws") return sampleVoices?.[0] ?? "eve";
  return sampleVoices?.[0] ?? "marin";
}

function isSelectableVoicePipeline(provider: string): boolean {
  return (
    provider === "openai_realtime_native" || provider === "openai_realtime_webrtc" ||
    provider === "openai_realtime_server_ws" ||
    provider === "xai_grok_realtime_ws" ||
    provider.startsWith("google_gemini_")
  );
}

function voiceOptionsForEngine(engine: VoiceEngine | undefined) {
  const fallback = engine?.id.startsWith("google_gemini_")
    ? GEMINI_VOICES
    : engine?.id === "xai_grok_realtime_ws"
      ? XAI_VOICES
      : VOICES;
  const sampleVoices = engine?.sampleVoices?.length ? engine.sampleVoices : null;
  if (!sampleVoices) return fallback;
  return sampleVoices.map((voiceId) => {
    const known = fallback.find((voice) => voice.id === voiceId);
    return known ?? { id: voiceId, label: voiceId, gender: "voice" };
  });
}

interface AgentProfile {
  id: string;
  displayName: string;
  venueId: number | null;
  connectedServiceId: string | null;
  wakePhrase: string;
  wakeMode?: "ambient" | "tap";
  voicePipelineProvider: string;
  voicePipelineConfig: Record<string, unknown>;
  noiseMode: string;
  orderHandlingMode?: "auto_complete" | "hold_for_review";
  personality: string;
}

export default function CreateAssistant() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const [stage, setStage] = useState(0);
  const [venueChosen, setVenueChosen] = useState(false);
  function changeStage(next: number) {
    setError(null);
    setStage(next);
    window.scrollTo({top:0, behavior:"instant"});
    requestAnimationFrame(() => document.getElementById("stage-title")?.focus({preventScroll:true}));
  }
  const params = useParams<{ id?: string }>();
  const searchString = useSearch();
  const searchParams = new URLSearchParams(searchString);
  const kind = searchParams.get("kind");
  const editId = params?.id ?? null;

  const { data: auth, isLoading: authLoading } = useAuth();
  const { data: venues } = useVenues();

  const [name, setName] = useState(() => {
    return sessionStorage.getItem("voycelab.pending_assistant_name") || "";
  });
  const [venueId, setVenueId] = useState<number | null>(null);
  const [voice, setVoice] = useState("marin");
  const [noiseMode, setNoiseMode] = useState("standard");
  const [voicePipelineProvider, setVoicePipelineProvider] = useState<VoiceEngineId>("openai_realtime_webrtc");
  const [wakePhrase, setWakePhrase] = useState("Hey Voyce");
  // Until the user edits the wake phrase themselves, keep it derived from the
  // assistant's name ("Lola" -> "Hey Lola") so every assistant wakes on its
  // own name instead of the shared "Hey Voyce" default.
  const [wakePhraseTouched, setWakePhraseTouched] = useState(false);
  const [wakeMode, setWakeMode] = useState<"ambient" | "tap">("ambient");
  const [orderHandlingMode, setOrderHandlingMode] = useState<"auto_complete" | "hold_for_review">("auto_complete");
  const [geminiThinkingLevel, setGeminiThinkingLevel] = useState<"minimal" | "low" | "medium" | "high">("minimal");
  const [geminiProactiveAudio, setGeminiProactiveAudio] = useState(true);
  const [geminiAffectiveDialog, setGeminiAffectiveDialog] = useState(false);
  const [personality, setPersonality] = useState("");
  const [voiceEngines, setVoiceEngines] = useState<VoiceEngine[]>(FALLBACK_VOICE_ENGINES);
  const [voiceEnginesLoaded, setVoiceEnginesLoaded] = useState(false);
  const [voiceEnginesError, setVoiceEnginesError] = useState(false);
  const [engineAttempt, setEngineAttempt] = useState(0);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(!!editId);
  // A failed edit-load leaves the form at defaults; saving then would silently
  // overwrite the real profile, so block submit until a reload succeeds.
  const [editLoadFailed, setEditLoadFailed] = useState(false);

  useEffect(() => {
    if (!authLoading && !auth) { rememberIntendedPath(); navigate("/login"); }
  }, [auth, authLoading, navigate]);

  useEffect(() => {
    if (editId || wakePhraseTouched) return;
    setWakePhrase(name.trim() ? defaultWakePhraseFor(name.trim()) : "Hey Voyce");
  }, [name, editId, wakePhraseTouched]);

  useEffect(() => {
    if (!editId) return;
    (async () => {
      try {
        const token = localStorage.getItem("voycelab_token") || "";
        const res = await fetch(`/api/v1/agent-profiles/${encodeURIComponent(editId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error("Could not load assistant");
        const data = await res.json();
        const profile = (data.profile ?? data) as AgentProfile;
        setName(profile.displayName);
        setVenueId(profile.venueId);
        setWakePhrase(profile.wakePhrase || "Hey Voyce");
        setWakePhraseTouched(true);
        setWakeMode(profile.wakeMode === "tap" ? "tap" : "ambient");
        setNoiseMode(profile.noiseMode || "standard");
        setOrderHandlingMode(profile.orderHandlingMode === "hold_for_review" ? "hold_for_review" : "auto_complete");
        setPersonality(profile.personality || "");
        if (
          profile.voicePipelineProvider === "openai_realtime_native" ||
          profile.voicePipelineProvider === "openai_realtime_webrtc" ||
          profile.voicePipelineProvider === "openai_realtime_server_ws" ||
          profile.voicePipelineProvider === "google_gemini_3_1_flash_live" ||
          profile.voicePipelineProvider === "google_gemini_2_5_flash_native_audio" ||
          profile.voicePipelineProvider === "xai_grok_realtime_ws"
        ) {
          setVoicePipelineProvider(profile.voicePipelineProvider);
        }
        const cfg = profile.voicePipelineConfig as {
          voice?: string;
          voiceName?: string;
          thinkingLevel?: string;
          proactiveAudio?: boolean;
          affectiveDialog?: boolean;
        } | undefined;
        if (cfg?.voiceName || cfg?.voice) setVoice(cfg.voiceName ?? cfg.voice ?? voice);
        if (
          cfg?.thinkingLevel === "minimal" ||
          cfg?.thinkingLevel === "low" ||
          cfg?.thinkingLevel === "medium" ||
          cfg?.thinkingLevel === "high"
        ) {
          setGeminiThinkingLevel(cfg.thinkingLevel);
        }
        if (typeof cfg?.proactiveAudio === "boolean") setGeminiProactiveAudio(cfg.proactiveAudio);
        if (typeof cfg?.affectiveDialog === "boolean") setGeminiAffectiveDialog(cfg.affectiveDialog);
      } catch {
        setEditLoadFailed(true);
        setError("Could not load this assistant for editing. Reload the page to try again — saving is disabled so your live settings aren't overwritten.");
      } finally {
        setLoadingProfile(false);
      }
    })();
  }, [editId]);

  useEffect(() => {
    let cancelled = false;
    setVoiceEnginesError(false);
    setVoiceEnginesLoaded(false);
    (async () => {
      try {
        const token = localStorage.getItem("voycelab_token") || "";
        const res = await fetch("/api/v1/voice-pipelines", {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { pipelines?: VoicePipelineApiItem[] };
        const live = (data.pipelines ?? [])
          .filter((pipeline) => isSelectableVoicePipeline(pipeline.provider) && !pipeline.isFallback)
          .map((pipeline): VoiceEngine => ({
            id: pipeline.provider,
            label: pipeline.provider === "openai_realtime_webrtc" ? "Natural conversation" : pipeline.provider === "openai_realtime_native" ? "Precise conversation" : pipeline.provider.startsWith("google_gemini_") ? "Expressive conversation" : pipeline.displayName ?? pipeline.provider.replace(/_/g, " "),
            description: pipeline.shortDescription ?? pipeline.reason ?? "Native realtime voice.",
            defaultVoice: defaultVoiceForPipeline(pipeline.provider, pipeline.sampleVoices),
            status: pipeline.status,
            reason: pipeline.reason,
            missing: pipeline.missing,
            sampleVoices: pipeline.sampleVoices,
            sampleAvailable: pipeline.sampleAvailable,
            capabilities: pipeline.capabilities,
          }));
        if (!live.length) throw new Error("No conversation styles returned");
        if (!cancelled) {
          setVoiceEngines(live);
          setVoiceEnginesLoaded(true);
        }
      } catch {
        if (!cancelled) { setVoiceEnginesLoaded(false); setVoiceEnginesError(true); }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engineAttempt]);

  useEffect(() => {
    if (editId) return;
    if (!venueChosen && !venueId && venues && venues.length > 0 && kind !== "general") {
      setVenueId(venues[0].id);
    }
  }, [venues, venueId, kind, editId, venueChosen]);

  useEffect(() => {
    if (!voiceEnginesLoaded || loadingProfile) return;
    // Use the same source the picker renders from (voiceOptionsForEngine),
    // which resolves openai / gemini / xai voices — and prefers the server's
    // sampleVoices. The old code only special-cased Gemini vs the default set,
    // so selecting the xAI engine left an invalid voice (e.g. "verse")
    // selected and submitted.
    const engine = voiceEngines.find((e) => e.id === voicePipelineProvider);
    const availableVoices = voiceOptionsForEngine(engine);
    if (availableVoices.length > 0 && !availableVoices.some((v) => v.id === voice)) {
      setVoice(engine?.defaultVoice ?? availableVoices[0].id);
    }
  }, [voiceEngines, voicePipelineProvider, voice, voiceEnginesLoaded, loadingProfile]);

  useEffect(() => {
    if (noiseMode === "push_to_talk" && wakeMode !== "tap") {
      setWakeMode("tap");
    }
  }, [noiseMode, wakeMode]);

  const allowedVoiceEngines = useMemo(
    () => {
      if (auth?.isAdmin || auth?.user?.isAdmin) return new Set(voiceEngines.map((engine) => engine.id));
      const allowed = getPlanAllowedPipelines(auth?.subscription?.plan) as readonly string[];
      return new Set(voiceEngines.filter((engine) => allowed.includes(engine.id)).map((engine) => engine.id));
    },
    [auth?.subscription?.plan, auth?.isAdmin, auth?.user?.isAdmin, voiceEngines],
  );
  const selectedVoiceEngine = voiceEngines.find((engine) => engine.id === voicePipelineProvider);
  const selectedEngineReady =
    voiceEnginesLoaded && (
    selectedVoiceEngine?.status === undefined ||
    selectedVoiceEngine.status === "available" ||
    selectedVoiceEngine.status === "experimental");
  const canUseSelectedEngine = allowedVoiceEngines.has(voicePipelineProvider) && selectedEngineReady;

  useEffect(() => {
    if (editId || !voiceEnginesLoaded || allowedVoiceEngines.has(voicePipelineProvider)) return;
    const fallback = voiceEngines.find((engine) => allowedVoiceEngines.has(engine.id))?.id ?? "openai_realtime_webrtc";
    setVoicePipelineProvider(fallback);
  }, [allowedVoiceEngines, voiceEngines, voicePipelineProvider, editId, voiceEnginesLoaded]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setError("Give your assistant a name.");
    if (stage === 0) return changeStage(1);
    if (!canUseSelectedEngine) {
      return setError("Choose a voice engine included with your plan and ready on this deployment.");
    }
    if (stage === 1) return changeStage(2);
    if (!auth?.organizationId) {
      return setError(
        "Your account isn't fully set up yet. Reload and try again.",
      );
    }
    setSaving(true);
    setError(null);
    try {
      const token = localStorage.getItem("voycelab_token") || "";
      const isGeminiPipeline = voicePipelineProvider.startsWith("google_gemini_");
      const voicePipelineConfig = isGeminiPipeline
        ? {
            voiceName: voice,
            voice,
            ...(voicePipelineProvider === "google_gemini_3_1_flash_live"
              ? { thinkingLevel: geminiThinkingLevel }
              : {
                  proactiveAudio: geminiProactiveAudio,
                  affectiveDialog: geminiAffectiveDialog,
                }),
          }
        : { voice };
      const body: Record<string, unknown> = {
        organizationId: auth.organizationId,
        displayName: name.trim(),
        wakePhrase: wakePhrase.trim() || defaultWakePhraseFor(name.trim()),
        wakeMode: noiseMode === "push_to_talk" ? "tap" : wakeMode,
        voicePipelineProvider,
        voicePipelineConfig,
        noiseMode,
        orderHandlingMode,
        personality,
        // allowedTools / confirmationPolicy are intentionally omitted: there is
        // no editor for them in this wizard. On create, the server applies its
        // defaults (all tools allowed, DEFAULT_CONFIRMATION_POLICY); on edit
        // (PATCH), omitting them preserves whatever was already set instead of
        // silently wiping it back to empty.
      };
      if (venueId && (!editId || venueChosen)) {
        body.venueId = venueId;
        const selectedVenue = venues?.find((v) => v.id === venueId);
        if (selectedVenue?.serviceConnectionId || editId) body.connectedServiceId = selectedVenue?.serviceConnectionId ?? null;
      } else if (editId && venueChosen) {
        body.venueId = null;
        body.connectedServiceId = null;
      }

      const url = editId
        ? `/api/v1/agent-profiles/${encodeURIComponent(editId)}`
        : "/api/v1/agent-profiles";
      const method = editId ? "PATCH" : "POST";

      const res = await fetch(url, {
        method,
        headers: await withClerkBillingHeader({
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        }),
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        throw new Error(
          errBody.error?.message ??
            `Could not save your assistant. (HTTP ${res.status})`,
        );
      }
      void queryClient.invalidateQueries({ queryKey: ["/api/v1/agent-profiles"] });
      sessionStorage.removeItem("voycelab.pending_assistant_name");
      navigate("/assistants");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setSaving(false);
    }
  }

  if (authLoading || loadingProfile) {
    return (
      <div className="vl-page-shell flex flex-1 items-center justify-center">
        <Loader2
          className="w-5 h-5 animate-spin"
          style={{ color: "var(--color-vl-coral)" }}
        />
      </div>
    );
  }

  const isGeneral = kind === "general" && !editId;
  const submitLabel = editId ? "Save changes" : "Create assistant";
  const activeVoiceOptions = voiceOptionsForEngine(selectedVoiceEngine);
  const selectedVenueName =
    venues?.find((venue) => venue.id === venueId)?.name ??
    venues?.find((venue) => venue.id === venueId)?.squareLocationName ??
    (venueId ? `Venue ${venueId}` : "Workspace default");

  const labels = ["Identity", "Voice", "Review"];
  const titles = [<>Give it a <em>name.</em></>, <>Find a <em>voice.</em></>, <>Make it <em>yours.</em></>];
  const voiceName = activeVoiceOptions.find(option => option.id === voice)?.label ?? voice;
  return (
    <div className="studio-shell editor">
      <Studio name={name.trim() || "Your assistant"} detail={stage === 0 ? selectedVenueName : stage === 1 ? voiceName : wakeMode === "tap" ? "Tap to start" : wakePhrase} phase={stage} busy={saving}/>
      <div className="studio-body">
        <nav className="studio-index" aria-label="Assistant setup">
          {labels.map((label, i) => <button type="button" key={label} aria-current={i === stage ? "step" : undefined}
            disabled={saving || (i > 0 && !name.trim()) || (i === 2 && (!canUseSelectedEngine || (!editId && stage === 0)))}
            onClick={() => changeStage(i)}><small>0{i+1}</small>{label}</button>)}
        </nav>
        <form onSubmit={handleSubmit}>
          <section key={stage} className="studio-step">
            <p className="vl-eyebrow">{editId ? "Edit assistant" : "New assistant"}</p>
            <h1 tabIndex={-1} className="vl-display" id="stage-title">{titles[stage]}</h1>
            {stage === 0 && <div className="space-y-6">
          {/* ── Name ─────────────────────────────────────────── */}
          <label className="block">
            <span className="vl-eyebrow block mb-1.5">Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={isGeneral ? "My Business Assistant" : "Nova at the Den"}
              className="vl-input"
              maxLength={32}
              required
            />
          </label>

          {/* ── Connection ───────────────────────────────────── */}
          {!isGeneral && (
            <div>
              <span className="vl-eyebrow block mb-1.5">Connection</span>
              {venues && venues.length > 0 ? (
                <div className="relative">
                  <select
                    value={venueId ?? ""}
                    aria-label="Connection"
                    onChange={(e) => {setVenueChosen(true); setVenueId(e.target.value ? Number(e.target.value) : null);}}
                    className="vl-input appearance-none pr-10"
                  >
                    <option value="">Use workspace default</option>
                    {venues.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name ?? v.squareLocationName ?? `Venue ${v.id}`}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4"
                    style={{ color: "var(--color-vl-ink-faint)" }}
                  />
                </div>
              ) : (
                <div
                  className="vl-card p-4 text-[13px]"
                  style={{ color: "var(--color-vl-ink-muted)" }}
                >
                  No venues connected yet.{" "}
                  <Link
                    href="/services"
                    className="underline"
                    style={{ color: "var(--color-vl-coral)" }}
                  >
                    Connect Square
                  </Link>{" "}
                  to enable POS actions, or create a general assistant now.
                </div>
              )}
              {venues && venues.length > 0 && (
                <Link
                  href="/services"
                  className="inline-block mt-2 text-[12px] underline"
                  style={{ color: "var(--color-vl-coral)" }}
                >
                  Manage connections
                </Link>
              )}
            </div>
          )}

          {isGeneral && (
            <div
              className="rounded-xl border p-4 text-[13px]"
              style={{
                color: "var(--color-vl-ink-muted)",
                background: "rgba(207,225,255,0.12)",
                borderColor: "rgba(207,225,255,0.12)",
              }}
            >
              Your assistant uses your workspace’s default venue when available. Manage Square in{" "}
              <Link
                href="/services"
                className="underline"
                style={{ color: "var(--color-vl-accent)" }}
              >
                Integrations
              </Link>{" "}
              to change your connections.
            </div>
          )}

          </div>}
          {stage === 1 && <>
          {/* ── Voice ────────────────────────────────────────── */}
          <fieldset>
            <legend className="vl-eyebrow block mb-3">Conversation style</legend>
            <div className="engine-choices">
              {voiceEngines.filter(engine => engine.id !== "openai_realtime_server_ws" && engine.id !== "xai_grok_realtime_ws").map((engine) => (
                <VoiceEngineCard
                  key={engine.id}
                  engine={engine}
                  selected={voicePipelineProvider === engine.id}
                  locked={!allowedVoiceEngines.has(engine.id)}
                  onSelect={() => setVoicePipelineProvider(engine.id)}
                />
              ))}
            </div>
            {voiceEngines.some(engine => engine.id === "openai_realtime_server_ws" || engine.id === "xai_grok_realtime_ws") && <details className="mt-3" open={voicePipelineProvider === "openai_realtime_server_ws" || voicePipelineProvider === "xai_grok_realtime_ws"}>
              <summary className="text-[12px] text-vl-ink-muted">More connection options</summary>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">{voiceEngines.filter(engine => engine.id === "openai_realtime_server_ws" || engine.id === "xai_grok_realtime_ws").map(engine => <VoiceEngineCard key={engine.id} engine={engine} selected={voicePipelineProvider === engine.id} locked={!allowedVoiceEngines.has(engine.id)} onSelect={() => setVoicePipelineProvider(engine.id)} />)}</div>
            </details>}
            {!auth?.isAdmin && !auth?.user?.isAdmin && !allowedVoiceEngines.has("google_gemini_3_1_flash_live") && (
              <p className="mt-2 text-[12px]" style={{ color: "var(--color-vl-ink-muted)" }}>
                Gemini voices unlock on Pro and Business.{" "}
                <Link href="/pricing" className="underline" style={{ color: "var(--color-vl-coral)" }}>
                  View plans
                </Link>
              </p>
            )}
            {!voiceEnginesLoaded && (
              <p className="mt-2 text-[12px]" style={{ color: "var(--color-vl-ink-muted)" }}>
                {voiceEnginesError ? <>Conversation availability could not be checked. <button type="button" className="underline" onClick={() => setEngineAttempt(n => n + 1)}>Try again</button></> : "Checking conversation availability…"}
              </p>
            )}
            <p className="vl-eyebrow mt-6">Find your voice</p>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {activeVoiceOptions.slice(0, 4).map((v) => (
                <VoiceOption
                  key={v.id}
                  provider={voicePipelineProvider}
                  voiceId={v.id}
                  label={v.label}
                  gender={v.gender}
                  selected={voice === v.id}
                  onSelect={() => setVoice(v.id)}
                />
              ))}
            </div>
            {activeVoiceOptions.length > 4 && <details className="mt-4">
              <summary className="text-[12px] text-vl-ink-muted">Explore all {activeVoiceOptions.length} voices</summary>
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">{activeVoiceOptions.slice(4).map(v => <VoiceOption key={v.id} provider={voicePipelineProvider} voiceId={v.id} label={v.label} gender={v.gender} selected={voice === v.id} onSelect={() => setVoice(v.id)} />)}</div>
            </details>}
          </fieldset>

          </>}
          {stage === 2 && <>
            <div className="mb-4">
              <SummaryRow label="Assistant" value={name.trim()} />
              <SummaryRow label="Connection" value={selectedVenueName} />
              <SummaryRow label="Voice" value={voiceName + " · " + selectedVoiceEngine?.label} />
              <SummaryRow label="Start" value={wakeMode === "tap" ? "Tap only" : wakePhrase || defaultWakePhraseFor(name.trim())} />
              {venueId != null && <SummaryRow label="Orders" value={orderHandlingMode === "hold_for_review" ? "Hold for review" : "Auto-complete"}/>}
            </div>
          {/* ── Advanced settings ─────────────────────────────── */}
          <AdvancedSettingsCard>
            <div className="space-y-5">
              <label className="block">
                <span className="vl-eyebrow block mb-1.5">Noise mode</span>
                <div className="relative">
                  <select
                    value={noiseMode}
                    onChange={(e) => setNoiseMode(e.target.value)}
                    className="vl-input appearance-none pr-10"
                  >
                    <option value="standard">Standard</option>
                    <option value="loud">Loud venue</option>
                    <option value="push_to_talk">Tap to start</option>
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4"
                    style={{ color: "var(--color-vl-ink-faint)" }}
                  />
                </div>
                <p className="mt-1.5 text-[11.5px]" style={{ color: "var(--color-vl-ink-faint)" }}>
                  Controls how aggressively the assistant filters background noise and when it starts listening.
                </p>
              </label>

              <label className="block">
                <span className="vl-eyebrow block mb-1.5">Wake phrase</span>
                <input
                  value={wakePhrase}
                  onChange={(e) => { setWakePhrase(e.target.value); setWakePhraseTouched(true); }}
                  placeholder={name.trim() ? defaultWakePhraseFor(name.trim()) : "Hey Voyce"}
                  className="vl-input"
                  maxLength={60}
                />
              </label>

              <fieldset>
                <legend className="vl-eyebrow block mb-2">Start mode</legend>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: "ambient", label: "Wake phrase", hint: "Always ready" },
                    { id: "tap", label: "Tap only", hint: "Quietest setup" },
                  ].map((option) => {
                    const disabled = noiseMode === "push_to_talk" && option.id === "ambient";
                    return (
                      <button
                        key={option.id}
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          if (!disabled) setWakeMode(option.id as "ambient" | "tap");
                        }}
                        className="vl-card p-3 text-left transition-colors"
                        style={{
                          borderColor: wakeMode === option.id
                            ? "#717BCA"
                            : "var(--vl-line)",
                          background: wakeMode === option.id ? "rgba(207,225,255,0.06)" : "var(--vl-surface-solid)",
                          opacity: disabled ? 0.48 : 1,
                          cursor: disabled ? "not-allowed" : "pointer",
                        }}
                      >
                        <span className="block text-[13px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
                          {option.label}
                        </span>
                        <span className="mt-1 block text-[11.5px]" style={{ color: "var(--color-vl-ink-faint)" }}>
                          {disabled ? "Disabled for push to talk" : option.hint}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {venueId != null && (
                <fieldset>
                  <legend className="vl-eyebrow block mb-2">Order handling</legend>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { id: "auto_complete", label: "Auto-complete", hint: "Records payment now" },
                      { id: "hold_for_review", label: "Hold for review", hint: "Open ticket for close-out" },
                    ].map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setOrderHandlingMode(option.id as "auto_complete" | "hold_for_review")}
                        className="vl-card p-3 text-left transition-colors"
                        style={{
                          borderColor: orderHandlingMode === option.id
                            ? "#717BCA"
                            : "var(--vl-line)",
                          background: orderHandlingMode === option.id ? "rgba(207,225,255,0.06)" : "var(--vl-surface-solid)",
                          cursor: "pointer",
                        }}
                      >
                        <span className="block text-[13px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
                          {option.label}
                        </span>
                        <span className="mt-1 block text-[11.5px]" style={{ color: "var(--color-vl-ink-faint)" }}>
                          {option.hint}
                        </span>
                      </button>
                    ))}
                  </div>
                  <p className="mt-1.5 text-[11.5px]" style={{ color: "var(--color-vl-ink-faint)" }}>
                    Hold for review parks submitted orders on the POS as open tickets so the team can settle them at close-out. No payment is taken at submit.
                  </p>
                </fieldset>
              )}

              {voicePipelineProvider.startsWith("google_gemini_") && (
                <fieldset className="space-y-3">
                  <legend className="vl-eyebrow block">Gemini live behavior</legend>
                  {voicePipelineProvider === "google_gemini_3_1_flash_live" ? (
                    <label className="block">
                      <span className="mb-1.5 block text-[12px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
                        Thinking level
                      </span>
                      <div className="relative">
                        <select
                          value={geminiThinkingLevel}
                          onChange={(e) => setGeminiThinkingLevel(e.target.value as typeof geminiThinkingLevel)}
                          className="vl-input appearance-none pr-10"
                        >
                          <option value="minimal">Minimal latency</option>
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2"
                          style={{ color: "var(--color-vl-ink-faint)" }}
                        />
                      </div>
                    </label>
                  ) : (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <ToggleCard
                        label="Proactive audio"
                        hint="Stays quiet when speech is not meant for the assistant."
                        checked={geminiProactiveAudio}
                        onChange={setGeminiProactiveAudio}
                      />
                      <ToggleCard
                        label="Affective dialog"
                        hint="Adapts tone to the user's expression and delivery."
                        checked={geminiAffectiveDialog}
                        onChange={setGeminiAffectiveDialog}
                      />
                    </div>
                  )}
                </fieldset>
              )}

              <label className="block">
                <span className="vl-eyebrow block mb-1.5">Personality</span>
                <textarea
                  value={personality}
                  onChange={(e) => setPersonality(e.target.value)}
                  placeholder="Optional: describe how the assistant should behave, its tone, special knowledge..."
                  className="vl-input"
                  rows={3}
                  style={{ height: "auto", padding: "12px 16px" }}
                />
                <p className="mt-1.5 text-[11.5px]" style={{ color: "var(--color-vl-ink-faint)" }}>
                  Add custom instructions the assistant will follow during every conversation.
                </p>
              </label>
            </div>
          </AdvancedSettingsCard>
          </>}
          </section>
          {error && <p className="mt-4 text-sm text-vl-danger" role="alert">{error}</p>}
          <div className="studio-controls">
            {stage > 0 ? <button type="button" className="vl-btn-ghost" disabled={saving} onClick={() => changeStage(stage-1)}><ArrowLeft size={16}/> Back</button>
              : <Link href="/assistants" className="vl-btn-ghost">Cancel</Link>}
            <button type="submit" disabled={saving || !name.trim() || (stage > 0 && !canUseSelectedEngine) || editLoadFailed} className="vl-btn-primary">
              {saving ? <><Loader2 className="w-4 h-4 animate-spin"/> Saving…</> : stage === 2 ? <><Check size={16}/> {submitLabel}</> : <>Continue <ArrowRight size={16}/></>}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b py-3" style={{ borderColor: "var(--vl-line)" }}>
      <p className="text-[10px] font-bold uppercase tracking-[0.14em]" style={{ color: "var(--color-vl-ink-faint)" }}>
        {label}
      </p>
      <p className="truncate text-right text-[13px] font-medium" title={value} style={{ color: "var(--color-vl-ink)" }}>
        {value}
      </p>
    </div>
  );
}

function AdvancedSettingsCard({ children }: { children: ReactNode }) {
  return <details className="border-t pt-5" style={{ borderColor: "var(--vl-line)" }}>
    <summary className="flex min-h-12 items-center justify-between gap-4 text-[14px] font-medium">More preferences <ChevronDown size={16} /></summary>
    <p className="mb-5 text-[12px] text-vl-ink-muted">Wake phrase, noise, order handling and personality.</p>
    <div className="mt-5">{children}</div>
  </details>;
}

/* ─────────────────────────────────────────────────────────────────
   Voice option card with sample playback
   ───────────────────────────────────────────────────────────────── */

function VoiceEngineCard({
  engine,
  selected,
  locked,
  onSelect,
}: {
  engine: VoiceEngine;
  selected: boolean;
  locked: boolean;
  onSelect: () => void;
}) {
  const needsConfig = engine.status === "needs_configuration";
  const unavailable = engine.status === "unavailable" || engine.status === "request_access";
  const disabled = locked || unavailable || needsConfig;
  const statusLabel = needsConfig
    ? "Setup needed"
    : unavailable
    ? "Unavailable"
    : engine.status === "available"
    ? "Ready"
    : engine.status === "experimental"
    ? "Preview"
    : null;
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onSelect}
      className="vl-card p-4 text-left transition-colors"
      style={{
        borderColor: selected
          ? "#717BCA"
            : disabled
            ? "var(--vl-line)"
            : "var(--vl-line)",
        background: selected ? "#E9ECFF" : "var(--vl-surface-solid)",
        opacity: disabled ? 0.6 : 1,
        cursor: disabled ? "not-allowed" : "pointer",
      }}
    >
      <span className="flex items-start justify-between gap-3">
        <span className="text-[14px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
          {engine.label}
        </span>
        {(locked || statusLabel) && (
          <span
            className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em]"
            style={{
              color: statusLabel === "Ready" ? "var(--color-vl-success)" : "var(--color-vl-ink-muted)",
              background: statusLabel === "Ready" ? "rgba(16,185,129,0.10)" : "var(--vl-surface)",
            }}
          >
            {locked && <Lock className="h-3 w-3" />}
            {locked ? "Upgrade" : statusLabel}
          </span>
        )}
      </span>
      <span className="mt-1 block text-[12px]" style={{ color: "var(--color-vl-ink-muted)" }}>
        {locked
          ? "Upgrade to use this voice engine."
          : needsConfig
          ? engine.reason ?? "This conversation style is not connected yet. Choose a ready style, or ask your workspace administrator to connect it."
          : engine.description}
      </span>
    </button>
  );
}

function ToggleCard({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className="vl-card flex min-h-[88px] items-start gap-3 p-3 text-left transition-colors"
      style={{
        borderColor: checked ? "#717BCA" : "var(--vl-line)",
        background: checked ? "rgba(207,225,255,0.06)" : "var(--vl-surface-solid)",
      }}
      aria-pressed={checked}
    >
      <span
          className="mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-xl p-0.5 transition-colors"
        style={{ background: checked ? "var(--color-vl-coral)" : "var(--vl-surface)" }}
      >
        <span
          className="block h-4 w-4 rounded-lg bg-white transition-transform"
          style={{ transform: checked ? "translateX(16px)" : "translateX(0)" }}
        />
      </span>
      <span>
        <span className="block text-[13px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
          {label}
        </span>
        <span className="mt-1 block text-[11.5px] leading-snug" style={{ color: "var(--color-vl-ink-faint)" }}>
          {hint}
        </span>
      </span>
    </button>
  );
}

function VoiceOption({
  provider,
  voiceId,
  label,
  gender,
  selected,
  onSelect,
}: {
  provider: string;
  voiceId: string;
  label: string;
  gender: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const { state: playState, toggle } = useVoicePreview(provider, voiceId);
  function toggleSample(e: React.MouseEvent) { e.stopPropagation(); void toggle(); }

  const isPlaying = playState === "playing";

  return (
    <div
      className="vl-card relative flex flex-col items-center gap-2 p-4 transition-colors"
      style={{
        borderColor: selected
          ? "#717BCA"
          : "var(--vl-line)",
        background: selected ? "#E9ECFF" : undefined,
      }}
    >
      {selected && (
        <span
          className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-lg"
          style={{ background: "var(--color-vl-coral)" }}
        >
          <Check className="w-3 h-3 text-white" />
        </span>
      )}
      <button type="button" onClick={onSelect} aria-pressed={selected} className="min-h-11 w-full text-[14px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>{label}</button>
      <span
        className="text-[11px]"
        style={{ color: "var(--color-vl-ink-faint)" }}
      >
        {gender}
      </span>
      <button
        type="button"
        onClick={toggleSample}
        disabled={playState === "loading"}
        className="mt-1 inline-flex min-h-11 items-center gap-1.5 rounded-xl border px-3 py-1 text-[11px] transition-colors"
        style={{
          borderColor: isPlaying
            ? "#717BCA"
            : "var(--vl-line)",
          background: isPlaying
            ? "var(--color-vl-coral-tint)"
            : "rgba(255,255,255,0.55)",
          color: "var(--color-vl-ink)",
        }}
      >
        {playState === "loading" ? (
          <Loader2 className="w-3 h-3 animate-spin" />
        ) : isPlaying ? (
          <Pause className="w-3 h-3" />
        ) : playState === "error" ? (
          <Volume2
            className="w-3 h-3"
            style={{ color: "var(--color-vl-danger)" }}
          />
        ) : (
          <Play className="w-3 h-3" />
        )}
        {isPlaying ? "Stop" : playState === "error" ? "Retry preview" : "Listen"}
      </button>
      {playState === "error" && <span role="status" className="text-[11px] text-vl-danger">Preview unavailable. Try again.</span>}
    </div>
  );
}
