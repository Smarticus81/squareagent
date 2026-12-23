import { createDemoUpgrade } from "./gemini-demo";
import { GEMINI_LIVE_MODEL } from "../lib/voice-models";
import { resolveVoicePipelineProvider } from "@workspace/voicelab-core/voice-pipeline";
/**
 * WebSocket Relay for Native (iOS/Android) Voice Agent
 *
 * Accepts WebSocket upgrades on /api/realtime path.
 * Authenticates via WebSocket subprotocol `jwt.<JWT>`.
 * Tokens in query strings are rejected so credentials never land in URL logs.
 * Opens a relay WebSocket to OpenAI Realtime API.
 * Handles tool calls server-side using the shared tool registry.
 */

import { IncomingMessage } from "http";
import { Server } from "http";
import WebSocket, { WebSocketServer } from "ws";
import jwt from "jsonwebtoken";
import {
  db,
  venuesTable,
  sessionsTable,
  usersTable,
  subscriptionsTable,
  organizationMembershipsTable,
  agentProfilesTable,
  serviceConnectionsTable,
  emailCredentialsTable,
  knowledgeDocumentsTable,
  externalDbConnectionsTable,
  usageEventsTable,
} from "@workspace/db";
import { eq, and, isNull, or, gte, sql } from "drizzle-orm";
import { buildUsageLimitSnapshot } from "@workspace/voicelab-core/pricing";
import {
  cancelLiveOrder,
  type CatalogItem,
  type OrderItem,
  type LiveSession,
} from "../lib/square-helpers";
import { executeToolCall, toolCount, type ToolDefinition } from "../tools";
import { buildInstructionsFromSkills, buildToolsFromSkills, getSkillsForSession } from "../skills";
import {
  buildGeminiLiveSetupMessage,
  buildGeminiLiveUrl,
  geminiSystemInstruction,
  geminiUnavailableReason,
} from "../voice-pipelines/google/gemini-live";
import { getCachedCredentials } from "../lib/credential-cache";
import { getCachedCatalog } from "../lib/catalog-cache";
import { getSquareClient } from "../lib/square-client";
import { readServerApiKey, requiredApiKeyEnv } from "../lib/api-keys";
import { createComponentLogger } from "../lib/logger";
import type { NoiseMode } from "@workspace/voicelab-core/noise";
import { planAllowsPipeline } from "@workspace/voicelab-core/pricing";
import type { VoicePipelineProvider } from "@workspace/voicelab-core/voice-pipeline";
import { isAdminEmail, JWT_SECRET } from "./auth";
import { OPENAI_LIVE_WS_URL, buildLiveDelegation, buildLiveSessionPayload } from "../lib/openai-live";
import { resolveDefaultVenueId } from "../lib/default-venue";
import { LiveProtocol } from "@workspace/voicelab-client/live-protocol";
import { finalizeVoiceSessionUsage, registerVoiceSession } from "../lib/voice-session-metering";
import { getSessionOrRehydrate, persistSessionNow } from "../lib/session-store";

const SENSITIVE_LOG_KEY_RE = /(token|secret|password|pass|credential|authorization|email|recipient|subject|body|message|text|query|sql|connection|string|address|phone|name)/i;
const relayLog = createComponentLogger("ws-relay");

const activeRelaySockets = new Set<WebSocket>();
let relayDraining = false;

export function isRelayDraining(): boolean {
  return relayDraining;
}

export async function closeAllRelays(): Promise<void> {
  relayDraining = true;
  for (const ws of activeRelaySockets) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "x.server_draining", reason: "shutdown" }));
        ws.close(1001, "server shutting down");
      }
    } catch {
      // ignore
    }
  }
  activeRelaySockets.clear();
}

async function finalizeRelayUsage(ctx: RelayCtx, sessionId: string, durationMs: number): Promise<void> {
  if (durationMs < 1000) return;
  try {
    await finalizeVoiceSessionUsage({
      sessionId,
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      durationMs,
      provider: ctx.voicePipelineProvider ?? undefined,
      venueId: ctx.venueId ?? undefined,
      agentProfileId: ctx.agentProfileId,
    });
  } catch (err: any) {
    relayLog.error({ err: err.message, sessionId }, "failed to finalize relay session usage");
  }
}

// xAI Grok Voice (Realtime) upstream. xAI's realtime protocol mirrors the
// OpenAI Realtime event model, so the relay reuses the same tool-call and
// context handling and only normalizes xAI's GA event names for the client.
const XAI_REALTIME_MODEL = process.env.XAI_REALTIME_MODEL ?? "grok-voice-latest";
const XAI_REALTIME_REASONING_EFFORT = process.env.XAI_REALTIME_REASONING_EFFORT ?? "none";

type RelayKind = "openai" | "gemini" | "xai";
export function relayKindForPath(path: string): RelayKind | null {
  if (path === "/api/realtime") return "openai";
  if (path === "/api/realtime/gemini") return "gemini";
  if (path === "/api/realtime/xai") return "xai";
  return null;
}

type RelayScope =
  | {
      ok: true;
      venueId: number | null;
      agentProfileId: string | null;
      connectedServiceId: string | null;
      usesSquareService: boolean;
      geminiModelId: string | null;
      allowedToolNames: string[] | null;
      noiseMode: NoiseMode;
      voicePipelineProvider: VoicePipelineProvider | null;
      profileDisplayName: string;
      profilePersonality: string;
    }
  | { ok: false; status: 400 | 403 | 404 };

export interface RelayCtx {
  userId: number;
  organizationId: string | null;
  userRole: string | null;
  venueId: number | null;
  agentProfileId: string | null;
  plan: string;
  allowedToolNames: string[] | null;
  includeGeneralTools: boolean;
  squareToken: string;
  squareLocationId: string;
  kind: RelayKind;
  voicePipelineProvider: VoicePipelineProvider | null;
  profileDisplayName: string;
  profilePersonality: string;
  geminiModelId: string | null;
  noiseMode: NoiseMode;
  query: Record<string, string>;
}

function summarizeToolArgs(args: Record<string, unknown>): Record<string, string> {
  const summary: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (SENSITIVE_LOG_KEY_RE.test(key)) {
      summary[key] = "[redacted]";
      continue;
    }
    if (Array.isArray(value)) {
      summary[key] = `array(${value.length})`;
      continue;
    }
    if (value && typeof value === "object") {
      summary[key] = "object";
      continue;
    }
    summary[key] = typeof value;
  }
  return summary;
}

function logToolCall(scope: RelayKind, ctx: RelayCtx, toolName: string, args: Record<string, unknown>): void {
  relayLog.info(
    {
      scope,
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      venueId: ctx.venueId,
      agentProfileId: ctx.agentProfileId,
      toolName,
      args: summarizeToolArgs(args),
    },
    "relay tool call",
  );
}

function resamplePcm16Base64(base64Pcm: string, fromRate: number, toRate: number): string {
  if (fromRate === toRate) return base64Pcm;
  const input = Buffer.from(base64Pcm, "base64");
  const sampleCount = Math.floor(input.length / 2);
  if (sampleCount === 0) return base64Pcm;

  const outputCount = Math.max(1, Math.floor(sampleCount * toRate / fromRate));
  const output = Buffer.alloc(outputCount * 2);
  for (let outIndex = 0; outIndex < outputCount; outIndex++) {
    const sourceIndex = outIndex * (fromRate / toRate);
    const leftIndex = Math.min(sampleCount - 1, Math.floor(sourceIndex));
    const rightIndex = Math.min(sampleCount - 1, leftIndex + 1);
    const weight = sourceIndex - leftIndex;
    const left = input.readInt16LE(leftIndex * 2);
    const right = input.readInt16LE(rightIndex * 2);
    const sample = Math.round(left + (right - left) * weight);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), outIndex * 2);
  }
  return output.toString("base64");
}

function geminiClientMessageFromRealtimeEvent(event: Record<string, unknown>): string | null {
  if (event.type === "input_audio_buffer.append" && typeof event.audio === "string") {
    const inputRate = Number(event.sample_rate ?? event.sampleRate ?? 24000);
    return JSON.stringify({
      realtimeInput: {
        audio: {
          data: resamplePcm16Base64(event.audio, Number.isFinite(inputRate) ? inputRate : 24000, 16000),
          mimeType: "audio/pcm;rate=16000",
        },
      },
    });
  }

  if (event.type === "response.cancel") {
    return null;
  }

  if (event.realtimeInput || event.clientContent || event.toolResponse) {
    return JSON.stringify(event);
  }

  return null;
}

function getOpenAiFunctionOutputCallId(event: Record<string, unknown>): string | null {
  if (event.type !== "conversation.item.create") return null;
  const item = event.item as Record<string, unknown> | undefined;
  if (item?.type !== "function_call_output") return null;
  return typeof item.call_id === "string" && item.call_id ? item.call_id : null;
}

function isOpenAiFunctionOutputEvent(event: Record<string, unknown>): boolean {
  if (event.type !== "conversation.item.create") return false;
  const item = event.item as Record<string, unknown> | undefined;
  return item?.type === "function_call_output";
}

function getGeminiToolResponseIds(event: Record<string, unknown>): string[] | null {
  const toolResponse = event.toolResponse as Record<string, unknown> | undefined;
  if (!toolResponse) return null;
  const functionResponses = toolResponse.functionResponses;
  if (!Array.isArray(functionResponses) || functionResponses.length === 0) return [];

  const ids: string[] = [];
  for (const response of functionResponses) {
    if (!response || typeof response !== "object") return [];
    const id = (response as Record<string, unknown>).id;
    if (typeof id !== "string" || !id) return [];
    ids.push(id);
  }
  return ids;
}

function canForwardConfirmedToolOutput(
  callIds: string[],
  pendingConfirmationCallIds: Set<string>,
): boolean {
  if (callIds.length === 0) return false;
  return callIds.every((callId) => pendingConfirmationCallIds.has(callId));
}

function geminiServerMessagesForRealtimeClient(
  event: Record<string, unknown>,
  sessionId: string,
): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];

  if (event.setupComplete !== undefined) {
    messages.push({ type: "session.created", session: { id: sessionId } });
  }

  const serverContent = event.serverContent as Record<string, unknown> | undefined;
  if (serverContent) {
    // An interrupted envelope can also carry the tail of the old turn.
    // Flush the device before processing transcripts and never play that tail.
    if (serverContent.interrupted) {
      messages.push({ type: "input_audio_buffer.speech_started" });
    }
    const inputTranscription = serverContent.inputTranscription as Record<string, unknown> | undefined;
    if (typeof inputTranscription?.text === "string" && inputTranscription.text.trim()) {
      messages.push({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: inputTranscription.text,
      });
    }

    if (serverContent.interrupted) return messages;
    const outputTranscription = serverContent.outputTranscription as Record<string, unknown> | undefined;
    if (typeof outputTranscription?.text === "string" && outputTranscription.text.trim()) {
      messages.push({ type: "response.audio_transcript.done", transcript: outputTranscription.text });
    }

    const modelTurn = serverContent.modelTurn as Record<string, unknown> | undefined;
    const parts = Array.isArray(modelTurn?.parts) ? modelTurn.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const inlineData = (part as Record<string, unknown>).inlineData as Record<string, unknown> | undefined;
      if (typeof inlineData?.data === "string") {
        messages.push({ type: "response.audio.delta", delta: inlineData.data });
      }
    }

    if (serverContent.generationComplete || serverContent.turnComplete) {
      messages.push({ type: "response.done" });
    }
  }

  if (event.goAway) {
    messages.push({ type: "error", error: { message: "Gemini Live session is closing" } });
  }

  return messages;
}

function parseBooleanQuery(value: string | undefined): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseLanguageCodes(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const codes = value
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
  return codes.length > 0 ? codes : undefined;
}

function parseThinkingLevel(value: string | undefined): "minimal" | "low" | "medium" | "high" | undefined {
  if (value === "minimal" || value === "low" || value === "medium" || value === "high") return value;
  return undefined;
}

// -- Auth helper ---

function tokenFromWebSocketRequest(req: IncomingMessage): string | null {
  const protocolHeader = req.headers["sec-websocket-protocol"];
  const protocols = typeof protocolHeader === "string"
    ? protocolHeader.split(",").map((value) => value.trim()).filter(Boolean)
    : [];
  const jwtProtocol = protocols.find((value) => value.startsWith("jwt."));
  if (jwtProtocol) return jwtProtocol.slice("jwt.".length);
  return null;
}

async function authenticateToken(
  token: string,
): Promise<{ userId: number; organizationId: string | null; userRole: string | null; subscription: any; isAdmin: boolean } | null> {
  try {
    const payload = jwt.verify(token, JWT_SECRET) as unknown as { sub: number; sid: string };
    if (!payload?.sub || !payload?.sid) return null;

    const [session] = await db
      .select()
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, payload.sid), eq(sessionsTable.userId, payload.sub)));
    if (!session || session.expiresAt < new Date()) return null;

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, payload.sub));
    if (!user) return null;

    const [[subscription], [membership]] = await Promise.all([
      db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, user.id)),
      db
        .select({
          organizationId: organizationMembershipsTable.organizationId,
          role: organizationMembershipsTable.role,
        })
        .from(organizationMembershipsTable)
        .where(eq(organizationMembershipsTable.userId, user.id))
        .limit(1),
    ]);
    return {
      userId: user.id,
      organizationId: membership?.organizationId ?? null,
      userRole: membership?.role ?? null,
      subscription: subscription ?? null,
      isAdmin: isAdminEmail(user.email),
    };
  } catch {
    return null;
  }
}

function checkPlan(subscription: any, isAdmin: boolean): string | null {
  if (isAdmin) return null;
  if (!subscription) return "No active subscription";

  if (subscription.status === "trialing") {
    if (subscription.trialEndsAt && new Date(subscription.trialEndsAt) < new Date()) {
      return "Trial expired. Please subscribe to continue.";
    }
    return null;
  }

  if (subscription.status !== "active") return "Subscription inactive";

  return null;
}

function effectiveRelayPlan(subscription: any, isAdmin: boolean): string {
  if (isAdmin) return "admin";
  return typeof subscription?.plan === "string" && subscription.plan ? subscription.plan : "trial";
}

function tenantWhere(table: { organizationId: any; userId: any }, userId: number, organizationId: string) {
  return or(
    eq(table.organizationId, organizationId),
    and(eq(table.userId, userId), isNull(table.organizationId)),
  );
}

async function hasGeneralConnectedSystems(userId: number, organizationId: string | null): Promise<boolean> {
  if (!organizationId) return false;
  try {
    const [[email], [document], [database]] = await Promise.all([
      db
        .select({ id: emailCredentialsTable.id })
        .from(emailCredentialsTable)
        .where(tenantWhere(emailCredentialsTable, userId, organizationId))
        .limit(1),
      db
        .select({ id: knowledgeDocumentsTable.id })
        .from(knowledgeDocumentsTable)
        .where(tenantWhere(knowledgeDocumentsTable, userId, organizationId))
        .limit(1),
      db
        .select({ id: externalDbConnectionsTable.id })
        .from(externalDbConnectionsTable)
        .where(tenantWhere(externalDbConnectionsTable, userId, organizationId))
        .limit(1),
    ]);
    return Boolean(email || document || database);
  } catch {
    return false;
  }
}

async function validateRelayScope(
  userId: number,
  organizationId: string | null,
  venueIdStr: string | null,
  agentProfileId: string | null,
  kind: RelayKind,
): Promise<RelayScope> {
  let venueId = venueIdStr ? Number(venueIdStr) : null;
  let profileVenueId: number | null = null;
  let connectedServiceId: string | null = null;
  let usesSquareService = true;
  let geminiModelId: string | null = null;
  let allowedToolNames: string[] | null = null;
  let noiseMode: NoiseMode = "standard";
  let voicePipelineProvider: VoicePipelineProvider | null = null;
  let profileDisplayName = "";
  let profilePersonality = "";

  if (venueIdStr && (!Number.isInteger(venueId) || venueId === null || venueId <= 0)) {
    return { ok: false, status: 400 };
  }

  if (agentProfileId) {
    if (!organizationId) return { ok: false, status: 403 };
    const [profile] = await db
      .select({
        id: agentProfilesTable.id,
        venueId: agentProfilesTable.venueId,
        noiseMode: agentProfilesTable.noiseMode,
        voicePipelineProvider: agentProfilesTable.voicePipelineProvider,
        allowedTools: agentProfilesTable.allowedTools,
        connectedServiceId: agentProfilesTable.connectedServiceId,
        displayName: agentProfilesTable.displayName,
        personality: agentProfilesTable.personality,
      })
      .from(agentProfilesTable)
      .where(and(eq(agentProfilesTable.id, agentProfileId), eq(agentProfilesTable.organizationId, organizationId)))
      .limit(1);
    if (!profile) return { ok: false, status: 404 };
    profileVenueId = profile.venueId ?? null;
    connectedServiceId = profile.connectedServiceId ?? null;
    voicePipelineProvider = resolveVoicePipelineProvider(profile.voicePipelineProvider);
    profileDisplayName = profile.displayName ?? "";
    profilePersonality = profile.personality ?? "";
    if (profile.noiseMode === "standard" || profile.noiseMode === "loud" || profile.noiseMode === "push_to_talk") {
      noiseMode = profile.noiseMode;
    }
    allowedToolNames =
      Array.isArray(profile.allowedTools) && profile.allowedTools.every((name: unknown): name is string => typeof name === "string")
        ? profile.allowedTools
        : null;
    if (kind === "gemini") {
      switch (profile.voicePipelineProvider) {
        case "google_gemini_3_1_flash_live":
          geminiModelId = GEMINI_LIVE_MODEL;
          break;
        case "google_gemini_2_5_flash_native_audio":
          geminiModelId = GEMINI_LIVE_MODEL;
          break;
        default:
          return { ok: false, status: 400 };
      }
    } else if (kind === "xai") {
      if (profile.voicePipelineProvider !== "xai_grok_realtime_ws") {
        return { ok: false, status: 400 };
      }
    } else if (
      voicePipelineProvider !== "openai_realtime_server_ws" &&
      voicePipelineProvider !== "openai_realtime_webrtc"
    ) {
      return { ok: false, status: 400 };
    }
    if (connectedServiceId) {
      const [connection] = await db
        .select({ provider: serviceConnectionsTable.provider })
        .from(serviceConnectionsTable)
        .where(
          and(
            eq(serviceConnectionsTable.id, connectedServiceId),
            eq(serviceConnectionsTable.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!connection) return { ok: false, status: 403 };
      if (connection.provider !== "square") usesSquareService = false;
    }
  } else if (kind === "gemini" || kind === "xai") {
    return { ok: false, status: 400 };
  }

  if (venueId !== null) {
    const [venue] = await db
      .select({ id: venuesTable.id })
      .from(venuesTable)
      .where(
        and(
          eq(venuesTable.id, venueId),
          organizationId
            ? or(
                eq(venuesTable.organizationId, organizationId),
                and(eq(venuesTable.userId, userId), isNull(venuesTable.organizationId)),
              )
            : eq(venuesTable.userId, userId),
        ),
      )
      .limit(1);
    if (!venue) return { ok: false, status: 404 };
    if (profileVenueId !== null && profileVenueId !== venueId) return { ok: false, status: 400 };
  } else if (profileVenueId !== null) {
    venueId = profileVenueId;
  } else if (usesSquareService) {
    // No venue on the request or the assistant: use the organization's
    // Square-connected venue rather than silently dropping every command.
    venueId = await resolveDefaultVenueId(userId, organizationId);
  }

  return {
    ok: true,
    venueId,
    agentProfileId,
    connectedServiceId,
    usesSquareService,
    geminiModelId,
    allowedToolNames,
    noiseMode,
    voicePipelineProvider,
    profileDisplayName,
    profilePersonality,
  };
}

function buildRelayTools(
  plan: string,
  assistantKind: "venue" | "general",
  allowedToolNames: string[] | null,
  includeGeneralTools: boolean,
): ToolDefinition[] {
  const tools = buildToolsFromSkills(getSkillsForSession(plan, { kind: assistantKind, includeGeneralTools }));
  if (!allowedToolNames || allowedToolNames.length === 0) return tools;
  const allowed = new Set(allowedToolNames);
  return tools.filter((tool) => tool.name === "wait_for_user" || allowed.has(tool.name));
}

function isRelayToolAllowed(toolName: string, tools: ToolDefinition[]): boolean {
  return tools.some((tool) => tool.name === toolName);
}

function parsePendingConfirmation(result: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(result) as Record<string, unknown>;
    const confirmation = parsed.confirmation;
    if (parsed.status === "REQUIRES_CONFIRMATION" && confirmation && typeof confirmation === "object") {
      return confirmation as Record<string, unknown>;
    }
  } catch {
    // Result is not a JSON confirmation envelope.
  }
  return null;
}

// -- System prompt ---

function buildInstructions(
  ctx: RelayCtx,
  catalog: CatalogItem[],
  order: OrderItem[],
  assistantKind: "venue" | "general",
): string {
  const skills = getSkillsForSession(ctx.plan, {
    kind: assistantKind,
    includeGeneralTools: ctx.includeGeneralTools,
  });
  let instructions = buildInstructionsFromSkills(skills, catalog, order, assistantKind);
  if (ctx.profileDisplayName || ctx.profilePersonality) {
    const identity = ctx.profileDisplayName ? `You are ${ctx.profileDisplayName}. ` : "";
    const personality = ctx.profilePersonality ? `${ctx.profilePersonality}\n\n` : "";
    instructions = `${identity}${personality}${instructions}`;
  }
  return instructions;
}

// -- Server-owned catalog ---

// How long a relay waits for the venue catalog before sending its first
// session config. A warm cache resolves instantly; a cold one usually within
// a second. Past this the session starts and the catalog lands via a follow-up
// context update rather than delaying first audio.
const RELAY_CATALOG_WAIT_MS = 4_000;

async function loadRelayCatalog(token: string, locationId: string): Promise<CatalogItem[]> {
  if (!token || !locationId) return [];
  try {
    return (await getCachedCatalog(getSquareClient(token, locationId))).items;
  } catch {
    return [];
  }
}

function awaitCatalog(ready: Promise<unknown>): Promise<unknown> {
  return Promise.race([ready, new Promise((resolve) => setTimeout(resolve, RELAY_CATALOG_WAIT_MS))]);
}

// -- Attach WebSocket server to HTTP server ---

export function attachWebSocketRelay(server: Server): void {
  const wss = new WebSocketServer({ noServer: true });
  const upgradeDemo = createDemoUpgrade(activeRelaySockets);

  server.on("upgrade", async (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname === "/api/realtime/demo/gemini" && !relayDraining) {
      upgradeDemo(req, socket, head);
      return;
    }
    const kind = relayKindForPath(url.pathname);
    if (!kind) { socket.destroy(); return; }

    if (url.searchParams.has("token")) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = tokenFromWebSocketRequest(req);
    const venueIdStr = url.searchParams.get("venueId");
    const agentProfileId = url.searchParams.get("agentProfileId");

    if (!token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    // Authenticate
    const auth = await authenticateToken(token);
    if (!auth) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    // Check subscription plan (admins bypass)
    const planError = checkPlan(auth.subscription, auth.isAdmin);
    if (planError) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const effectivePlan = effectiveRelayPlan(auth.subscription, auth.isAdmin);

    // Check usage limits and overage cap (admins bypass)
    if (!auth.isAdmin) {
      try {
        const periodStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const [usage] = await db
          .select({ total: sql<number>`coalesce(sum(${usageEventsTable.quantity}), 0)` })
          .from(usageEventsTable)
          .where(and(
            auth.organizationId
              ? or(
                  eq(usageEventsTable.organizationId, auth.organizationId),
                  and(eq(usageEventsTable.userId, auth.userId), isNull(usageEventsTable.organizationId)),
                )
              : eq(usageEventsTable.userId, auth.userId),
            eq(usageEventsTable.kind, "voice_minutes"),
            gte(usageEventsTable.occurredAt, periodStart),
          ));
        
        const used = Number(usage?.total ?? 0);
        const limits = buildUsageLimitSnapshot(effectivePlan, used);
        if (limits.risk === "blocked") {
          socket.write("HTTP/1.1 402 Payment Required\r\n\r\n");
          socket.destroy();
          return;
        }
      } catch {
        // non-critical — allow connection if usage check fails
      }
    }

    const scope = await validateRelayScope(auth.userId, auth.organizationId, venueIdStr, agentProfileId, kind);
    if (!scope.ok) {
      socket.write(`HTTP/1.1 ${scope.status} ${scope.status === 400 ? "Bad Request" : scope.status === 403 ? "Forbidden" : "Not Found"}\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (
      scope.voicePipelineProvider &&
      !auth.isAdmin &&
      !planAllowsPipeline(effectivePlan, scope.voicePipelineProvider)
    ) {
      socket.write("HTTP/1.1 402 Payment Required\r\n\r\n");
      socket.destroy();
      return;
    }

    // Lookup venue credentials. Explicit assistant service bindings are
    // authoritative; non-Square assistants stay general and do not fall back
    // to legacy venue Square tokens.
    let squareToken = "";
    let squareLocationId = "";
    if (scope.venueId !== null && scope.usesSquareService) {
      const creds = await getCachedCredentials(
        auth.userId,
        scope.venueId,
        auth.organizationId,
        scope.connectedServiceId,
      );
      if (creds) {
        squareToken = creds.squareToken;
        squareLocationId = creds.squareLocationId;
      }
    }

    const queryParams: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      if (key === "token") return;
      queryParams[key] = value;
    });
    const includeGeneralTools =
      scope.venueId !== null && (await hasGeneralConnectedSystems(auth.userId, auth.organizationId));

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const ctx: RelayCtx = {
        userId: auth.userId,
        organizationId: auth.organizationId,
        userRole: auth.userRole,
        venueId: scope.venueId,
        agentProfileId: scope.agentProfileId,
        plan: effectivePlan,
        allowedToolNames: scope.allowedToolNames,
        includeGeneralTools,
        squareToken,
        squareLocationId,
        kind,
        voicePipelineProvider: scope.voicePipelineProvider,
        profileDisplayName: scope.profileDisplayName,
        profilePersonality: scope.profilePersonality,
        geminiModelId: scope.geminiModelId,
        noiseMode: scope.noiseMode,
        query: queryParams,
      };
      wss.emit("connection", clientWs, req, ctx);
      activeRelaySockets.add(clientWs);
      clientWs.on("close", () => { activeRelaySockets.delete(clientWs); });
    });
  });

  wss.on("connection", (clientWs: WebSocket, _req: IncomingMessage, ctx: RelayCtx) => {
    if (ctx.kind === "gemini") {
      handleGeminiRelay(clientWs, ctx);
      return;
    }
    if (ctx.kind === "xai") {
      handleXaiRelay(clientWs, ctx);
      return;
    }
    const apiKey = readServerApiKey("openai")?.value ?? "";
    if (!apiKey) {
      clientWs.send(JSON.stringify({ type: "error", error: { message: `${requiredApiKeyEnv("openai")} not configured` } }));
      clientWs.close();
      return;
    }

    // Session state
    const connectionStartMs = Date.now();
    const relaySessionId = ctx.query.sessionId || `relay-openai-${ctx.userId}-${connectionStartMs}`;
    let catalog: CatalogItem[] = [];
    let order: OrderItem[] = [];
    let session: LiveSession = { items: [] };
    void registerVoiceSession({
      id: relaySessionId,
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      venueId: ctx.venueId,
      agentProfileId: ctx.agentProfileId,
      pipelineProvider: ctx.voicePipelineProvider ?? "openai_realtime_server_ws",
    }).catch(() => {});
    void getSessionOrRehydrate(
      relaySessionId,
      ctx.squareToken,
      ctx.squareLocationId,
      { userId: ctx.userId, organizationId: ctx.organizationId, venueId: ctx.venueId ?? 0 },
      ctx.agentProfileId,
      ctx.voicePipelineProvider ?? "openai_realtime_server_ws",
    ).then((s) => { session = s; }).catch(() => {});
    let sessionSquareToken = ctx.squareToken;
    let sessionLocationId = ctx.squareLocationId;
    const assistantKind: "venue" | "general" = sessionSquareToken ? "venue" : "general";
    const relayTools = buildRelayTools(ctx.plan, assistantKind, ctx.allowedToolNames, ctx.includeGeneralTools);
    const catalogReady = loadRelayCatalog(sessionSquareToken, sessionLocationId).then((items) => {
      if (items.length > 0) catalog = items;
      return items;
    });

    relayLog.info(
      {
        scope: "openai",
        userId: ctx.userId,
        organizationId: ctx.organizationId,
        venueId: ctx.venueId,
        agentProfileId: ctx.agentProfileId,
        provider: ctx.voicePipelineProvider ?? "openai_realtime_server_ws",
        activeTools: relayTools.length,
        totalTools: toolCount(),
      },
      "relay connected",
    );

    // Connect to GPT-Live; wait for session.started before forwarding audio.
    const openaiUrl = OPENAI_LIVE_WS_URL;
    const openaiWs = new WebSocket(openaiUrl, {
      headers: {
        "Authorization": `Bearer ${apiKey}`,
      },
    });

    const protocol = new LiveProtocol(event => {
      if (openaiWs.readyState === WebSocket.OPEN) openaiWs.send(JSON.stringify(event));
    });
    const sendLive = (raw: string) => protocol.send(JSON.parse(raw));
    let openaiReady = false;
    let finalUsageSeconds: number | null = null;
    const startupTimeout = setTimeout(() => {
      if (openaiReady) return;
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: "error", error: { message: "Voice session startup timed out" } }));
        clientWs.close();
      }
      openaiWs.terminate();
    }, 20000);
    let pendingFromClient: string[] = [];
    const pendingConfirmationCallIds = new Set<string>();

    openaiWs.on("open", async () => {
      relayLog.info({ scope: "openai", userId: ctx.userId }, "upstream connected");
      await awaitCatalog(catalogReady);
      if (openaiWs.readyState !== WebSocket.OPEN) return;
      const config = buildLiveSessionPayload({
        instructions: buildInstructions(ctx, catalog, order, assistantKind),
        tools: relayTools, voice: ctx.query.voice, speed: ctx.query.speed,
        displayName: ctx.profileDisplayName, personality: ctx.profilePersonality,
        transport: "websocket",
      });
      openaiWs.send(JSON.stringify({ type: "session.start", session: config }));
    });

    // Handle messages FROM OpenAI -> relay to client (intercept tool calls)
    const handleLiveEvent = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      // Intercept tool call completion -> execute server-side
      if (event.type === "response.function_call_arguments.done") {
        const toolName = String(event.name ?? "");
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(String(event.arguments ?? "{}")); } catch {}
        const callId = String(event.call_id ?? "");

        logToolCall("openai", ctx, toolName, args);

        try {
          if (!isRelayToolAllowed(toolName, relayTools)) {
            throw new Error(`Command not allowed in this assistant: ${toolName}`);
          }
          const { result, command } = await executeToolCall(
            toolName, args,
            {
              catalog,
              order,
              squareToken: sessionSquareToken,
              squareLocationId: sessionLocationId,
              session,
              requestId: callId || undefined,
              userId: ctx.userId,
              userRole: ctx.userRole,
              organizationId: ctx.organizationId,
              venueId: ctx.venueId ?? undefined,
              assistantKind,
              noiseMode: ctx.noiseMode,
            },
          );
          const pendingConfirmation = parsePendingConfirmation(result);
          if (pendingConfirmation && clientWs.readyState === WebSocket.OPEN) {
            if (callId) pendingConfirmationCallIds.add(callId);
            clientWs.send(JSON.stringify({
              type: "x.pending_confirmation",
              confirmation: pendingConfirmation,
              call_id: callId,
            }));
            protocol.send({ type: "session.commentary.append", delegation_id: null, content: "Please confirm or cancel this action using the on-screen confirmation." });
            return;
          }

          // Send tool output back to OpenAI
          sendLive(JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: result,
            },
          }));
          sendLive(JSON.stringify({ type: "response.create" }));

          // Send order command to client
          if (command) {
            clientWs.send(JSON.stringify({ type: "x.order_command", command }));
          }
        } catch (e: any) {
          relayLog.error({ scope: "openai", userId: ctx.userId, toolName, err: e.message }, "relay tool error");
          sendLive(JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: `Error: ${e.message}`,
            },
          }));
          sendLive(JSON.stringify({ type: "response.create" }));
        }

        // The relay has already executed this command and returned the result
        // upstream. Do not forward the raw function-call event to the PWA, or
        // the client will execute the same command a second time.
        return;
      }

      // Forward all other events to client
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(raw);
      }
    };
    openaiWs.on("message", data => {
      let envelope: Record<string, any>;
      try { envelope = JSON.parse(data.toString()); } catch { return; }
      if (envelope.type === "session.started") {
        clearTimeout(startupTimeout);
        openaiReady = true;
        for (const message of pendingFromClient) sendLive(message);
        pendingFromClient = [];
      }
      for (const event of protocol.receive(envelope)) void handleLiveEvent(event);
      if (envelope.type === "session.closed") {
        const seconds = envelope.usage?.seconds;
        if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) finalUsageSeconds = seconds;
        relayLog.info({ sessionId: relaySessionId, seconds: finalUsageSeconds, reason: envelope.reason }, "Live session finalized");
        openaiWs.close();
      }
    });

    openaiWs.on("error", (err) => {
      relayLog.error({ scope: "openai", userId: ctx.userId, err: err.message }, "upstream websocket error");
      clientWs.send(JSON.stringify({ type: "error", error: { message: "Voice service connection failed" } }));
      clientWs.close();
    });

    openaiWs.on("close", () => {
      clearTimeout(startupTimeout);
      void finalizeRelayUsage(ctx, relaySessionId, finalUsageSeconds === null ? Date.now() - connectionStartMs : finalUsageSeconds * 1000);
      relayLog.info({ scope: "openai", userId: ctx.userId }, "upstream websocket closed");
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    // Handle messages FROM client -> relay to OpenAI (intercept context updates)
    clientWs.on("message", (data) => {
      const raw = data.toString();
      let event: Record<string, unknown>;
      try { event = JSON.parse(raw); } catch {
        return;
      }

      // Intercept custom context update -- update local state, send session.update to OpenAI
      if (event.type === "x.context_update") {
        if (Array.isArray(event.catalog) && catalog.length === 0) catalog = event.catalog as CatalogItem[];
        if (Array.isArray(event.order)) order = event.order as OrderItem[];

        // GPT-Live requires the complete delegation object (including `type`)
        // on every update; a bare `{ responses: { instructions } }` is rejected.
        if (openaiReady) protocol.send({
          type: "session.update",
          session: { delegation: buildLiveDelegation(buildInstructions(ctx, catalog, order, assistantKind), relayTools) },
        });
        return;
      }

      if (isOpenAiFunctionOutputEvent(event)) {
        const functionOutputCallId = getOpenAiFunctionOutputCallId(event);
        if (
          !functionOutputCallId ||
          !canForwardConfirmedToolOutput([functionOutputCallId], pendingConfirmationCallIds)
        ) {
          relayLog.warn(
            { scope: "openai", userId: ctx.userId, callId: functionOutputCallId ?? null },
            "blocked untrusted client tool output",
          );
          return;
        }
        pendingConfirmationCallIds.delete(functionOutputCallId);
      }

      // Client audio frames carry a non-standard `sample_rate` hint because a
      // browser AudioContext may not honor the requested 24kHz rate. The GA
      // API rejects unknown parameters ("Unknown parameter: 'sample_rate'"),
      // so resample to the session's 24kHz PCM here and forward a clean event.
      if (event.type === "input_audio_buffer.append" && typeof event.audio === "string") {
        const rawRate = Number(event.sample_rate ?? event.sampleRate ?? 24000);
        const inputRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 24000;
        const payload = JSON.stringify({
          type: "input_audio_buffer.append",
          audio: resamplePcm16Base64(event.audio, inputRate, 24000),
        });
        if (openaiReady) {
          sendLive(payload);
        } else {
          pendingFromClient.push(payload);
        }
        return;
      }

      // Forward standard Realtime API messages to OpenAI
      if (openaiReady) {
        sendLive(raw);
      } else {
        pendingFromClient.push(raw);
      }
    });

    clientWs.on("close", () => {
      relayLog.info({ scope: "openai", userId: ctx.userId }, "client disconnected");
      if (session.squareOrderId) {
        cancelLiveOrder(session, sessionSquareToken, sessionLocationId).catch(() => {});
      }
      if (openaiWs.readyState === WebSocket.OPEN || openaiWs.readyState === WebSocket.CONNECTING) {
        if (openaiReady && openaiWs.readyState === WebSocket.OPEN) {
          protocol.send({ type: "session.close" });
          const closeTimer = setTimeout(() => openaiWs.close(), 2000);
          openaiWs.once("close", () => clearTimeout(closeTimer));
        } else openaiWs.close();
      }

      // Finalize usage on upstream close, after receiving final provider usage.
    });

    clientWs.on("error", (err) => {
      relayLog.error({ scope: "openai", userId: ctx.userId, err: err.message }, "client websocket error");
      if (openaiWs.readyState === WebSocket.OPEN) openaiWs.close();
    });
  });

  relayLog.info({ paths: ["/api/realtime", "/api/realtime/demo/gemini", "/api/realtime/gemini", "/api/realtime/xai"] }, "websocket relay attached");
}

// -- Gemini Live relay (BidiGenerateContent over WebSocket) ---

export function handleGeminiRelay(clientWs: WebSocket, ctx: RelayCtx): void {
  const connectionStartMs = Date.now();
  const apiKey = readServerApiKey("gemini")?.value ?? "";
  if (!apiKey) {
    clientWs.send(JSON.stringify({ type: "error", error: { message: `${requiredApiKeyEnv("gemini")} not configured` } }));
    clientWs.close();
    return;
  }

  const modelId = ctx.geminiModelId ?? GEMINI_LIVE_MODEL;
  const capabilityProfile = "live_1" as const;

  let catalog: CatalogItem[] = [];
  let order: OrderItem[] = [];
  let session: LiveSession = { items: [] };
  let sessionSquareToken = ctx.squareToken;
  let sessionLocationId = ctx.squareLocationId;
  const assistantKind: "venue" | "general" = sessionSquareToken ? "venue" : "general";
  const relayTools = buildRelayTools(ctx.plan, assistantKind, ctx.allowedToolNames, ctx.includeGeneralTools);
  const catalogReady = loadRelayCatalog(sessionSquareToken, sessionLocationId);
  let inputLanguageCodes = parseLanguageCodes(ctx.query.languageCodes);
  let proactiveAudio = false;
  let affectiveDialog = parseBooleanQuery(ctx.query.affectiveDialog) ?? false;
  let thinkingLevel: "minimal" | "low" | "medium" | "high" =
    parseThinkingLevel(ctx.query.thinkingLevel) ?? "minimal";
  let voiceName = ctx.query.voice || undefined;

  relayLog.info(
    {
      scope: "gemini",
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      venueId: ctx.venueId,
      agentProfileId: ctx.agentProfileId,
      modelId,
      activeTools: relayTools.length,
      totalTools: toolCount(),
    },
    "relay connected",
  );
  const sessionId = ctx.query.sessionId || `gemini-${ctx.userId}-${Date.now()}`;
  void registerVoiceSession({
    id: sessionId,
    userId: ctx.userId,
    organizationId: ctx.organizationId,
    venueId: ctx.venueId,
    agentProfileId: ctx.agentProfileId,
    pipelineProvider: ctx.voicePipelineProvider ?? "google_gemini_live",
  }).catch(() => {});
  void getSessionOrRehydrate(
    sessionId,
    sessionSquareToken,
    sessionLocationId,
    { userId: ctx.userId, organizationId: ctx.organizationId, venueId: ctx.venueId ?? 0 },
    ctx.agentProfileId,
    ctx.voicePipelineProvider ?? "google_gemini_live",
  ).then((s) => { session = s; }).catch(() => {});

  const upstreamUrl = (() => {
    try {
      const apiVersion =
        "v1beta";
      return buildGeminiLiveUrl(apiVersion);
    } catch (e) {
      relayLog.error(
        { scope: "gemini", userId: ctx.userId, modelId, err: e instanceof Error ? e.message : "url build failed" },
        "upstream URL build failed",
      );
      clientWs.send(JSON.stringify({ type: "error", error: { message: "Voice service is not configured." } }));
      clientWs.close();
      return null;
    }
  })();
  if (!upstreamUrl) return;

  const upstream = new WebSocket(upstreamUrl);
  let upstreamReady = false;
  let setupSent = false;
  // Gemini Live requires the client to wait for the setupComplete ack before
  // sending any other message. Forwarding mic audio in the window between
  // sending setup and receiving the ack can abort the session, so everything
  // from the client is queued until the ack arrives.
  let setupAcked = false;
  let pendingFromClient: string[] = [];
  const pendingConfirmationCallIds = new Set<string>();

  function sendSetup(): void {
    const setup = buildGeminiLiveSetupMessage({
      modelId,
      instructions: buildInstructions(ctx, catalog, order, assistantKind),
      tools: relayTools,
      capabilityProfile,
      inputLanguageCodes,
      proactiveAudio,
      affectiveDialog,
      thinkingLevel,
      voiceName,
      noiseMode: ctx.noiseMode,
    });
    upstream.send(JSON.stringify(setup));
    setupSent = true;
  }

  // Voice can start before a cold Square read completes. Until it resolves,
  // setup carries the empty-menu policy. Install the authoritative menu as a
  // system update, never as a synthetic user utterance.
  let contextDirty = false;
  function updateContext() {
    if (!setupSent) return;
    if (!setupAcked) { contextDirty = true; return; }
    if (upstream.readyState !== WebSocket.OPEN) return;
    contextDirty = false;
    upstream.send(JSON.stringify({
      contextUpdate: {
        systemInstruction: geminiSystemInstruction(buildInstructions(ctx, catalog, order, assistantKind)),
      },
    }));
  }
  void catalogReady.then(items => {
    if (!items.length || clientWs.readyState !== WebSocket.OPEN) return;
    catalog = items;
    updateContext();
  });

  upstream.on("open", () => {
    relayLog.info({ scope: "gemini", userId: ctx.userId, modelId }, "upstream connected");
    upstreamReady = true;
    sendSetup();
  });

  upstream.on("message", async (data, isBinary) => {
    const raw = isBinary ? data.toString() : data.toString();
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw);
    } catch {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw);
      return;
    }

    // Setup ack -- flush any queued client messages.
    if (event.setupComplete !== undefined) {
      relayLog.info(
        { scope: "gemini", userId: ctx.userId, modelId, activeTools: relayTools.length },
        "upstream setup complete",
      );
      setupAcked = true;
      if (contextDirty) updateContext();
      for (const msg of pendingFromClient) upstream.send(msg);
      pendingFromClient = [];
      if (clientWs.readyState === WebSocket.OPEN) {
        for (const message of geminiServerMessagesForRealtimeClient(event, sessionId)) {
          clientWs.send(JSON.stringify(message));
        }
      }
      return;
    }

    // A tool and an audio event can arrive in the same envelope. Playback
    // (especially a stop signal) must not wait for a command to finish.
    if (clientWs.readyState === WebSocket.OPEN) {
      for (const message of geminiServerMessagesForRealtimeClient(event, sessionId)) {
        clientWs.send(JSON.stringify(message));
      }
    }

    // Tool calls -- execute server-side, post results back.
    const toolCall = event.toolCall as
      | { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> }
      | undefined;
    if (toolCall && Array.isArray(toolCall.functionCalls)) {
      const responses: Array<{ id: string; name: string; response: { result?: string; error?: string } }> = [];
      for (const fc of toolCall.functionCalls) {
        const name = String(fc.name ?? "");
        const id = String(fc.id ?? "");
        const args = (fc.args ?? {}) as Record<string, unknown>;
        logToolCall("gemini", ctx, name, args);
        try {
          if (!isRelayToolAllowed(name, relayTools)) {
            throw new Error(`Command not allowed in this assistant: ${name}`);
          }
          if (assistantKind === "venue" && !catalog.length &&
              ["add_item", "submit_order", "send_to_terminal"].includes(name)) {
            throw new Error("The menu is still unavailable. Wait for it to load before taking orders.");
          }
          const { result, command } = await executeToolCall(
            name,
            args,
            {
              catalog,
              order,
              squareToken: sessionSquareToken,
              squareLocationId: sessionLocationId,
              session,
              requestId: id || undefined,
              userId: ctx.userId,
              userRole: ctx.userRole,
              organizationId: ctx.organizationId,
              venueId: ctx.venueId ?? undefined,
              assistantKind,
              noiseMode: ctx.noiseMode,
            },
          );
          const pendingConfirmation = parsePendingConfirmation(result);
          if (pendingConfirmation && clientWs.readyState === WebSocket.OPEN) {
            if (id) pendingConfirmationCallIds.add(id);
            clientWs.send(JSON.stringify({
              type: "x.pending_confirmation",
              confirmation: pendingConfirmation,
              call_id: id,
            }));
            continue;
          }
          responses.push({ id, name, response: { result } });
          if (command && clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ type: "x.order_command", command }));
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : "tool call failed";
          relayLog.error({ scope: "gemini", userId: ctx.userId, toolName: name, err: msg }, "relay tool error");
          responses.push({ id, name, response: { error: msg } });
        }
      }
      if (responses.length > 0) {
        upstream.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      }
      return;
    }
  });

  upstream.on("error", (err) => {
    relayLog.error({ scope: "gemini", userId: ctx.userId, modelId, err: err.message }, "upstream websocket error");
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({ type: "error", error: { message: "Voice service connection failed" } }));
      clientWs.close();
    }
  });

  upstream.on("close", (code, reason) => {
    const providerReason = reason.toString();
    const clientMessage = geminiUnavailableReason(providerReason) ?? "Voice service session ended. Please reconnect.";
    const clientCloseCode = code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011;
    relayLog.info(
      { scope: "gemini", userId: ctx.userId, modelId, code, reasonLength: providerReason.length },
      "upstream websocket closed",
    );
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({ type: "error", error: { message: clientMessage } }));
      clientWs.close(clientCloseCode, "Voice session ended");
    }
  });

  clientWs.on("message", (data) => {
    const raw = data.toString();
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }

    if (event.type === "x.context_update") {
      // The device can refresh the current ticket, never the venue price list.
      const changed = Array.isArray(event.order) && JSON.stringify(event.order) !== JSON.stringify(order);
      if (changed) order = event.order as OrderItem[];
      if (Array.isArray(event.languageCodes)) inputLanguageCodes = event.languageCodes as string[];
      if (typeof event.proactiveAudio === "boolean") proactiveAudio = event.proactiveAudio;
      if (typeof event.affectiveDialog === "boolean") affectiveDialog = event.affectiveDialog;
      if (
        typeof event.thinkingLevel === "string" &&
        ["minimal", "low", "medium", "high"].includes(event.thinkingLevel)
      ) {
        thinkingLevel = event.thinkingLevel as typeof thinkingLevel;
      }
      if (typeof event.voice === "string") voiceName = event.voice;

      if (changed) updateContext();
      return;
    }

    const toolResponseIds = getGeminiToolResponseIds(event);
    if (toolResponseIds) {
      if (!canForwardConfirmedToolOutput(toolResponseIds, pendingConfirmationCallIds)) {
        relayLog.warn(
          { scope: "gemini", userId: ctx.userId, callIds: toolResponseIds },
          "blocked untrusted client tool response",
        );
        return;
      }
      for (const callId of toolResponseIds) pendingConfirmationCallIds.delete(callId);
    }

    const geminiMessage = geminiClientMessageFromRealtimeEvent(event);
    if (!geminiMessage) return;

    if (upstreamReady && setupSent && setupAcked) upstream.send(geminiMessage);
    else pendingFromClient.push(geminiMessage);
  });

  clientWs.on("close", () => {
    relayLog.info({ scope: "gemini", userId: ctx.userId, modelId }, "client disconnected");
    if (session.squareOrderId) {
      cancelLiveOrder(session, sessionSquareToken, sessionLocationId).catch(() => {});
    }
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
      upstream.close();
    }

    // Record voice session minutes in database
    const durationMs = Date.now() - connectionStartMs;
    void finalizeRelayUsage(ctx, sessionId, durationMs);
  });

  clientWs.on("error", (err) => {
    relayLog.error({ scope: "gemini", userId: ctx.userId, modelId, err: err.message }, "client websocket error");
    if (upstream.readyState === WebSocket.OPEN) upstream.close();
  });
}

// -- xAI Grok Voice relay (OpenAI-compatible Realtime over WebSocket) ---
//
// xAI's realtime API mirrors the OpenAI Realtime event model, so this relay
// reuses the same server-side tool execution, confirmation gating, and context
// handling as the OpenAI path. The only provider-specific pieces are the
// upstream URL/auth, the classic-shape session.update, and normalizing xAI's
// GA event names (response.output_audio.delta, etc.) back to the classic names
// the PWA already understands.

/**
 * Translate an xAI handshake rejection into a message the venue operator can
 * act on. Shown in the PWA error banner. For a 400 the status alone can't say
 * which request parameter xAI objected to, so a sanitized excerpt of the
 * provider's error body is included — it contains only our own request's
 * validation failure, never credentials.
 */
function xaiHandshakeErrorMessage(statusCode: number | undefined, body: string): string {
  switch (statusCode) {
    case 400: {
      const excerpt = body.replace(/[^\x20-\x7E]+/g, " ").trim().slice(0, 200);
      return `xAI rejected the voice connection (400)${excerpt ? `: ${excerpt}` : ""}`;
    }
    case 401:
      return "xAI rejected the server's API key (401). Update XAI_API_KEY on the server and redeploy.";
    case 403:
      return "xAI declined the connection (403). Check that the xAI account has voice access and credits.";
    case 404:
      return `xAI voice model not found (404). Check XAI_REALTIME_MODEL (currently "${XAI_REALTIME_MODEL}").`;
    case 429:
      return "xAI rate or credit limit reached (429). Wait a moment and try again.";
    default:
      return `xAI rejected the voice connection${statusCode ? ` (${statusCode})` : ""}. Please try again.`;
  }
}

/** Map xAI GA server event names to the classic Realtime names the PWA handles. */
function normalizeXaiServerEvent(event: Record<string, unknown>): Record<string, unknown> {
  switch (event.type) {
    case "response.output_audio.delta":
      return { ...event, type: "response.audio.delta" };
    case "response.output_audio_transcript.delta":
      return { ...event, type: "response.audio_transcript.delta" };
    case "response.output_audio_transcript.done":
      return { ...event, type: "response.audio_transcript.done" };
    case "response.output_text.delta":
      return { ...event, type: "response.text.delta" };
    default:
      return event;
  }
}

export function handleXaiRelay(clientWs: WebSocket, ctx: RelayCtx): void {
  const apiKey = readServerApiKey("xai")?.value ?? "";
  if (!apiKey) {
    const message = `${requiredApiKeyEnv("xai")} not configured`;
    clientWs.send(JSON.stringify({ type: "error", error: { message } }));
    clientWs.close(1011, message);
    return;
  }

  const connectionStartMs = Date.now();
  const xaiSessionId = ctx.query.sessionId || `xai-${ctx.userId}-${connectionStartMs}`;
  let catalog: CatalogItem[] = [];
  let order: OrderItem[] = [];
  let session: LiveSession = { items: [] };
  const sessionSquareToken = ctx.squareToken;
  const sessionLocationId = ctx.squareLocationId;
  const assistantKind: "venue" | "general" = sessionSquareToken ? "venue" : "general";
  const relayTools = buildRelayTools(ctx.plan, assistantKind, ctx.allowedToolNames, ctx.includeGeneralTools);
  const catalogReady = loadRelayCatalog(sessionSquareToken, sessionLocationId).then((items) => {
    if (items.length > 0) catalog = items;
    return items;
  });
  void registerVoiceSession({
    id: xaiSessionId,
    userId: ctx.userId,
    organizationId: ctx.organizationId,
    venueId: ctx.venueId,
    agentProfileId: ctx.agentProfileId,
    pipelineProvider: ctx.voicePipelineProvider ?? "xai_grok_realtime_ws",
  }).catch(() => {});
  void getSessionOrRehydrate(
    xaiSessionId,
    sessionSquareToken,
    sessionLocationId,
    { userId: ctx.userId, organizationId: ctx.organizationId, venueId: ctx.venueId ?? 0 },
    ctx.agentProfileId,
    ctx.voicePipelineProvider ?? "xai_grok_realtime_ws",
  ).then((s) => { session = s; }).catch(() => {});

  relayLog.info(
    {
      scope: "xai",
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      venueId: ctx.venueId,
      agentProfileId: ctx.agentProfileId,
      provider: ctx.voicePipelineProvider ?? "xai_grok_realtime_ws",
      activeTools: relayTools.length,
      totalTools: toolCount(),
    },
    "relay connected",
  );

  // Only `model` is a valid query parameter — xAI 400s the handshake on any
  // other. Reasoning effort is configured via session.update after connect.
  const upstreamUrl = `wss://api.x.ai/v1/realtime?${new URLSearchParams({ model: XAI_REALTIME_MODEL }).toString()}`;
  const xaiWs = new WebSocket(upstreamUrl, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  let xaiReady = false;
  let pendingFromClient: string[] = [];
  const pendingConfirmationCallIds = new Set<string>();

  function buildXaiSessionUpdate(voice: string): Record<string, unknown> {
    return {
      type: "session.update",
      session: {
        instructions: buildInstructions(ctx, catalog, order, assistantKind),
        voice: voice || "eve",
        modalities: ["audio", "text"],
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        input_audio_transcription: { model: "grok-transcribe" },
        // Disabled by default for the fastest first-audio latency; "high" is
        // xAI's other supported value (XAI_REALTIME_REASONING_EFFORT override).
        reasoning: { effort: XAI_REALTIME_REASONING_EFFORT },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: 500,
          create_response: true,
          interrupt_response: true,
        },
        tools: relayTools,
        tool_choice: "auto",
      },
    };
  }

  xaiWs.on("open", async () => {
    await awaitCatalog(catalogReady);
    relayLog.info({ scope: "xai", userId: ctx.userId }, "upstream connected");
    xaiReady = true;
    xaiWs.send(JSON.stringify(buildXaiSessionUpdate(ctx.query.voice || "eve")));
    for (const msg of pendingFromClient) xaiWs.send(msg);
    pendingFromClient = [];
  });

  xaiWs.on("message", async (data) => {
    const raw = data.toString();
    let event: Record<string, unknown>;
    try { event = JSON.parse(raw); } catch { clientWs.send(raw); return; }

    if (event.type === "response.function_call_arguments.done") {
      const toolName = String(event.name ?? "");
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(String(event.arguments ?? "{}")); } catch {}
      const callId = String(event.call_id ?? "");

      logToolCall("xai", ctx, toolName, args);

      try {
        if (!isRelayToolAllowed(toolName, relayTools)) {
          throw new Error(`Command not allowed in this assistant: ${toolName}`);
        }
        const { result, command } = await executeToolCall(
          toolName, args,
          {
            catalog,
            order,
            squareToken: sessionSquareToken,
            squareLocationId: sessionLocationId,
            session,
            requestId: callId || undefined,
            userId: ctx.userId,
            userRole: ctx.userRole,
            organizationId: ctx.organizationId,
            venueId: ctx.venueId ?? undefined,
            assistantKind,
            noiseMode: ctx.noiseMode,
          },
        );
        const pendingConfirmation = parsePendingConfirmation(result);
        if (pendingConfirmation && clientWs.readyState === WebSocket.OPEN) {
          if (callId) pendingConfirmationCallIds.add(callId);
          clientWs.send(JSON.stringify({
            type: "x.pending_confirmation",
            confirmation: pendingConfirmation,
            call_id: callId,
          }));
          return;
        }

        xaiWs.send(JSON.stringify({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: callId, output: result },
        }));
        xaiWs.send(JSON.stringify({ type: "response.create" }));

        if (command) {
          clientWs.send(JSON.stringify({ type: "x.order_command", command }));
        }
      } catch (e: any) {
        relayLog.error({ scope: "xai", userId: ctx.userId, toolName, err: e.message }, "relay tool error");
        xaiWs.send(JSON.stringify({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: callId, output: `Error: ${e.message}` },
        }));
        xaiWs.send(JSON.stringify({ type: "response.create" }));
      }
      return;
    }

    // Forward all other events to the client, normalizing xAI's GA event names.
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify(normalizeXaiServerEvent(event)));
    }
  });

  // A non-101 handshake response (401 bad key, 403 no access/credits, 404 bad
  // model) is the most common production failure. With this listener attached,
  // ws suppresses the generic "Unexpected server response" error, so the
  // status code and response body can be logged and a specific, actionable
  // message forwarded to the PWA instead of "connection failed".
  xaiWs.on("unexpected-response", (_req, res) => {
    let body = "";
    res.on("data", (chunk) => {
      if (body.length < 2048) body += String(chunk);
    });
    res.on("end", () => {
      relayLog.error(
        { scope: "xai", userId: ctx.userId, statusCode: res.statusCode, body: body.slice(0, 512) },
        "upstream handshake rejected",
      );
      if (clientWs.readyState === WebSocket.OPEN) {
        const message = xaiHandshakeErrorMessage(res.statusCode, body);
        clientWs.send(JSON.stringify({ type: "error", error: { message } }));
        clientWs.close(1011, message);
      }
      // With this listener attached ws leaves the request open — tear it down.
      _req.destroy();
    });
    res.resume();
  });

  xaiWs.on("error", (err) => {
    relayLog.error({ scope: "xai", userId: ctx.userId, err: err.message }, "upstream websocket error");
    if (clientWs.readyState === WebSocket.OPEN) {
      const message = `Voice service connection failed (${err.message})`;
      clientWs.send(JSON.stringify({ type: "error", error: { message } }));
      clientWs.close(1011, "Voice service connection failed");
    }
  });

  xaiWs.on("close", (code, reason) => {
    const providerReason = reason.toString();
    relayLog.info(
      { scope: "xai", userId: ctx.userId, code, reason: providerReason.slice(0, 256) },
      "upstream websocket closed",
    );
    if (clientWs.readyState === WebSocket.OPEN) {
      const clientMessage = xaiReady
        ? "Voice service session ended. Please reconnect."
        : "Voice service rejected the connection. Please try again.";
      const clientCloseCode = code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011;
      clientWs.send(JSON.stringify({ type: "error", error: { message: clientMessage } }));
      clientWs.close(clientCloseCode, clientMessage);
    }
  });

  clientWs.on("message", (data) => {
    const raw = data.toString();
    let event: Record<string, unknown>;
    try { event = JSON.parse(raw); } catch { return; }

    if (event.type === "x.context_update") {
      if (Array.isArray(event.catalog) && catalog.length === 0) catalog = event.catalog as CatalogItem[];
      if (Array.isArray(event.order)) order = event.order as OrderItem[];
      const voice = event.voice ? String(event.voice) : undefined;
      if (xaiReady) {
        xaiWs.send(JSON.stringify({
          type: "session.update",
          session: {
            instructions: buildInstructions(ctx, catalog, order, assistantKind),
            ...(voice ? { voice } : {}),
          },
        }));
      }
      return;
    }

    if (isOpenAiFunctionOutputEvent(event)) {
      const functionOutputCallId = getOpenAiFunctionOutputCallId(event);
      if (
        !functionOutputCallId ||
        !canForwardConfirmedToolOutput([functionOutputCallId], pendingConfirmationCallIds)
      ) {
        relayLog.warn(
          { scope: "xai", userId: ctx.userId, callId: functionOutputCallId ?? null },
          "blocked untrusted client tool output",
        );
        return;
      }
      pendingConfirmationCallIds.delete(functionOutputCallId);
    }

    // Client audio frames carry a non-standard `sample_rate` hint; resample to
    // the session's 24kHz PCM and forward a clean event.
    if (event.type === "input_audio_buffer.append" && typeof event.audio === "string") {
      const rawRate = Number(event.sample_rate ?? event.sampleRate ?? 24000);
      const inputRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 24000;
      const payload = JSON.stringify({
        type: "input_audio_buffer.append",
        audio: resamplePcm16Base64(event.audio, inputRate, 24000),
      });
      if (xaiReady) xaiWs.send(payload);
      else pendingFromClient.push(payload);
      return;
    }

    if (xaiReady) xaiWs.send(raw);
    else pendingFromClient.push(raw);
  });

  clientWs.on("close", () => {
    relayLog.info({ scope: "xai", userId: ctx.userId }, "client disconnected");
    if (session.squareOrderId) {
      cancelLiveOrder(session, sessionSquareToken, sessionLocationId).catch(() => {});
    }
    if (xaiWs.readyState === WebSocket.OPEN || xaiWs.readyState === WebSocket.CONNECTING) {
      xaiWs.close();
    }

    const durationMs = Date.now() - connectionStartMs;
    void finalizeRelayUsage(ctx, xaiSessionId, durationMs);
  });

  clientWs.on("error", (err) => {
    relayLog.error({ scope: "xai", userId: ctx.userId, err: err.message }, "client websocket error");
    if (xaiWs.readyState === WebSocket.OPEN) xaiWs.close();
  });
}
