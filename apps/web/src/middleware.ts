import { admitBoardResponse } from "./lib/board-view"
import { continuityRequestAllowed } from "./lib/continuity-request-policy"
import { currentBoardGrantRevision } from "./domains/tasks/persistence/board-grant-fence"
import { getOrganizationAvailability } from "./lib/organization-availability"
import { withOrganizationAvailability } from "./lib/organization-request-context"
import { organizationRouteAvailable } from "./lib/organization-route-access"
import type { MiddlewareHandler } from "astro"
import { resolveAgentRouteAccess } from "@meitheal/domain-auth"
import { createLogger, defaultRedactionPatterns } from "@meitheal/domain-observability"
import { installationMode, standaloneOrigin } from "../scripts/installation-mode.mjs"
import { admitBrowser, browserProblem } from "./lib/browser-admission"
import { browserCookie, isLocalSessionActive, buildSecurityHeaders, isCsrfAllowed, resolveIngressContext } from "@domains/auth"
import { initHAIntegrations } from "@domains/ha"
import {
  ensureSchema,
  getPersistenceClient,
  getSettingsRevision,
  rejectBoardSelectionInUrl,
  startInactivityScheduler,
} from "@domains/tasks"
import { getIngressTransport } from "../scripts/ingress-transport.mjs"
import { apiProblem, apiRateLimited } from "./lib/api-response"
import type { DateFormat } from "./lib/date"
import { replayTaskRequest, taskRetryKey } from "./lib/idempotent-task-request"
import { checkAssignedTask, resolveAgentAuth, type ResolvedAgent } from "./lib/agent-token-guard"
import { rewriteIngressHtml } from "./lib/rewrite-ingress-html"
import { commentAttemptHeader, commentMentionContextHeader } from "./lib/comment-mentions"
import { activeParticipantRequired, hasCurrentTaskParticipant, taskParticipantBodySignal } from "./lib/task-participant"
import { startRuntimeVitalsMonitor } from "./lib/runtime-vitals"

const logger = createLogger({
  service: "meitheal-web",
  env: process.env.NODE_ENV ?? "development",
  minLevel: "info",
  enabledCategories: ["tasks", "audit", "observability"],
  redactPatterns: defaultRedactionPatterns,
  auditEnabled: true,
});


// ── Known automation source identifiers (validated against for log safety) ──
const KNOWN_AUTOMATION_SOURCES = new Set(["browser", "webmcp", "n8n", "nodered", "mcp", "agent", "a2a", "ha", "api", "webhook", "cron"])
const AGENT_DISCOVERY_PATHS = new Set(["/.well-known/mcp.json", "/.well-known/agent-card.json", "/.well-known/agent.json"])
const isAgentDiscoveryPath = (pathname: string) => AGENT_DISCOVERY_PATHS.has(pathname)

// ── W3C Traceparent Parsing (OTel-compatible, zero-dep) ──
// Format: {version}-{trace-id}-{parent-id}-{trace-flags}
// Example: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/

function parseTraceparent(header: string | null): { traceId: string, spanId: string, traceFlags: string } {
  if (header) {
    const match = header.trim().match(TRACEPARENT_RE)
    if (match) {
      return { traceId: match[2]!, spanId: match[3]!, traceFlags: match[4]! }
    }
  }
  // Generate new trace context when no valid traceparent header.
  // crypto.randomUUID() is faster than Uint8Array + hex conversion.
  const uuid1 = crypto.randomUUID().replace(/-/g, "") // 32 hex → traceId
  const uuid2 = crypto.randomUUID().replace(/-/g, "") // 32 hex → take first 16 for spanId
  return {
    traceId: uuid1,
    spanId: uuid2.slice(0, 16),
    traceFlags: "01", // sampled by default
  }
}

// ── In-memory rate limiter (R-107) ──
// Capped at MAX_ENTRIES to prevent OOM under DDoS. Oldest entries evicted
// when the cap is reached via FIFO iteration order of Map.
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT = 300; // requests per window
const RATE_WINDOW_MS = 60_000; // 1 minute
const MAX_RATE_ENTRIES = 10_000; // memory cap (~800KB at peak)

function getRateLimit(ip: string): { remaining: number; resetAt: number; exceeded: boolean } {
  const now = Date.now();
  let entry = rateLimitMap.get(ip);
  if (!entry || now >= entry.resetAt) {
    // Evict oldest entries if we've hit the cap (FIFO via Map insertion order)
    if (rateLimitMap.size >= MAX_RATE_ENTRIES) {
      const firstKey = rateLimitMap.keys().next().value;
      if (firstKey !== undefined) rateLimitMap.delete(firstKey);
    }
    entry = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateLimitMap.set(ip, entry);
  }
  entry.count++;
  const remaining = Math.max(0, RATE_LIMIT - entry.count);
  return { remaining, resetAt: entry.resetAt, exceeded: entry.count > RATE_LIMIT };
}

// Periodic cleanup (every 5 min). unref() so the timer doesn't
// prevent the Node process from exiting on shutdown.
const _rateLimitCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now >= entry.resetAt) rateLimitMap.delete(ip);
  }
}, 5 * 60_000);
if (typeof _rateLimitCleanup?.unref === "function") _rateLimitCleanup.unref();

startRuntimeVitalsMonitor();

export function resetRateLimitsForTests(): void {
  rateLimitMap.clear();
  botRateLimitMap.clear();
}

function extractRawPath(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?")
  const hIdx = rawUrl.indexOf("#")
  const endIdx = qIdx === -1 ? hIdx : (hIdx === -1 ? qIdx : Math.min(qIdx, hIdx))
  const withoutQuery = endIdx === -1 ? rawUrl : rawUrl.slice(0, endIdx)
  return withoutQuery.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/, "") || "/"
}

function hasDisallowedApiRawPath(rawPath: string): boolean {
  return /%2f|%5c|%00/i.test(rawPath) || /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)
}

// ── Bot-specific rate limiter (PRA-08) ──
// Stricter 60/min limit for bot mutation endpoints to prevent runaway agents
// from overwhelming the DB with proposals/claims.
const botRateLimitMap = new Map<string, { count: number; resetAt: number }>();
const BOT_RATE_LIMIT = 60;
const BOT_RATE_WINDOW_MS = 60_000;
const BOT_PATH_PATTERNS = ["/accept-proposal", "/api/mcp"];

function isBotEndpoint(pathname: string): boolean {
  // Use segment-boundary matching to avoid false positives
  // e.g. /api/mcp should not match /api/mcp-unrelated
  return BOT_PATH_PATTERNS.some(p => {
    const idx = pathname.indexOf(p)
    if (idx === -1) return false
    const afterIdx = idx + p.length
    // Must be at end of path or followed by / or ?
    return afterIdx >= pathname.length || pathname[afterIdx] === "/" || pathname[afterIdx] === "?"
  })
}

function getBotRateLimit(ip: string): { remaining: number; resetAt: number; exceeded: boolean } {
  const now = Date.now();
  let entry = botRateLimitMap.get(ip);
  if (!entry || now >= entry.resetAt) {
    if (botRateLimitMap.size >= 1_000) {
      const firstKey = botRateLimitMap.keys().next().value;
      if (firstKey !== undefined) botRateLimitMap.delete(firstKey);
    }
    entry = { count: 0, resetAt: now + BOT_RATE_WINDOW_MS };
    botRateLimitMap.set(ip, entry);
  }
  entry.count++;
  const remaining = Math.max(0, BOT_RATE_LIMIT - entry.count);
  return { remaining, resetAt: entry.resetAt, exceeded: entry.count > BOT_RATE_LIMIT };
}

// ── Settings cache (avoids DB query on every request) ──
// TTL: 60s — settings change rarely, no need to hit SQLite every request.
let _settingsCacheRevision = -1
let _settingsCache: { timezone: string; weekStart: string; dateFormat: string } | null = null;
let _settingsCacheExpiry = 0;
const SETTINGS_CACHE_TTL_MS = 60_000;

function applyRateLimitHeaders(response: Response, remaining: number, resetAt: number, limit: number = RATE_LIMIT, windowSec: number = RATE_WINDOW_MS / 1000): void {
  const resetSeconds = Math.max(0, Math.ceil((resetAt - Date.now()) / 1000))
  // Legacy headers (backward compat — used by existing n8n/custom scripts)
  response.headers.set("x-ratelimit-limit", String(limit))
  response.headers.set("x-ratelimit-remaining", String(remaining))
  response.headers.set("x-ratelimit-reset", String(Math.ceil(resetAt / 1000)))
  // IETF standard headers (draft-ietf-httpapi-ratelimit-headers-10)
  response.headers.set("RateLimit", `limit=${limit}, remaining=${remaining}, reset=${resetSeconds}`)
  response.headers.set("RateLimit-Policy", `${limit};w=${windowSec}`)
}

function isPinRoute(path: string) {
  return path === "/api/task-pins" || path === "/pinned"
}

const onlineReadPaths = new Set(["/api/search", "/api/saved-filters", "/activity"])
const mentionPaths = new Set(["/api/comment-people", "/api/mention-inbox", "/mention-inbox"])
const taskHistoryPath = /^\/api\/tasks\/[^/]+\/(?:activity|timeline)$/
const draftPath = "/api/task-drafts"
const inactivityApiPath = "/api/task-inactivity"
const inactivityPagePath = "/inactivity"
const labelCleanupPath = "/api/labels/cleanup"
const pillarPagePath = /^\/pillars(?:\/|$)/
const pillarApiPath = /^\/api\/pillars(?:\/|$)/
const commentPaths = new Set(["/api/tasks/[id]/comments", "/api/tasks/[id]/comments/[commentId]"])
const reactionPaths = new Set([
  "/api/tasks/reaction-counts",
  "/api/tasks/[id]/reactions",
  "/api/tasks/[id]/reactions/[reactionId]",
  "/api/tasks/[id]/comments/[commentId]/reactions",
  "/api/tasks/[id]/comments/[commentId]/reactions/[reactionId]",
])

export const onRequest: MiddlewareHandler = async (context, next) => {
  const { request, routePattern, url } = context
  const rawRequestPath = extractRawPath(request.url)
  const wireRawPath = getIngressTransport()?.rawPath
  if (
    url.pathname.startsWith("/api/") ||
    rawRequestPath.startsWith("/api/") ||
    (wireRawPath?.startsWith("/api/") ?? false)
  ) {
    if (
      hasDisallowedApiRawPath(rawRequestPath) ||
      (wireRawPath !== undefined && hasDisallowedApiRawPath(wireRawPath))
    ) {
      return apiProblem({
        status: 400,
        detail: "API paths cannot contain encoded path separators, null bytes, or dot segments.",
        extraHeaders: { "cache-control": "private, no-store" },
      })
    }
  }
  const requestUrl = new URL(request.url)
  const requestPath = requestUrl.pathname
  const pinRoute = isPinRoute(routePattern) || isPinRoute(url.pathname)
  const onlineReadRoute = onlineReadPaths.has(routePattern) || onlineReadPaths.has(url.pathname)
  const mentionRoute = mentionPaths.has(routePattern) || mentionPaths.has(url.pathname)
  const draftRoute = routePattern === draftPath || url.pathname === draftPath
  const inactivityApi = routePattern === inactivityApiPath || url.pathname === inactivityApiPath
  const inactivityPage = routePattern === inactivityPagePath || url.pathname === inactivityPagePath
  const labelCleanup = routePattern === labelCleanupPath || url.pathname === labelCleanupPath
  const hasTaskHistoryPath = taskHistoryPath.test(requestPath)
  const taskHistoryRoute = hasTaskHistoryPath || taskHistoryPath.test(routePattern) || taskHistoryPath.test(url.pathname)
  const participantRoute = commentPaths.has(routePattern) || reactionPaths.has(routePattern)
  const privatePillars = routePattern === "/progress" || pillarPagePath.test(routePattern) || pillarApiPath.test(routePattern)
  const boardPlanningRoute = /^\/(?:api\/)?boards(?:\/|$)/.test(routePattern) || routePattern === "/api/board-intake" || routePattern === "/goals" || routePattern === "/areas/[id]" || routePattern === "/api/goals" || routePattern === "/api/goals/[id]"
  const privateOrganizationRoute = routePattern === "/api/organization-labels" ||
    routePattern === "/api/organization-features" || routePattern === "/api/ha/areas" ||
    routePattern.endsWith("/home-assistant-area") ||
    /^\/(?:planning|today|upcoming|habits|areas|projects)(?:\/|$)/.test(routePattern)
  const scopedWorkApi = /^\/api\/(?:tasks|lanes|areas|projects|goals|templates|habits|labels|pillars|task-drafts|task-pins|task-inactivity|reminders|saved-filters|mention-inbox|pomodoro|review|gamification)(?:\/|$)/.test(url.pathname)
  const privateTaskRoute = scopedWorkApi || privateOrganizationRoute || pinRoute || draftRoute || inactivityApi || inactivityPage || mentionRoute || labelCleanup
  if (!privateTaskRoute && !onlineReadRoute && !taskHistoryRoute && !participantRoute && !privatePillars && !boardPlanningRoute) {
    return handleRequest(context, next, requestUrl)
  }
  if (draftRoute && (requestPath !== draftPath || requestUrl.search)) {
    return new Response(null, { status: requestPath !== draftPath ? 404 : 400, headers: { "cache-control": "private, no-store" } })
  }
  if (labelCleanup && (requestPath !== labelCleanupPath || requestUrl.search)) {
    return Response.json({ ok: false, errorCode: "invalid", detail: "Use the canonical label cleanup path without query parameters." }, {
      status: requestPath !== labelCleanupPath ? 404 : 400, headers: { "cache-control": "private, no-store" },
    })
  }
  if ((inactivityApi && requestPath !== inactivityApiPath) || (inactivityPage && requestPath !== inactivityPagePath)) {
    return new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } })
  }
  if (inactivityApi && requestUrl.search) {
    return new Response(null, { status: 400, headers: { "cache-control": "private, no-store" } })
  }
  // Astro matches decoded paths, while the agent guard checks the original request path.
  if (((onlineReadPaths.has(routePattern) || mentionPaths.has(routePattern)) && requestPath !== routePattern) ||
      (taskHistoryRoute && !hasTaskHistoryPath) ||
      (isPinRoute(routePattern) && routePattern !== url.pathname)) {
    return new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } })
  }
  let response: Response
  try {
    response = await handleRequest(context, next, requestUrl, privateTaskRoute || privatePillars || boardPlanningRoute)
  } catch (error) {
    if (!labelCleanup) throw error
    return Response.json({ ok: false, errorCode: "unavailable", detail: "Could not verify label cleanup. Try again." }, {
      status: 503, headers: { "cache-control": "private, no-store" },
    })
  }
  if (labelCleanup && response.status >= 400) {
    const codes: Record<number, string> = {
      400: "invalid", 401: "denied", 403: "denied", 405: "method", 413: "tooLarge", 415: "media",
      429: "busy", 499: "cancelled", 503: "unavailable",
    }
    let errorCode = codes[response.status] ?? "unavailable"
    if (response.status === 409) {
      const payload = await response.clone().json().catch(() => null)
      if (payload?.errorCode === "stale" || payload?.errorCode === "blocked") errorCode = payload.errorCode
    }
    const headers = new Headers(response.headers)
    headers.set("cache-control", "private, no-store")
    headers.set("content-type", "application/json")
    headers.delete("content-length")
    return Response.json({ ok: false, errorCode, detail: "Review unused labels again with a current administrator session." }, {
      status: response.status, headers,
    })
  }
  if (!participantRoute || !response.headers.has("cache-control")) {
    const commentSuccess = commentPaths.has(routePattern) && response.ok
    response.headers.set("cache-control", commentSuccess ? "no-store" : "private, no-store")
  }
  return response
}

async function handleRequest({ request, locals, routePattern }: Parameters<MiddlewareHandler>[0],
  next: Parameters<MiddlewareHandler>[1], url: URL, privatePersonalRoute = false) {
  const startTime = Date.now();
  const commentRoute = commentPaths.has(routePattern)
  const participantRoute = commentRoute || reactionPaths.has(routePattern)
  const privateLog = privatePersonalRoute || participantRoute
  const logPath = participantRoute || pillarApiPath.test(routePattern) ? routePattern : url.pathname
  const requestId = (privateLog ? null : request.headers.get("x-request-id")) ?? crypto.randomUUID();
  locals.requestId = requestId
  const mode = installationMode()
  const supervisorMode = mode === "ha"
  const standalone = mode === "standalone"
  const transport = getIngressTransport();
  const { ingressPath, behindIngress, hassUserId, hassDisplayName, hassUserName, hassIsAdmin } = resolveIngressContext(request.headers, transport);
  if (transport) transport.behindIngress = behindIngress;
  const trustedLocalCaller = supervisorMode && (transport?.peer === "127.0.0.1" || transport?.peer === "::1");
  const databaseExportPath = "/api/export/database.sqlite"
  // Older workers bypass caching only for the canonical export path.
  if (routePattern === databaseExportPath && url.pathname !== databaseExportPath) {
    return apiProblem({
      status: 404,
      detail: "Database download not found.",
      extraHeaders: { "cache-control": "private, no-store" },
    })
  }
  // Astro can route a decoded API namespace that the raw-path scope checks would miss.
  if ((routePattern.startsWith("/api/") && !url.pathname.startsWith("/api/")) ||
      (isAgentDiscoveryPath(routePattern) && !isAgentDiscoveryPath(url.pathname))) {
    return new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } })
  }
  const method = request.method.toUpperCase();
  const isHealthCheck = url.pathname === "/api/health" && (method === "GET" || method === "HEAD");

  locals.ingressPath = ingressPath;
  locals.behindIngress = behindIngress;
  locals.hassUserId = hassUserId;
  locals.hassDisplayName = hassDisplayName;
  locals.hassUserName = hassUserName;
  locals.hassIsAdmin = hassIsAdmin;

  // ── Agent/Automation source identification ──
  // n8n, Node-RED, and AI agents should send these headers to identify themselves.
  // Validate against known sources to prevent log injection.
  const rawSource = request.headers.get("x-automation-source")?.toLowerCase().replace(/[^a-z0-9_-]/g, "") ?? "browser"
  const automationSource = KNOWN_AUTOMATION_SOURCES.has(rawSource) ? rawSource : "unknown"
  const agentId = (request.headers.get("x-agent-id") ?? "").slice(0, 128).replace(/[^\w.-]/g, "")
  locals.automationSource = automationSource
  locals.agentId = agentId

  // ── W3C Traceparent — distributed trace context ──
  const traceCtx = parseTraceparent(request.headers.get("traceparent"))
  locals.traceId = traceCtx.traceId
  locals.spanId = traceCtx.spanId
  locals.traceFlags = traceCtx.traceFlags

  const isApiRoute = url.pathname.startsWith("/api/")
  const agentDiscoveryRoute = isAgentDiscoveryPath(url.pathname)
  const isRateLimitedRoute = isApiRoute || agentDiscoveryRoute
  if (isApiRoute && (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE")) {
    locals.writeAbortSignal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)])
  }

  // Rate limit by the trusted identity, verified token, or actual transport peer.
  // Caller-supplied forwarded addresses must not create new rate-limit buckets.
  const isLoopbackPeer = transport?.peer === "127.0.0.1" || transport?.peer === "::1"
  const ip = hassUserId ? `ha:${hassUserId}` : transport?.peer || "127.0.0.1";

  const buildApiRateLimitedResponse = (resetAt: number) => {
    const retryAfter = Math.ceil((resetAt - Date.now()) / 1000)
    return apiRateLimited(retryAfter, `Rate limit exceeded (${RATE_LIMIT}/min). Retry after ${retryAfter}s.`, {
      "x-ratelimit-limit": String(RATE_LIMIT),
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.ceil(resetAt / 1000)),
      "RateLimit": `limit=${RATE_LIMIT}, remaining=0, reset=${retryAfter}`,
      "RateLimit-Policy": `${RATE_LIMIT};w=${RATE_WINDOW_MS / 1000}`,
    })
  }

  const buildBotRateLimitedResponse = (resetAt: number, bucketLabel: string) => {
    logger.log("warn", {
      event: "http.bot_rate_limited",
      domain: "security",
      component: "middleware",
      request_id: requestId,
      message: `Bot rate limit exceeded: ${request.method} ${url.pathname} from ${bucketLabel}`,
    });
    const retryAfter = Math.ceil((resetAt - Date.now()) / 1000)
    return apiRateLimited(retryAfter, `Bot rate limit exceeded (${BOT_RATE_LIMIT}/min). Retry after ${retryAfter}s.`, {
      "x-ratelimit-limit": String(BOT_RATE_LIMIT),
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.ceil(resetAt / 1000)),
      "RateLimit": `limit=${BOT_RATE_LIMIT}, remaining=0, reset=${retryAfter}`,
      "RateLimit-Policy": `${BOT_RATE_LIMIT};w=${BOT_RATE_WINDOW_MS / 1000}`,
    })
  }

  let rateInfo: { remaining: number; resetAt: number; exceeded: boolean } | null = null
  const botEndpoint = isRateLimitedRoute && (isBotEndpoint(url.pathname) || isBotEndpoint(routePattern))

  // Enforce in-memory IP rate limits BEFORE resolveAgentAuth for all non-loopback peers
  // so unauthenticated invalid-token floods never hit synchronous SQLite.
  if (isRateLimitedRoute && !isLoopbackPeer) {
    rateInfo = getRateLimit(ip)
    if (rateInfo.exceeded) return buildApiRateLimitedResponse(rateInfo.resetAt)
    if (botEndpoint) {
      const botRate = getBotRateLimit(ip)
      if (botRate.exceeded) return buildBotRateLimitedResponse(botRate.resetAt, ip)
    }
  }

  let resolvedAgent: ResolvedAgent | null = null
  if (isRateLimitedRoute && !isHealthCheck) {
    try {
      resolvedAgent = await resolveAgentAuth(request)
    } catch (error) {
      if (error instanceof Response) {
        if (isLoopbackPeer) {
          const invalidRate = getRateLimit(ip)
          if (invalidRate.exceeded) return buildApiRateLimitedResponse(invalidRate.resetAt)
          if (botEndpoint) {
            const invalidBotRate = getBotRateLimit(ip)
            if (invalidBotRate.exceeded) return buildBotRateLimitedResponse(invalidBotRate.resetAt, ip)
          }
        }
        return error
      }
      throw error
    }

    if (resolvedAgent) {
      const tokenBucket = `token:${resolvedAgent.tokenId}`
      const tokenRate = getRateLimit(tokenBucket)
      rateInfo = tokenRate
      if (tokenRate.exceeded) return buildApiRateLimitedResponse(tokenRate.resetAt)
      if (botEndpoint) {
        const tokenBotRate = getBotRateLimit(tokenBucket)
        if (tokenBotRate.exceeded) return buildBotRateLimitedResponse(tokenBotRate.resetAt, tokenBucket)
      }

      const access = resolveAgentRouteAccess(url.pathname, method, resolvedAgent.scopes)
      if (!access.allowed) {
        return apiProblem({
          status: 403,
          detail: access.scope ? `This operation requires the ${access.scope} scope.` : "This operation is unavailable to agent credentials.",
          type: "https://meitheal.local/problems/insufficient-scope",
        })
      }
      const isTaskRootWrite = (method === "PUT" || method === "PATCH") && /^\/api\/tasks\/[^/]+$/.test(url.pathname)
      if (access.assignedTaskId && !isTaskRootWrite) {
        const denied = await checkAssignedTask(access.assignedTaskId, resolvedAgent)
        if (denied) return denied
      }
    } else if (isLoopbackPeer) {
      rateInfo = getRateLimit(ip)
      if (rateInfo.exceeded) return buildApiRateLimitedResponse(rateInfo.resetAt)
      if (botEndpoint) {
        const botRate = getBotRateLimit(ip)
        if (botRate.exceeded) return buildBotRateLimitedResponse(botRate.resetAt, ip)
      }
    }
  } else if (isRateLimitedRoute && isLoopbackPeer) {
    rateInfo = getRateLimit(ip)
    if (rateInfo.exceeded) return buildApiRateLimitedResponse(rateInfo.resetAt)
  }

  // Attach agent info to locals for downstream route access
  locals.agentToken = resolvedAgent ?? undefined

  const authenticatedTransport = behindIngress || trustedLocalCaller || resolvedAgent !== null;
  if (supervisorMode && behindIngress && !hassUserId && !isHealthCheck) {
    return browserProblem(403, "Reopen Meitheal through your Home Assistant account.")
  }
  if (supervisorMode && !authenticatedTransport && !isHealthCheck) {
    return apiProblem({
      status: url.pathname.startsWith("/api/") ? 401 : 403,
      title: "Ingress or API credential required",
      detail: "Open Meitheal through Home Assistant or use an authorized API credential.",
      type: "https://meitheal.local/problems/ingress-required",
      extraHeaders: url.pathname.startsWith("/api/") ? { "WWW-Authenticate": "Bearer" } : undefined,
    });
  }

  // Browser requests without verified transport still require same-origin proof.
  if (["POST", "PUT", "DELETE", "PATCH"].includes(method) && url.pathname.startsWith("/api/")) {
    const origin = request.headers.get("origin");
    const referer = request.headers.get("referer");
    const host = request.headers.get("host") ?? url.host;
    const isDev = import.meta.env.DEV;

    // MCP clients probe without credentials and need the endpoint's own 401 and
    // WWW-Authenticate challenge to start authorising. The route accepts nothing without a token.
    const mcpChallenge = url.pathname === "/api/mcp" && !resolvedAgent
    if (!authenticatedTransport && !mcpChallenge && !isCsrfAllowed({ behindIngress, isDev, origin, referer, host })) {
      logger.log("warn", {
        event: "http.csrf_blocked",
        domain: "security",
        component: "middleware",
        request_id: requestId,
        message: privatePersonalRoute ? "Private task origin check failed" :
          participantRoute ? `Origin check failed for ${logPath}` :
          `CSRF blocked: ${method} ${url.pathname} origin=${origin} host=${host} behindIngress=${behindIngress}`,
      });
      return new Response(
        JSON.stringify({ error: "CSRF origin mismatch" }),
        { status: 403, headers: { "content-type": "application/json" } }
      );
    }
  }

  const unavailableBoard = rejectBoardSelectionInUrl(url, routePattern, method)
  if (unavailableBoard) return unavailableBoard

  let databaseAvailable = true
  try {
    await ensureSchema()
  } catch {
    if (!isHealthCheck) {
      return apiProblem({
        status: 503,
        detail: "The database is unavailable. Check the Meitheal startup log or the health endpoint.",
        extraHeaders: { "cache-control": "private, no-store" },
      })
    }
    databaseAvailable = false
  }

  // Unknown continuity cannot expose restored work data through route aliases,
  // search, exports, agents or cached deliveries. Only bounded diagnostics survive.
  const continuityLocked = !databaseAvailable || !await currentBoardGrantRevision(getPersistenceClient())
  if (databaseAvailable && continuityLocked &&
      !continuityRequestAllowed(url.pathname, routePattern)) {
    return apiProblem({ status: 503,
      detail: "Installation continuity is locked. Use the current operator checkpoint recovery procedure.",
      extraHeaders: { "cache-control": "private, no-store" } })
  }

  const sessionRoute = routePattern === "/api/auth/session"
  const identityRoute = routePattern.startsWith("/auth/oidc/") || routePattern.startsWith("/auth/ha/")
  if (!standalone && (sessionRoute || routePattern === "/sign-in" || identityRoute)) return browserProblem(404, "Use the configured sign-in method.")
  let renewCookie: string | undefined
  if (standalone && !isHealthCheck && !continuityRequestAllowed(url.pathname, routePattern)) {
    if (behindIngress) return browserProblem(403, "Use the configured sign-in method.")
    const access = await admitBrowser(request, url.pathname, routePattern, Boolean(resolvedAgent))
    if (access instanceof Response) return access
    if (access.account) locals.localAccount = access.account
    renewCookie = access.renewCookie
  }

  // Lazy-init only after accepting the caller. Do not block on the HA connection.
  if (databaseAvailable && !continuityLocked) {
    initHAIntegrations().catch(() => {})
    if (method === "GET" && (!isHealthCheck || !supervisorMode || trustedLocalCaller)) startInactivityScheduler().catch(() => {})
  }

  // Load regional settings for SSR (cached for 60s to avoid DB per-request)
  locals.timezone = "Europe/Dublin";
  locals.weekStart = "monday";
  locals.dateFormat = "relative";
  const now = Date.now();
  if (_settingsCache && now < _settingsCacheExpiry && _settingsCacheRevision === getSettingsRevision()) {
    locals.timezone = _settingsCache.timezone;
    locals.weekStart = _settingsCache.weekStart;
    locals.dateFormat = _settingsCache.dateFormat as DateFormat;
  } else if (databaseAvailable) {
    try {
      const settingsRevision = getSettingsRevision()
      const db = getPersistenceClient();
      const res = await db.execute("SELECT key, value FROM settings WHERE key IN ('timezone', 'week_start', 'date_format')");
      for (const row of res.rows) {
        let value: unknown = row.value
        if (typeof value === "string") {
          try { value = JSON.parse(value) } catch { /* legacy plain-text settings */ }
        }
        if (row.key === "timezone" && typeof value === "string") {
          try {
            new Intl.DateTimeFormat("en", { timeZone: value })
            locals.timezone = value
          } catch { /* retain the default for invalid stored zones */ }
        }
        if (row.key === "week_start" && (value === "monday" || value === "sunday" || value === "saturday")) locals.weekStart = value
        if (row.key === "date_format" && typeof value === "string" && ["relative", "absolute-iso", "absolute-eu", "absolute-us"].includes(value)) locals.dateFormat = value as DateFormat
      }
      _settingsCache = { timezone: locals.timezone, weekStart: locals.weekStart, dateFormat: locals.dateFormat };
      _settingsCacheExpiry = now + SETTINGS_CACHE_TTL_MS;
      _settingsCacheRevision = settingsRevision
    } catch {
      /* ignore db errors, defaults used */
    }
  }

  const principal = resolvedAgent ? `agent:${resolvedAgent.tokenId}` :
    locals.localAccount ? `local:${locals.localAccount.id}` : hassUserId ? `ha:${hassUserId}` : undefined
  const replayBodySignal = commentRoute && request.headers.has("idempotency-key") ? taskParticipantBodySignal(request) : undefined
  // Recheck the rendered account before processing mention writes or returning a durable receipt.
  const commentMentionWrite = commentRoute && (
    (method === "POST" && request.headers.has(commentAttemptHeader)) ||
    ((method === "POST" || method === "PATCH") && request.headers.has(commentMentionContextHeader))
  )
  const retryKey = privatePersonalRoute || commentMentionWrite ? undefined : await taskRetryKey(request, url, principal, replayBodySignal)
  if (retryKey instanceof Response && !commentRoute) return retryKey
  locals.taskRetryKey = typeof retryKey === "string" ? retryKey : undefined

  const securityHeaders = buildSecurityHeaders(behindIngress, import.meta.env.DEV);
  let response: Response
  if (retryKey instanceof Response) {
    response = retryKey
  } else if (retryKey && commentRoute && !await hasCurrentTaskParticipant(locals, request.signal, true)) {
    response = activeParticipantRequired()
  } else {
    // API callers parse JSON, so an error that would render the HTML error page answers with a problem document instead.
    const apiRoute = url.pathname.startsWith("/api/")
    try {
      if (isHealthCheck || url.pathname.startsWith("/_astro/")) {
        response = await next()
      } else {
        const availability = await getOrganizationAvailability({ locals, request })
        response = organizationRouteAvailable(url.pathname, availability, url.searchParams) &&
          (url.pathname === routePattern || organizationRouteAvailable(routePattern, availability, url.searchParams))
          ? await withOrganizationAvailability(availability, () =>
            retryKey ? replayTaskRequest(retryKey, next, locals.writeAbortSignal) : next())
          : apiProblem({ status: 404, detail: "This feature is unavailable.", extraHeaders: { "cache-control": "private, no-store" } })
        if (availability.needsVerification) response.headers.set("cache-control", "private, no-store")
      }
    } catch (error) {
      if (request.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        response = new Response(null, { status: 499 })
      } else {
        if (!apiRoute) throw error
        const errDetail = error instanceof Error
          ? (import.meta.env.DEV && error.message ? `${error.name}: ${error.message}` : error.name)
          : "unknown error"
        logger.log("error", {
          event: "http.unhandled_error",
          domain: "observability",
          component: "middleware",
          request_id: requestId,
          message: `${request.method} ${logPath} failed: ${errDetail}`,
        })
        response = apiProblem({ status: 500, detail: "The server could not finish this request. Try again.", traceId: requestId })
      }
    }
    if (apiRoute && response.status >= 400 && (response.headers.get("content-type") ?? "").includes("text/html")) {
      response = apiProblem({
        status: response.status,
        detail: response.status === 404 ? "No API endpoint matches this path." : "The server could not finish this request.",
        traceId: requestId,
      })
    }
  }

  // A request admitted while current must not return governed data after authority
  // changes or disappears during an asynchronous handler.
  if (databaseAvailable && !continuityRequestAllowed(url.pathname, routePattern) &&
      !await currentBoardGrantRevision(getPersistenceClient())) {
    response = apiProblem({ status: 503,
      detail: "Installation continuity is locked. Use the current operator checkpoint recovery procedure.",
      extraHeaders: { "cache-control": "private, no-store" } })
  }

  // Rewrite HTML paths when behind HA ingress
  if (ingressPath) {
    if (behindIngress && transport && (response.headers.get("content-type") ?? "").includes("text/html")) {
      transport.streamingIngressHtml = true
    }
    response = await rewriteIngressHtml(response, ingressPath, {
      wait: transport?.waitForHtmlDrain,
      signal: request.signal,
    })
    // Echo ingress path as response header so client-side JS can read it
    // without relying solely on window.__ingress_path injection.
    response.headers.set("x-ingress-path", ingressPath);
  }

  response = await admitBoardResponse(request, response,
    !continuityRequestAllowed(url.pathname, routePattern) &&
    (response.headers.get("content-type") ?? "").includes("text/html"))

  if (standalone) {
    response.headers.set("cache-control", "private, no-store")
    // A successful duration change atomically replaces the old browser ID.
    // The empty redirect carries the replacement cookie. The next GET checks it.
    const rotated = routePattern === "/auth/oidc/callback" && response.status === 303 &&
      response.headers.get("location") === "/settings#sign-in"
    if (locals.localAccount && !sessionRoute && !rotated && !await isLocalSessionActive(getPersistenceClient(), locals.localAccount)) {
      return browserProblem(401, "Sign in again.")
    }
    if (renewCookie && !response.headers.has("set-cookie") && !sessionRoute && !isApiRoute) {
      response.headers.append("set-cookie", browserCookie(standaloneOrigin().startsWith("https:"), renewCookie, "unlimited"))
    }
  }

  // Service-Worker-Allowed: let SW claim scope broader than its script path.
  // Required for ingress: SW at /api/hassio_ingress/{token}/sw.js needs to
  // control scope /api/hassio_ingress/{token}/. Without this header, browsers
  // restrict SW scope to the script's directory.
  response.headers.set("Service-Worker-Allowed", "/");

  // Inject security + observability headers on all responses
  for (const [key, value] of Object.entries(securityHeaders)) {
    response.headers.set(key, value);
  }
  if (standalone && identityRoute) response.headers.set("referrer-policy", "no-referrer")
  response.headers.set("x-request-id", requestId);
  response.headers.set("x-response-time", `${Date.now() - startTime}ms`);
  if (rateInfo) {
    applyRateLimitHeaders(response, rateInfo.remaining, rateInfo.resetAt);
    const elapsed = Date.now() - startTime;

    // ── Structured API request log (Grafana/Loki compatible) ──
    // Log all API requests for agent traceability and observability.
    // Only log at "info" level for non-health endpoints to avoid noise.
    const isHealth = url.pathname === "/api/health"
    if (!isHealth) {
      logger.log(elapsed > 1000 ? "warn" : "info", {
        event: elapsed > 1000 ? "http.slow_request" : "http.api_request",
        domain: "observability",
        component: "middleware",
        request_id: requestId,
        duration_ms: elapsed,
        ...(!privateLog ? { trace_id: locals.traceId, span_id: locals.spanId } : {}),
        message: `${request.method} ${logPath} → ${response.status} (${elapsed}ms)`,
        metadata: {
          method: request.method,
          path: logPath,
          status: response.status,
          latency_ms: elapsed,
          ...(!privateLog ? {
            automation_source: automationSource,
            ...(agentId ? { agent_id: agentId } : {}),
            ...(locals.hassUserId ? { ha_user_id: locals.hassUserId } : {}),
          } : {}),
        },
      })
    } else if (elapsed > 1000) {
      // Still log slow health checks
      logger.log("warn", {
        event: "http.slow_request",
        domain: "observability",
        component: "middleware",
        request_id: requestId,
        duration_ms: elapsed,
        message: `Slow health check: ${elapsed}ms`,
      })
    }
  }
  return response;
};
