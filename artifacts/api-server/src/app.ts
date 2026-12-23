import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "node:url";
import crypto from "crypto";
import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import rateLimit from "express-rate-limit";
import { logger } from "./lib/logger";
import router from "./routes";
import { clerkBillingMiddleware } from "./lib/clerk-billing";

const app: Express = express();

// Railway / reverse-proxy: trust the first hop for req.ip and rate limiting.
app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));

// Resolve built frontend artifacts relative to the API bundle/source location,
// not process.cwd(). Railway (and other process managers) may launch the server
// from a service/workspace directory.
// tsx runs ESM in development; the production bundle provides __dirname.
const appDirectory = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const artifactsRoot = path.resolve(appDirectory, "..", "..");
const landingDist = path.resolve(artifactsRoot, "voycelab-landing", "dist", "public");
const voiceAgentDist = path.resolve(artifactsRoot, "voice-agent-pwa", "dist");

const publicOrigin =
  process.env.PUBLIC_BASE_URL ??
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);

if (process.env.NODE_ENV === "production" && !publicOrigin) {
  throw new Error("FATAL: PUBLIC_BASE_URL or RAILWAY_PUBLIC_DOMAIN must be set in production.");
}

// ── Structured request logging with correlation IDs
app.use(pinoHttp({
  logger,
  genReqId: (req) => req.headers["x-request-id"]?.toString() ?? crypto.randomUUID(),
}));

// ── Security headers (API routes get a restrictive CSP)
app.use("/api", helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      connectSrc: ["'self'", "https://api.openai.com", "wss://api.openai.com", "https://generativelanguage.googleapis.com", "wss://generativelanguage.googleapis.com", "https://api.x.ai", "wss://api.x.ai"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}));

// In production restrict CORS to the configured public origin.
// In development allow all origins so Vite dev servers (ports 5173, 8081) work.
app.use(
  cors(
    publicOrigin
      ? { origin: publicOrigin, credentials: true }
      : undefined,
  ),
);

// ── Clerk Billing webhook needs raw body — must be before json middleware
app.use("/api/subscriptions/webhook",
  express.raw({ type: "application/json" }),
);

app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true, limit: "64kb" }));

// ── Clerk Billing middleware — silently attaches Clerk auth for billing checks
app.use(clerkBillingMiddleware());

// ── Rate limiters
app.use("/api/auth/login", rateLimit({
  windowMs: 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Please try again in a minute." },
}));

app.use("/api/auth/signup", rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many signup attempts. Please try again later." },
}));

app.use("/api/auth/forgot-password", rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many reset requests. Try again in a few minutes." },
}));

// Session minting is the real abuse vector (it calls OpenAI), so keep a tight
// cap there. Tool calls + heartbeats during an active voice conversation are
// far more frequent and authenticated — a single busy ordering session can
// legitimately fire dozens per minute, so the old shared 30/min cap throttled
// real sessions and made the assistant appear to freeze. Split the buckets.
app.use(["/api/realtime/session"], rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.REALTIME_SESSION_RATE_MAX ?? 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Rate limit exceeded. Please wait before starting a new session." },
}));

app.use(["/api/realtime", "/api/realtime/gemini", "/api/realtime/xai"], rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.REALTIME_RATE_MAX ?? 240),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Rate limit exceeded. Please slow down." },
}));

app.use("/api", router);

// Mission Control must always have a server-level answer, even when the landing
// artifact directory is absent/relocated in a Railway runtime image. The root
// URL is the deployment's stable entry point; the SPA promotes this marker back
// to the canonical /autonomy route without another network request.
app.get(["/autonomy", "/mission-control"], (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, "/?view=autonomy");
});

// Email clients and link scanners are much more reliable when they enter the
// application through the root document. Preserve campaign attribution while
// turning old/new deep signup links into a stable root marker; the SPA promotes
// the marker to /signup client-side without a second document request.
app.get(["/signup", "/start-free"], (req, res) => {
  const queryIndex = req.originalUrl.indexOf("?");
  const originalQuery = queryIndex >= 0 ? req.originalUrl.slice(queryIndex + 1) : "";
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, `/?view=signup${originalQuery ? `&${originalQuery}` : ""}`);
});

// App-link association files for the native mobile wrapper. Universal links
// (iOS) and verified app links (Android) let dashboard "Open assistant" URLs
// open the installed app. Served 404 until the signing identifiers are set.
app.get("/.well-known/apple-app-site-association", (_req, res) => {
  const teamId = process.env.APPLE_TEAM_ID;
  if (!teamId) {
    res.status(404).json({ error: "not_configured" });
    return;
  }
  res.setHeader("Cache-Control", "no-cache");
  res.json({
    applinks: {
      apps: [],
      details: [{ appID: `${teamId}.com.voycelab.app`, paths: ["/agent/*", "/agent"] }],
    },
  });
});
app.get("/.well-known/assetlinks.json", (_req, res) => {
  const sha256 = process.env.ANDROID_CERT_SHA256;
  if (!sha256) {
    res.status(404).json({ error: "not_configured" });
    return;
  }
  res.setHeader("Cache-Control", "no-cache");
  res.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: "com.voycelab.app",
        sha256_cert_fingerprints: [sha256],
      },
    },
  ]);
});

// Hashed Vite assets are immutable; index.html must always revalidate so a
// deploy doesn't leave clients holding a shell that points at purged chunks.
const staticOptions = {
  index: false as const,
  maxAge: "1y",
  immutable: true,
  setHeaders: (res: express.Response, filePath: string) => {
    if (filePath.endsWith(".html") || filePath.endsWith("sw.js") || filePath.endsWith("manifest.json")) {
      res.setHeader("Cache-Control", "no-cache");
    }
  },
};
const sendIndex = (res: express.Response, dist: string) => {
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(dist, "index.html"));
};

if (existsSync(voiceAgentDist)) {
  app.use("/agent", express.static(voiceAgentDist, staticOptions));
  app.get(/^\/agent(?:\/.*)?$/, (_req, res) => {
    sendIndex(res, voiceAgentDist);
  });
}

if (existsSync(landingDist)) {
  app.use(express.static(landingDist, staticOptions));
  app.get(/^(?!\/api(?:\/|$)|\/agent(?:\/|$)).*/, (_req, res) => {
    sendIndex(res, landingDist);
  });
}

// ── Global error handler (sanitized responses)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error({ err: err?.message ?? err }, "unhandled error");
  if (res.headersSent) return;
  res.status(err?.statusCode ?? 500).json({
    error: err?.code ?? "internal_error",
    code: err?.code ?? "internal_error",
  });
});

export default app;
