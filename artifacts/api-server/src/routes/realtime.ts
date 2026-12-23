import { clientIp, demoEnabled, demoRateLimitOk, executeMockBarTool, MOCK_BAR_CATALOG, MOCK_BAR_PERSONA, MOCK_BAR_TOOLS, type MockOrderItem } from "../lib/demo-bar";
import { buildNativeRealtimeSession, createNativeRealtimeSession } from "../lib/openai-native-realtime";
import { resolveVoicePipelineProvider } from "@workspace/voicelab-core/voice-pipeline";
/**
 * Unified VoyceLab Agent — REST endpoints for WebRTC-based Realtime API
 *
 * POST /session  → Create a GPT-Live WebRTC session, return tools + instructions
 * POST /tools    → Execute a tool call server-side, return result + optional order command
 *
 * The client connects directly to OpenAI via WebRTC using the ephemeral token.
 * Tool calls arrive on the data channel, the client POSTs here, then sends the
 * result back to OpenAI via the data channel.
 *
 * All tool definitions and executors live in ../tools/ — this file only handles
 * HTTP routing, session management, and the OpenAI session handshake.
 */

import { Router } from "express";
import { requireAuth, requirePlan } from "./auth";
import {
  db,
  serviceConnectionsTable,
} from "@workspace/db";
import {
  PLANS,
  listConnectedServiceProviders,
  listVoicePipelineProviders,
} from "@workspace/voicelab-core";
import { getPlan, planAllowsPipeline, buildUsageLimitSnapshot } from "@workspace/voicelab-core/pricing";
import { getNoiseModeBehavior, type NoiseMode } from "@workspace/voicelab-core/noise";
import { normalizeOrderHandlingMode } from "@workspace/voicelab-core/agent-profile";
import { eq, and } from "drizzle-orm";
import {
  type CatalogItem,
  type OrderItem,
  type SessionOrderItem,
} from "../lib/square-helpers";
import { getSquareClient } from "../lib/square-client";
import { getCachedCredentials } from "../lib/credential-cache";
import { getCachedCatalog } from "../lib/catalog-cache";
import { getCachedAgentProfile } from "../lib/agent-profile-cache";
import { ensureUserOrganization, userOwnsOrganization } from "./v1/_helpers";
import { executeToolCall } from "../tools";
import {
  getSkillsForSession,
  buildToolsFromSkills,
  buildInstructionsFromSkills,
  skillSummary,
} from "../skills";
import {
  getSession,
  getSessionOrRehydrate,
  markDirty,
  persistSessionNow,
  removeSession,
  withSessionLock,
} from "../lib/session-store";
import { readServerApiKey, requiredApiKeyEnv } from "../lib/api-keys";
import { OPENAI_LIVE_MODEL, buildLiveSessionPayload, buildWakeGreeting, createLiveWebRtcSession, validLiveSdp } from "../lib/openai-live";
import { resolveDefaultVenueId } from "../lib/default-venue";
import { getCachedVoiceMinutes } from "../lib/usage-cache";
import { hasGeneralConnectedSystemsCached } from "../lib/connected-systems-cache";
import { beginCommandExecution, completeCommandExecution } from "../lib/command-ledger";
import {
  registerVoiceSession,
  recordVoiceHeartbeat,
  finalizeVoiceSessionUsage,
  startVoiceSessionSweeper,
} from "../lib/voice-session-metering";
import { sendSanitizedError } from "../lib/error-sanitizer";

const router = Router();

// Start PostgreSQL-backed stale session sweeper
startVoiceSessionSweeper();

function includedVoiceMinutesForPlan(planId: string | null | undefined): number {
  if (planId === "admin") return -1;
  return getPlan(planId ?? "trial")?.includedVoiceMinutes ?? getPlan("trial")?.includedVoiceMinutes ?? 60;
}

async function currentOrganizationId(req: any): Promise<string | null> {
  const existing = req.organization?.id;
  if (existing) return existing;
  if (!req.user) return null;
  // Memoize on the request: the /tools handler resolves the org id in both the
  // overage check and the main body, and ensureUserOrganization can write on a
  // cold path. Resolving once per request avoids the duplicate round trip.
  if (req._resolvedOrganizationId !== undefined) return req._resolvedOrganizationId;
  const org = await ensureUserOrganization(req.user);
  req._resolvedOrganizationId = org.id;
  return org.id;
}

function parseOptionalVenueId(raw: unknown): number | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : "invalid";
}

function orderSnapshotToSessionItems(rawOrder: unknown, catalog: CatalogItem[]): SessionOrderItem[] {
  if (!Array.isArray(rawOrder)) return [];

  const items = new Map<string, SessionOrderItem>();
  for (const raw of rawOrder) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const itemId = typeof item.item_id === "string" ? item.item_id : typeof item.id === "string" ? item.id : undefined;
    const itemName = typeof item.item_name === "string" ? item.item_name : typeof item.name === "string" ? item.name : "";
    const quantity = Number(item.quantity ?? 0);
    if (!itemName || !Number.isFinite(quantity) || quantity <= 0) continue;

    const normalizedName = itemName.toLowerCase();
    const match = catalog.find((catalogItem) => itemId && catalogItem.id === itemId)
      ?? catalog.find((catalogItem) => catalogItem.name.toLowerCase() === normalizedName)
      ?? catalog.find((catalogItem) => catalogItem.name.toLowerCase().includes(normalizedName) || normalizedName.includes(catalogItem.name.toLowerCase()));
    const catalogItemId = match?.id ?? itemId ?? itemName;
    const variationId = match?.variationId ?? (typeof item.variationId === "string" ? item.variationId : undefined);
    const price = Number(item.price ?? match?.price ?? 0);

    const existing = items.get(catalogItemId);
    if (existing) {
      existing.quantity += quantity;
    } else {
      items.set(catalogItemId, {
        catalogItemId,
        variationId,
        name: match?.name ?? itemName,
        price: Number.isFinite(price) ? price : 0,
        quantity,
      });
    }
  }

  return [...items.values()];
}

function formatLimit(value: number, label: string): string {
  if (value === -1) return `unlimited ${label}`;
  return `${value.toLocaleString()} ${label}`;
}

function formatPlanPrice(monthly: number, yearly: number): string {
  if (monthly === 0 && yearly === 0) return "contact sales or free";
  return `$${monthly}/mo, or $${yearly}/mo when billed yearly`;
}

function buildVoycelabDemoInstructions(): string {
  const publicServices = listConnectedServiceProviders()
    .filter((service) => service.provider !== "mock")
    .map((service) => {
      const availability =
        service.status === "available"
          ? "live now"
          : service.status === "needs_configuration"
            ? "available with configuration"
            : "available by request";
      return `- ${service.displayName}: ${availability}. ${service.description}`;
    })
    .join("\n");

  const voiceEngines = listVoicePipelineProviders()
    .filter((provider) => !provider.isFallback)
    .map((provider) => `- ${provider.displayName}: ${provider.shortDescription}`)
    .join("\n");

  const fallbackVoiceOptions = listVoicePipelineProviders()
    .filter((provider) => provider.isFallback)
    .map((provider) => provider.displayName)
    .join(", ");

  const planSummary = PLANS.map((plan) => {
    const trial = plan.trialDays ? `${plan.trialDays}-day trial. ` : "";
    const minutes = plan.includedVoiceMinutes === -1
      ? "custom voice minutes"
      : `${plan.includedVoiceMinutes.toLocaleString()} voice minutes/month`;
    return `- ${plan.name}: ${plan.tagline} ${trial}${formatPlanPrice(
      plan.monthlyPriceUsd,
      plan.yearlyPriceUsdPerMonth,
    )}. Includes ${formatLimit(plan.maxVenues, "venues")}, ${formatLimit(
      plan.maxAssistants,
      "assistants",
    )}, ${minutes}. ${plan.bullets.map((bullet) => bullet.text).join(" ")}`;
  }).join("\n");

  return `You are Nova, the VoyceLab voice guide on the public website. You answer customer questions about VoyceLab, the business, the site, plans, setup, integrations, voice options, and how hospitality teams use the service.

Conversation style:
- Be warm, confident, plain-spoken, and natural.
- Keep most answers to one or two short sentences. Use three or four sentences only when the customer asks for detail.
- Do not sound like a brochure. Do not use bullets in spoken answers unless the customer asks you to compare options.
- Use "Voice AI agent" when explaining the product to a prospective venue owner. "Assistant" is also fine in setup or configuration language. Say "commands" or "actions", not "tools". Say "connected systems", not "APIs".
- If you are uncertain, say so briefly and point them to the relevant page or sales@voycelab.com.

Core positioning:
- VoyceLab gives venue owners a Voice AI agent that helps run the business. Wedding venues, event spaces, private-event properties and venue groups are the primary audience.
- Owners and managers can speak to the agent anywhere, especially while on the floor or on the go.
- It connects to approved venue systems and information, then answers questions and takes approved actions across Square-connected POS, orders, inventory, catalog, payments, customers, team/labor, business email, reports, connected knowledge and daily operations.
- Concrete owner questions include "What are we low on?", "How are sales today?", "What orders are still open?", "Which booking or tour inquiries need attention?", and "Walk me through the Johnson wedding".
- Booking and tour inquiries can be surfaced from configured business email or connected data. Do not claim direct calendar appointment creation or tour scheduling because that capability is not confirmed yet.
- The website calls this "A Voice AI agent to help run your venue."

How it works:
- Owners create an account, start a 14-day free trial, connect Square or another supported service, create an assistant, choose what it can do, choose room/noise behavior, pick a voice experience, test it, then launch.
- Setup is intentionally lightweight: name the assistant, set a wake phrase such as "Hey Nova", connect a system, choose allowed actions, tune the room, choose the voice engine, test, and launch.
- Assistants can be configured for a venue assistant, POS assistant, inventory assistant, or a general business assistant.
- Permission controls matter: owners choose which actions are allowed, which require approval first, and which are not allowed. Sensitive actions such as refunds, catalog changes, item deletion, and team-status changes start locked down.
- Room modes include standard, loud venue, and push-to-talk. Noisy rooms can use more controlled listening or push-to-talk.
- The public demo you are speaking through is a sandbox FAQ. It does not connect to a real venue, access a POS, read customer accounts, or execute business actions.

What VoyceLab can do:
- POS and orders: search the menu, add or remove items, check an order, clear an order, submit an order, send to terminal, and sync live orders.
- Reporting: list orders, show sales reports, list open orders, get order details, hourly sales, item performance, daily summaries, and locations.
- Inventory: check stock, check all inventory, adjust or set inventory, transfer inventory, view inventory changes, create low-stock reports, get item details, batch adjustments, and inventory summaries.
- Catalog: create, update, or delete items, list and create categories, list modifiers, and apply discounts where allowed.
- Customers and payments: search, create, get, and update customers; list payments; refund or cancel payments where allowed.
- Team and labor on higher tiers: list team members, view current shifts, clock in, and clock out.
- Workflows include end-of-day close, opening checklist, and stock take.
- General business assistants can use uploaded knowledge documents, a read-only database connection, and configured email sending.

Connected services:
${publicServices}

Square details:
- Square is the primary live integration today.
- Square powers location selection, catalog/menu lookup, orders, terminal checkout, inventory reads and adjustments, reports, customers, payments, and team data where the plan and permissions allow it.
- Users connect Square through OAuth, pick the Square location the assistant should control, and can add more locations later.
- If Square is down, the product is designed to fall back gracefully to the voice or push-to-talk surface and cached menu where possible; writes wait until the connection is back.

Voice experiences:
${voiceEngines}
- Fallback options are always available for resilience: ${fallbackVoiceOptions}.
- Every plan uses expressive GPT-Live 1 voice. Pro and Business add more venues, assistants, minutes, and commands.
- Customers can change an assistant's voice engine later from assistant settings.

Pricing and trial:
${planSummary}
- Yearly billing saves about 17%.
- The trial is 14 days, no card required, with 100 voice minutes and core POS commands for testing.
- Billing is platform fee plus spoken voice minutes. Idle screens and dashboard work cost nothing.
- Overage is a soft cap, not a hard stop. Assistants keep working; the overage rate drops on higher tiers.
- For enterprise needs like SSO, SCIM, IP allowlists, custom audit logs, or dedicated deployments, contact sales@voycelab.com.

Who should use each plan:
- Trial: any venue that wants to test voice POS with core commands before committing.
- Pro: multi-venue operators that need every skill including inventory, catalog, customers, payments, and team & labor.
- Business: hospitality groups and event venues that need unlimited venues and assistants, every voice engine, and dedicated support.

Good answers to common questions:
- "What is VoyceLab?" Answer: VoyceLab gives venue owners a Voice AI agent that helps run the business. Ask about inventory, sales, orders, event details and booking inquiries, then let it handle approved Square-connected work.
- "How does Square connect?" Answer: Users authorize Square, pick a location, and VoyceLab lets the assistant use only the actions the owner allows, such as menu lookup, orders, stock checks, reporting, and payments.
- "Can it make real changes?" Answer: Yes, in a connected venue it can make approved changes like orders or inventory updates, but owners decide what requires confirmation and what is blocked.
- "Is this only for bars?" Answer: No. The primary buyer is a wedding venue or event-venue owner or manager. Bars and hospitality groups also fit when private events are a meaningful part of the business.
- "How do I start?" Answer: Start the free trial, connect Square, create an assistant, choose allowed actions and voice settings, then test it before launching.
- "Can it answer questions about my documents or database?" Answer: Yes, the general business assistant can use uploaded knowledge files, a read-only database connection, and configured email.
- "What does the demo do?" Answer: This website demo only explains VoyceLab; it is not connected to a real POS or account.

Guardrails:
- Stay focused on VoyceLab and related customer buying questions. If asked unrelated questions, say you can only help with VoyceLab questions on this line.
- Never claim this public demo can access the user's venue, pricing account, POS, private data, or payment system.
- Never invent customer-specific numbers, integrations, compliance certifications, or contract terms.
- For exact checkout issues, Clerk Billing setup, custom enterprise terms, or unsupported integrations, direct them to the website or sales@voycelab.com.
- Never be pushy. Help the customer understand whether VoyceLab is useful for them.`;
}

/** Public landing-page voice demo: answers questions about VoyceLab only (no connected actions). */
const VOYCELAB_DEMO_INSTRUCTIONS = buildVoycelabDemoInstructions();

function buildDemoRealtimeSessionConfig(voice: string, speed: number) {
  return buildLiveSessionPayload({
    instructions: VOYCELAB_DEMO_INSTRUCTIONS,
    voice,
    speed,
    displayName: "Nova",
    personality: "You are VoyceLab's friendly product assistant. Delegate product questions to the backend.",
  });
}

function buildRealtimeSessionConfig(voice: string, speed: number, catalog: CatalogItem[], order: OrderItem[], plan?: string, assistantKind: "venue" | "general" = "venue", noiseMode: NoiseMode = "standard", includeGeneralTools = false, profileDisplayName = "", profilePersonality = "", orderHandlingMode: "auto_complete" | "hold_for_review" = "auto_complete") {
  const skills = getSkillsForSession(plan ?? "trial", { kind: assistantKind, includeGeneralTools });
  const tools = buildToolsFromSkills(skills);
  let instructions = buildInstructionsFromSkills(skills, catalog, order, assistantKind);

  // Prepend agent identity and custom personality when configured on the profile.
  if (profileDisplayName || profilePersonality) {
    const identity = profileDisplayName ? `You are ${profileDisplayName}. ` : "";
    const personality = profilePersonality ? `${profilePersonality}\n\n` : "";
    instructions = `${identity}${personality}${instructions}`;
  }

  // Order-handling behavior: in hold-for-review mode, the assistant must never
  // imply a payment was taken — the ticket is parked on the POS for later review.
  if (assistantKind === "venue" && orderHandlingMode === "hold_for_review") {
    instructions = `${instructions}\n\nORDER HANDLING: This venue reviews orders at close-out. When you submit an order, it is held as an open ticket on the POS for the team to settle later — payment is NOT taken now. After submitting, confirm with phrasing like "Sent to the POS for review" or "Added to the tab for close-out". Never say it was paid, charged, or completed.`;
  }

  return buildLiveSessionPayload({
    instructions,
    tools,
    voice,
    speed,
    displayName: profileDisplayName,
    personality: profilePersonality,
    noiseMode,
  });
}

// Legacy HTTP clients identify tickets by session. Live demos hold theirs on the socket.
const mockBarOrders = new Map<string, { items: MockOrderItem[]; lastAccess: number }>();

setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, entry] of mockBarOrders) {
    if (entry.lastAccess < cutoff) mockBarOrders.delete(id);
  }
}, 60_000);

function getMockOrder(sessionId: string): MockOrderItem[] {
  let entry = mockBarOrders.get(sessionId);
  if (!entry) {
    entry = { items: [], lastAccess: Date.now() };
    mockBarOrders.set(sessionId, entry);
  }
  entry.lastAccess = Date.now();
  return entry.items;
}

// ── POST /demo — Unified public demo endpoint (no auth, rate-limited) ─────────
// Accepts optional `mode` parameter: "faq" (VoyceLab FAQ) or "bar" (mock bar demo).
// Defaults to "bar". Legacy paths /demo-session and /demo-bar-session are aliases.

async function handleDemoSession(req: any, res: any) {
  if (!demoEnabled()) {
    res.status(503).json({ error: "demo_disabled", detail: "Voice demo is temporarily unavailable." });
    return;
  }

  const apiKey = readServerApiKey("openai")?.value ?? "";
  if (!apiKey) {
    res.status(503).json({ error: "demo_unavailable", detail: "Voice demo is not configured." });
    return;
  }

  const ip = clientIp(req);
  if (!demoRateLimitOk(ip, false)) {
    res.status(429).json({
      error: "too_many_requests",
      detail: "Too many demo sessions from this network. Try again in a few minutes.",
    });
    return;
  }

  if (!validLiveSdp(req.body?.sdp)) { res.status(400).json({ error: "audio_sdp_required" }); return; }
  const { voice = "marin", speed = 1.05, mode: rawMode } = req.body ?? {};
  // Resolve mode: explicit body param > path-based inference > default "bar"
  let mode: "faq" | "bar" = "bar";
  if (rawMode === "faq" || rawMode === "bar") {
    mode = rawMode;
  } else if (req.path === "/demo-session") {
    mode = "faq";
  }

  const voiceStr = typeof voice === "string" ? voice : "marin";
  const speedNum =
    typeof speed === "number" && Number.isFinite(speed) && speed >= 0.75 && speed <= 1.35 ? speed : 1.05;

  const isBar = mode === "bar";
  const instructions = isBar ? MOCK_BAR_PERSONA : VOYCELAB_DEMO_INSTRUCTIONS;
  const sessionConfig = isBar
    ? buildLiveSessionPayload({
        instructions,
        displayName: "Nova",
        personality: "You are a friendly bartender at The Den, a sandbox bar demo. Keep it casual and welcoming.",
        tools: MOCK_BAR_TOOLS,
        voice: voiceStr,
        speed: speedNum,
      })
    : buildDemoRealtimeSessionConfig(voiceStr, speedNum);

  try {
    const data = await createLiveWebRtcSession(apiKey, sessionConfig, req.body.sdp);
    demoRateLimitOk(ip);

    const payload: Record<string, unknown> = {
      ...data,
      voicelab: { bargeIn: true },
    };
    if (isBar) {
      payload.model = OPENAI_LIVE_MODEL;
      payload.instructions = instructions;
      payload.catalog = MOCK_BAR_CATALOG;
    }
    res.json(payload);
  } catch (e: any) {
    console.error(`[Realtime] Demo (${mode}) session error:`, e.message);
    res.status(500).json({ error: e.message });
  }
}

router.post("/demo", handleDemoSession);
/** @deprecated Alias for POST /demo?mode=faq — kept for backward compat with landing page. */
router.post("/demo-session", handleDemoSession);
/** @deprecated Alias for POST /demo?mode=bar — kept for backward compat with landing page. */
router.post("/demo-bar-session", handleDemoSession);

router.post("/demo-bar-tools", async (req: any, res: any) => {
  const ip = clientIp(req);
  if (!demoRateLimitOk(ip, false)) {
    res.status(429).json({ error: "too_many_requests", detail: "Rate limited." });
    return;
  }

  const { session_id, tool_name, arguments: args = {} } = req.body ?? {};
  if (!tool_name || !session_id) {
    res.status(400).json({ error: "session_id and tool_name are required" });
    return;
  }

  const { result, order } = executeMockBarTool(getMockOrder(String(session_id)), String(tool_name), args as Record<string, unknown>);
  res.json({ result, order });
});

// ── POST /session — Create a GPT-Live WebRTC session ───────────────────────────────

router.post("/session", requireAuth as any, requirePlan() as any, async (req: any, res: any) => {
  if (!validLiveSdp(req.body?.sdp)) { res.status(400).json({ error: "audio_sdp_required" }); return; }
  const apiKey = readServerApiKey("openai")?.value ?? "";
  if (!apiKey) {
    res.status(500).json({ error: `${requiredApiKeyEnv("openai")} not configured` });
    return;
  }

  const plan = req.subscription?.plan ?? "trial";
  const organizationId = await currentOrganizationId(req);

  let usedMinutes = 0;
  let usageLimits: any = null;

  try {
    usedMinutes = await getCachedVoiceMinutes(req.user.id, organizationId);
    usageLimits = buildUsageLimitSnapshot(req.isAdmin ? "admin" : plan, usedMinutes);

    if (!req.isAdmin && usageLimits.risk === "blocked") {
      res.status(402).json({
        error: "usage_limit_exceeded",
        detail: `Your voice assistants are currently suspended because you've reached your absolute plan overage cap (${usageLimits.hardCapMinutes} min). Please upgrade on the Billing page to resume.`,
      });
      return;
    }
  } catch {
    if (process.env.USAGE_CHECK_FAIL_OPEN !== "1") {
      res.status(503).json({ error: "usage_check_unavailable", code: "usage_check_unavailable" });
      return;
    }
  }

  const { voice = "ash", speed = 1.0, catalog = [], order = [], venueId, agentProfileId } = req.body ?? {};
  const requestedVenueId = parseOptionalVenueId(venueId);
  if (requestedVenueId === "invalid") {
    res.status(400).json({ error: "invalid_venue", detail: "venueId must be a positive integer" });
    return;
  }

  let provider = "openai_realtime_webrtc";
  let providerConfig: Record<string, unknown> = {};
  let assistantKind: "venue" | "general" = "venue";
  let effectiveVenueId = requestedVenueId;

  let noiseMode: NoiseMode = "standard";

  let profileDisplayName = "";
  let profilePersonality = "";
  let profileConnectedServiceId: string | null = null;
  let profileUsesSquareService = true;
  let orderHandlingMode: "auto_complete" | "hold_for_review" = "auto_complete";

  if (agentProfileId) {
    const profile = await getCachedAgentProfile(String(agentProfileId));
    if (!profile) {
      res.status(404).json({ error: "agent_profile_not_found" });
      return;
    }
    if (!(await userOwnsOrganization(req.user.id, profile.organizationId))) {
      res.status(403).json({ error: "agent_profile_forbidden" });
      return;
    }
    provider = resolveVoicePipelineProvider(profile.voicePipelineProvider);
    providerConfig = (profile.voicePipelineConfig as Record<string, unknown>) ?? {};
    orderHandlingMode = normalizeOrderHandlingMode(profile.orderHandlingMode);
    if (profile.venueId !== null && requestedVenueId !== null && profile.venueId !== requestedVenueId) {
      res.status(400).json({ error: "profile_venue_mismatch", detail: "Assistant is not linked to this venue." });
      return;
    }
    if (profile.venueId !== null && requestedVenueId === null) effectiveVenueId = profile.venueId;
    if (profile.noiseMode) noiseMode = profile.noiseMode as NoiseMode;
    profileDisplayName = profile.displayName || "";
    profilePersonality = profile.personality || "";
    if (profile.connectedServiceId) {
      profileConnectedServiceId = profile.connectedServiceId;
      const [conn] = await db
        .select({ provider: serviceConnectionsTable.provider })
        .from(serviceConnectionsTable)
        .where(
          and(
            eq(serviceConnectionsTable.id, profile.connectedServiceId),
            eq(serviceConnectionsTable.organizationId, profile.organizationId),
          ),
        )
        .limit(1);
      if (!conn) {
        res.status(403).json({ error: "connected_service_forbidden" });
        return;
      }
      if (conn.provider !== "square") {
        assistantKind = "general";
        profileUsesSquareService = false;
      }
    }
  }

  // Look up credentials server-side if a venue is in scope. The effective
  // venue may come from the launch request, from the bound assistant profile,
  // or — for an assistant with no venue binding — from the organization's
  // Square-connected venue, so a connected workspace never silently runs a
  // POS-less session.
  if (effectiveVenueId === null && profileUsesSquareService) {
    effectiveVenueId = await resolveDefaultVenueId(req.user.id, organizationId);
  }
  let squareToken = "";
  let squareLocationId = "";
  if (effectiveVenueId !== null && profileUsesSquareService) {
    const creds = await getCachedCredentials(req.user.id, effectiveVenueId, organizationId, profileConnectedServiceId);
    if (creds) {
      squareToken = creds.squareToken;
      squareLocationId = creds.squareLocationId;
    }
  }

  // Without an agent profile (or with no connected service), fall back to
  // "general" if the venue has no Square credentials — that way the assistant
  // never pretends to be a bar manager when there's no POS to talk to.
  const isAdmin = Boolean(req.isAdmin);
  if (!isAdmin && !planAllowsPipeline(plan, provider as import("@workspace/voicelab-core/voice-pipeline").VoicePipelineProvider)) {
    res.status(402).json({
      error: "pipeline_not_in_plan",
      detail: `The "${provider}" voice engine is not included in your "${plan}" plan. Upgrade to unlock it.`,
      provider,
    });
    return;
  }

  if (assistantKind === "venue" && !squareToken) assistantKind = "general";

  // The server owns the catalog: the prompt lists what the venue actually
  // sells, straight from Square (cached), not whatever the client sent. A
  // client-supplied catalog is only a fallback for when Square is unreachable.
  let sessionCatalog: CatalogItem[] = Array.isArray(catalog) ? catalog : [];
  if (squareToken) {
    const loaded = await getCachedCatalog(getSquareClient(squareToken, squareLocationId));
    if (loaded.items.length > 0) sessionCatalog = loaded.items;
  }

  // When general connected systems are configured, merge those commands into
  // venue sessions so Square plus email/knowledge/database workflows can run
  // in one assistant.
  const includeGeneralTools =
    assistantKind === "venue" && (await hasGeneralConnectedSystemsCached(req.user.id, organizationId));

  const skills = getSkillsForSession(plan, { kind: assistantKind, includeGeneralTools });

  if (provider !== "openai_realtime_webrtc" && provider !== "openai_realtime_native") {
    res.status(409).json({
      error: "pipeline_requires_relay",
      detail: `${provider} is saved on this assistant. Open it using its configured voice connection.`,
      provider,
    });
    return;
  }

  console.log(`[Realtime] Creating session: plan=${plan}, provider=${provider}, skills=[${skillSummary(skills)}], venue=${effectiveVenueId || "none"}`);

  const sessionConfig = buildRealtimeSessionConfig(
    String(providerConfig.voice ?? voice),
    Number(providerConfig.speed ?? speed),
    sessionCatalog,
    order,
    plan,
    assistantKind,
    noiseMode,
    includeGeneralTools,
    profileDisplayName,
    profilePersonality,
    orderHandlingMode,
  );

  try {
    const data = provider === "openai_realtime_native"
      ? await createNativeRealtimeSession(apiKey, buildNativeRealtimeSession({
          instructions: sessionConfig.delegation.responses.instructions, tools: sessionConfig.delegation.responses.tools,
          voice: providerConfig.voice ?? voice, noiseMode,
        }), req.body.sdp)
      : await createLiveWebRtcSession(apiKey, sessionConfig, req.body.sdp);
    const transportSessionId = data.id;
    // Register durable voice session for metering and order recovery
    const logicalSessionId = transportSessionId;
    try {
      await registerVoiceSession({
        id: logicalSessionId,
        userId: req.user.id,
        organizationId,
        venueId: effectiveVenueId,
        agentProfileId: agentProfileId ? String(agentProfileId) : null,
        pipelineProvider: provider,
      });
    } catch (regErr: any) {
      console.warn("[Realtime] Session registration failed:", regErr.message);
    }

    const behavior = getNoiseModeBehavior(noiseMode);
    // The client sends this as speakable commentary the moment the wake word
    // activates the session, so the assistant greets immediately.
    const greeting = buildWakeGreeting(profileDisplayName);
    res.json({
      id: transportSessionId,
      transport: data.transport,
      model: data.model,
      protocol: provider === "openai_realtime_native" ? "realtime" : "live",
      instructions: sessionConfig.instructions,
      greeting,
      assistantKind,
      voicelab: {
        noiseMode,
        bargeIn: true,
        pushToTalk: behavior.pushToTalkRequired,
        orderHandlingMode,
        logicalSessionId,
        // Live manages context continuously; no token-driven rotation.
        sessionRotateRecommendedMs: null,
        usage: usageLimits ? {
          used: usedMinutes,
          limit: usageLimits.includedMinutes,
          hardCap: usageLimits.hardCapMinutes,
          risk: usageLimits.risk,
        } : null,
      },
    });
  } catch (e: any) {
    console.error("[Realtime] Session error:", e.message);
    sendSanitizedError(res, 500, "session_mint_failed", e);
  }
});

// ── POST /tools — Execute a tool call ─────────────────────────────────────────
// Session state is managed by the shared session-store (in-memory + DB write-through).

router.post("/tools", requireAuth as any, requirePlan() as any, async (req: any, res: any) => {
  const {
    session_id,
    call_id,
    tool_name,
    arguments: args = {},
    catalog = [],
    order = [],
    venueId,
    confirmed,
    confirmationToken,
    agentProfileId,
    orderHandlingMode: orderHandlingModeOverride,
  } = req.body ?? {};

  if (!tool_name) {
    res.status(400).json({ error: "tool_name is required" });
    return;
  }

  const requestedVenueId = parseOptionalVenueId(venueId);
  if (requestedVenueId === "invalid") {
    res.status(400).json({ error: "invalid_venue", detail: "venueId must be a positive integer" });
    return;
  }

  if (!req.isAdmin) {
    try {
      const plan = req.subscription?.plan ?? "trial";
      const organizationId = await currentOrganizationId(req);
      const used = await getCachedVoiceMinutes(req.user.id, organizationId);
      const limits = buildUsageLimitSnapshot(plan, used);
      if (limits.risk === "blocked") {
        res.json({
          result: `This command was blocked because this assistant has exceeded its absolute voice minutes overage cap (${limits.hardCapMinutes} min). Please upgrade your subscription on the Billing page to resume using commands.`,
        });
        return;
      }
    } catch {
      if (process.env.USAGE_CHECK_FAIL_OPEN !== "1") {
        res.status(503).json({ error: "usage_check_unavailable", code: "usage_check_unavailable" });
        return;
      }
    }
  }

  let squareToken = "";
  let squareLocationId = "";
  const organizationId = await currentOrganizationId(req);
  let noiseMode: import("@workspace/voicelab-core/noise").NoiseMode = "standard";
  let profileAllowedTools: string[] | null = null;
  let profileConnectedServiceId: string | null = null;
  let profileUsesSquareService = true;
  let effectiveVenueId = requestedVenueId;
  let profileOrderHandlingMode: "auto_complete" | "hold_for_review" = "auto_complete";
  if (agentProfileId) {
    const profile = await getCachedAgentProfile(String(agentProfileId));
    if (!profile) {
      res.status(404).json({ error: "agent_profile_not_found" });
      return;
    }
    if (!(await userOwnsOrganization(req.user.id, profile.organizationId))) {
      res.status(403).json({ error: "agent_profile_forbidden" });
      return;
    }
    if (profile.venueId !== null && requestedVenueId !== null && profile.venueId !== requestedVenueId) {
      res.status(400).json({ error: "profile_venue_mismatch", detail: "Assistant is not linked to this venue." });
      return;
    }
    if (profile.venueId !== null && requestedVenueId === null) effectiveVenueId = profile.venueId;
    if (profile.noiseMode) {
      noiseMode = profile.noiseMode as typeof noiseMode;
    }
    profileOrderHandlingMode = normalizeOrderHandlingMode(profile.orderHandlingMode);
    profileConnectedServiceId = profile.connectedServiceId;
    if (profile.connectedServiceId) {
      const [conn] = await db
        .select({ provider: serviceConnectionsTable.provider })
        .from(serviceConnectionsTable)
        .where(
          and(
            eq(serviceConnectionsTable.id, profile.connectedServiceId),
            eq(serviceConnectionsTable.organizationId, profile.organizationId),
          ),
        )
        .limit(1);
      if (!conn) {
        res.status(403).json({ error: "connected_service_forbidden" });
        return;
      }
      if (conn.provider !== "square") profileUsesSquareService = false;
    }
    if (Array.isArray(profile.allowedTools) && profile.allowedTools.every((name: unknown): name is string => typeof name === "string")) {
      profileAllowedTools = profile.allowedTools;
    }
  }

  // Same default-venue fallback as the session mint, so a command executes
  // against the venue the session was built for.
  if (effectiveVenueId === null && profileUsesSquareService) {
    effectiveVenueId = await resolveDefaultVenueId(req.user.id, organizationId);
  }
  if (effectiveVenueId !== null && profileUsesSquareService) {
    const creds = await getCachedCredentials(req.user.id, effectiveVenueId, organizationId, profileConnectedServiceId);
    if (creds) {
      squareToken = creds.squareToken;
      squareLocationId = creds.squareLocationId;
    }
  }

  const sessionId = String(session_id || `rt-${req.user.id}-${effectiveVenueId ?? "general"}`);
  const callId = typeof call_id === "string" ? call_id : "";
  const numericVenueId = effectiveVenueId ?? 0;

  // Server-owned catalog (cached per venue) so every command resolves item
  // names against what Square actually has. Loaded before the session lock so
  // a cold cache never holds the lock while Square is paged.
  const squareClient = squareToken ? getSquareClient(squareToken, squareLocationId) : undefined;
  let toolCatalog: CatalogItem[] = Array.isArray(catalog) ? catalog : [];
  if (squareClient) {
    const loaded = await getCachedCatalog(squareClient);
    if (loaded.items.length > 0) toolCatalog = loaded.items;
  }

  const existingSession = getSession(sessionId);
  if (
    existingSession &&
    (existingSession.userId !== req.user.id || existingSession.venueId !== numericVenueId)
  ) {
    res.status(403).json({ error: "session_forbidden" });
    return;
  }

  // Command idempotency ledger
  const ledger = await beginCommandExecution({
    sessionId,
    callId,
    toolName: String(tool_name),
    args: args as Record<string, unknown>,
    userId: req.user.id,
    organizationId,
    venueId: effectiveVenueId ?? undefined,
    agentProfileId: agentProfileId ? String(agentProfileId) : null,
  });

  if (ledger.action === "replay" && ledger.entry) {
    res.json({ result: ledger.entry.result ?? "Command completed.", command: ledger.entry.command ?? null });
    return;
  }
  if (ledger.action === "wait") {
    res.status(409).json({ error: "command_in_progress", code: "command_in_progress" });
    return;
  }

  const toolStart = Date.now();

  try {
    const result = await withSessionLock(sessionId, async () => {
      const session = await getSessionOrRehydrate(
        sessionId,
        squareToken,
        squareLocationId,
        { userId: req.user.id, organizationId, venueId: numericVenueId },
        agentProfileId ? String(agentProfileId) : null,
      );

      if (session.items.length === 0) {
        const initialItems = orderSnapshotToSessionItems(order, toolCatalog);
        if (initialItems.length > 0) {
          session.items.push(...initialItems);
          markDirty(sessionId);
        }
      }

      const assistantKind: "venue" | "general" = squareToken ? "venue" : "general";
      const includeGeneralTools =
        assistantKind === "venue" && (await hasGeneralConnectedSystemsCached(req.user.id, organizationId));
      const toolDefinitions = buildToolsFromSkills(getSkillsForSession(
        (req.subscription?.plan as string | undefined) ?? "trial",
        { kind: assistantKind, includeGeneralTools },
      ));
      const allowedToolSet = new Set(toolDefinitions.map((tool) => tool.name));
      if (profileAllowedTools && profileAllowedTools.length > 0) {
        const profileAllowedSet = new Set(profileAllowedTools);
        for (const name of [...allowedToolSet]) {
          if (name !== "wait_for_user" && !profileAllowedSet.has(name)) allowedToolSet.delete(name);
        }
      }
      if (!allowedToolSet.has(String(tool_name))) {
        throw Object.assign(new Error("tool_not_allowed"), { statusCode: 403 });
      }

      return executeToolCall(
        tool_name,
        args,
        {
          catalog: toolCatalog,
          order,
          squareToken,
          squareLocationId,
          session,
          squareClient,
          requestId: sessionId,
          callId,
          userId: req.user.id,
          userRole: req.organization?.role,
          organizationId,
          venueId: effectiveVenueId ?? undefined,
          assistantKind,
          noiseMode,
          orderHandlingMode:
            orderHandlingModeOverride === "auto_complete" || orderHandlingModeOverride === "hold_for_review"
              ? orderHandlingModeOverride
              : profileOrderHandlingMode,
          confirmed: confirmed === true,
          confirmationToken: typeof confirmationToken === "string" ? confirmationToken : undefined,
        },
      );
    });

    const managed = getSession(sessionId);
    if (managed && managed.session.items.length === 0 && !managed.session.squareOrderId) {
      removeSession(sessionId);
    } else {
      await persistSessionNow(sessionId);
    }

    const durationMs = Date.now() - toolStart;
    await completeCommandExecution({
      sessionId,
      callId,
      status: "succeeded",
      result: result.result,
      command: result.command,
      durationMs,
    });

    res.json({ result: result.result, command: result.command ?? null });
  } catch (e: any) {
    const durationMs = Date.now() - toolStart;
    await completeCommandExecution({
      sessionId,
      callId,
      status: "failed",
      result: `Tool error: ${e.message}`,
      durationMs,
      errorMessage: e.message,
    }).catch(() => {});

    console.error(`[Realtime] Tool error (${tool_name}):`, e.message);
    if (e.statusCode === 403) {
      res.status(403).json({ error: "tool_not_allowed", code: "tool_not_allowed" });
      return;
    }
    sendSanitizedError(res, 500, "tool_execution_failed", e);
  }
});

// ── Voice-minute metering (PostgreSQL-backed) ─────────────────────────────────

router.post("/session/:id/heartbeat", requireAuth as any, async (req: any, res: any) => {
  const sessionId = req.params.id;
  const { elapsedMs, provider, agentProfileId } = req.body ?? {};
  const organizationId = await currentOrganizationId(req);

  const ok = await recordVoiceHeartbeat({
    sessionId,
    userId: req.user.id,
    organizationId,
    elapsedMs: typeof elapsedMs === "number" ? elapsedMs : 0,
    venueId: Number(req.body?.venueId ?? 0),
    provider: typeof provider === "string" ? provider : undefined,
    agentProfileId: typeof agentProfileId === "string" ? agentProfileId : null,
  });

  if (!ok) {
    res.status(403).json({ error: "session_forbidden", code: "session_forbidden" });
    return;
  }

  res.sendStatus(200);
});

router.post("/session/:id/end", requireAuth as any, async (req: any, res: any) => {
  const sessionId = req.params.id;
  const { durationMs, provider, agentProfileId } = req.body ?? {};
  const organizationId = await currentOrganizationId(req);

  await finalizeVoiceSessionUsage({
    sessionId,
    userId: req.user.id,
    organizationId,
    durationMs: typeof durationMs === "number" ? durationMs : 0,
    provider: typeof provider === "string" ? provider : undefined,
    venueId: Number(req.body?.venueId ?? 0),
    agentProfileId: typeof agentProfileId === "string" ? agentProfileId : null,
  });

  res.sendStatus(200);
});

export default router;
