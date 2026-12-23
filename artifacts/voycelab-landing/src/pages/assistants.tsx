import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { rememberIntendedPath } from "@/lib/post-login-redirect";
import { useVenues } from "@/hooks/use-venues";
import { ArrowRight, AudioLines, ChevronLeft, ChevronRight, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { Horizon, Presence } from "@/components/presence";

export default function Assistants() {
  const [, setLocation] = useLocation();
  const { data: auth, isLoading } = useAuth();
  const { data: venues, isLoading: venuesLoading, error: venuesError } = useVenues();
  const { data: profiles, isLoading: profilesLoading, error: profilesError } = useAgentProfiles();
  const deleteAssistant = useDeleteAssistant();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [launchIssue, setLaunchIssue] = useState<{ message: string } | null>(null);
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    if (!isLoading && !auth?.user) { rememberIntendedPath(); setLocation("/login"); }
  }, [auth, isLoading, setLocation]);

  if (isLoading || (venuesLoading && !venuesError) || (profilesLoading && !profilesError)) {
    return (
      <div className="vl-page-shell flex flex-1 items-center justify-center">
        <Presence state="connecting" size={72} label="Loading" />
      </div>
    );
  }
  if (!auth?.user) return null;

  const venueById = new Map((venues ?? []).map((v) => [v.id, v]));
  const defaultVenue = (venues ?? []).find((v) => v.squareLocationId) ?? null;
  const list: AssistantSummary[] = (profiles ?? []).map((profile) => {
    const venue = profile.venueId ? venueById.get(profile.venueId) : undefined;
    const venueLabel = profile.venueId
      ? venue?.squareLocationName ?? venue?.name ?? "Unnamed venue"
      : defaultVenue
        ? `${defaultVenue.squareLocationName ?? defaultVenue.name}`
        : "No venue yet";
    return {
      id: profile.id,
      venueId: profile.venueId,
      name: profile.displayName,
      venue: venueLabel,
      wakePhrase: profile.wakeMode === "tap" || profile.noiseMode === "push_to_talk" ? "" : profile.wakePhrase,
      ready: !profile.venueId || Boolean(venue?.squareLocationId),
    };
  });

  const primary = list.find((a) => a.id === selectedId) ?? list[0] ?? null;
  const index = primary ? list.indexOf(primary) : 0;
  function select(id: string) {
    setLaunchIssue(null);
    setSelectedId(id);
  }
  function open() {
    if (launching) return;
    if (!primary) setLocation("/onboarding");
    else if (primary.ready) void launch(primary);
    else setLocation("/services");
  }

  async function launch(a: AssistantSummary) {
    setLaunchIssue(null);
    setLaunching(true);
    try {
      setLaunchIssue(await launchAssistant(a.venueId, a.id));
    } finally {
      setLaunching(false);
    }
  }

  return (
    <section className="workspace" data-light={["dawn","lagoon","sunset"][index % 3]}>
      <Horizon/>
      <div className="workspace-center">
        {(venuesError || profilesError) && <p role="alert" className="text-sm text-vl-danger">{venuesError?.message ?? profilesError?.message}</p>}
        <div className="workspace-switch">
          {list.length > 1 && <button disabled={launching} aria-label="Previous assistant" onClick={() => select(list[(index - 1 + list.length) % list.length].id)}><ChevronLeft/></button>}
          <Presence waves state={launching ? "connecting" : primary?.ready ? "ready" : "dormant"} label={primary ? "Open " + primary.name : "Guided setup"} onClick={open}/>
          {list.length > 1 && <button disabled={launching} aria-label="Next assistant" onClick={() => select(list[(index + 1) % list.length].id)}><ChevronRight/></button>}
        </div>
        {primary ? <div key={primary.id} className="workspace-copy" aria-live="polite">
          <p className="vl-eyebrow">{primary.venue}</p>
          <h1>{primary.name}</h1>
          <p>{primary.ready ? primary.wakePhrase ? <>Say <em>“{primary.wakePhrase}”</em> after opening.</> : "Tap to start after opening." : "Connect this venue to Square to start."}</p>
          <div className="workspace-actions">
            <button className="vl-btn-primary" onClick={open} disabled={launching}><AudioLines size={18}/>{launching ? "Opening…" : primary.ready ? "Open assistant" : "Connect Square"}</button>
            <Link href={`/assistants/edit/${primary.id}`} className="vl-btn-outline"><SlidersHorizontal size={16}/>Edit</Link>
          </div>
          {launchIssue && <p role="alert" className="mt-4 text-sm text-vl-danger">{launchIssue.message}</p>}
        </div> : <div className="workspace-copy">
          <p className="vl-eyebrow">Your workspace</p>
          <h1>Meet your <em>assistant.</em></h1>
          <p>Choose a name, connect Square, and find a voice.</p>
          <div className="workspace-actions">
            <Link className="vl-btn-primary" href="/onboarding">Guide me <ArrowRight size={16}/></Link>
            <Link className="vl-btn-outline" href="/assistants/new">Custom setup</Link>
          </div>
        </div>}
      </div>
      {primary && <div className="workspace-dock">
        <Link href="/onboarding" className="vl-btn-outline"><Plus size={16}/> New assistant</Link>
        {list.length > 1 && <select aria-label="Choose assistant" value={primary.id} disabled={launching} onChange={e => select(e.target.value)}>
          {list.map((a,i) => <option key={a.id} value={a.id}>{i+1} · {a.name} — {a.venue}</option>)}
        </select>}
        <Link href="/assistants/new" className="tide-link">Custom setup</Link>
        <button aria-label={"Remove " + primary.name} title="Remove assistant" disabled={launching || deleteAssistant.isPending} onClick={() => {
          if (window.confirm(`Remove ${primary.name}? Its launch links will stop working. This cannot be undone.`)) {
            deleteAssistant.mutate(primary.id, { onSuccess: () => setSelectedId(null) });
          }
        }}><Trash2 size={17}/></button>
      </div>}
      {deleteAssistant.error && <p role="alert" className="text-sm text-vl-danger">{deleteAssistant.error.message}</p>}
    </section>
  );
}

interface AgentProfile {
  id: string;
  venueId: number | null;
  displayName: string;
  wakePhrase: string;
  wakeMode?: string;
  voicePipelineProvider: string;
  noiseMode: string;
  allowedTools: string[];
  confirmationPolicy: Record<string, unknown>;
}

interface AssistantSummary {
  id: string;
  venueId: number | null;
  name: string;
  venue: string;
  wakePhrase: string;
  ready: boolean;
}

function useAgentProfiles() {
  return useQuery({
    queryKey: ["/api/v1/agent-profiles"],
    queryFn: async () => {
      const token = localStorage.getItem("voycelab_token") || "";
      const res = await fetch("/api/v1/agent-profiles", { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message ?? body.error ?? `Failed to load assistants (${res.status})`);
      }
      const data = await res.json();
      return (data.profiles ?? []) as AgentProfile[];
    },
    enabled: !!localStorage.getItem("voycelab_token"),
  });
}

function useDeleteAssistant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (assistantId: string) => {
      const token = localStorage.getItem("voycelab_token") || "";
      const res = await fetch(`/api/v1/agent-profiles/${encodeURIComponent(assistantId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message ?? body.error ?? `Failed to remove assistant (${res.status})`);
      }
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/v1/agent-profiles"] }); },
  });
}

/** Open in the same tab. The live surface has a direct link back to this workspace. */
async function launchAssistant(venueId: number | null, agentProfileId: string): Promise<{ message: string } | null> {
  try {
    const token = localStorage.getItem("voycelab_token") || "";
    const res = await fetch("/api/auth/exchange/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...(venueId ? { venueId } : {}), agentProfileId }),
    });
    if (!res.ok) throw new Error("Couldn't open the assistant. Try again.");
    const { code } = await res.json();
    const isLocalDev = !import.meta.env.PROD && (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
    const baseUrl = isLocalDev ? `${window.location.protocol}//${window.location.hostname}:8081/` : `${window.location.origin}/agent/`;
    const url = `${baseUrl}?code=${encodeURIComponent(code)}&agentProfileId=${encodeURIComponent(agentProfileId)}`;
    window.location.assign(url);
    return null;
  } catch (e) {
    console.error(e);
    return { message: e instanceof Error ? e.message : "Couldn't open the assistant. Try again." };
  }
}
