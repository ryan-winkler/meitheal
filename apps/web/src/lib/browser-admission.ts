import { LocalAccountError, requestSignIn, prepareProvider, browserCredential, readBrowserSession, type BrowserAccount } from "@domains/auth"
import { getPersistenceClient } from "@domains/tasks"
import { getIngressTransport } from "../../scripts/ingress-transport.mjs"
import { standaloneOrigin } from "../../scripts/installation-mode.mjs"

export function browserProblem(status: number, detail: string) {
  return Response.json({ ok: false, detail }, { status, headers: { "cache-control": "private, no-store" } })
}

const memberApi = /^\/api\/(?:auth\/session|users$|custom-fields$|saved-filters$|boards|board-intake|tasks|comment-people|task-drafts|task-inactivity|task-pins|mention-inbox|lanes|search|sse|labels|features|settings|calendar|areas|projects|goals|routines|pillars(?:\/[^/]+(?:\/principles)?)?$|organization-labels|organization-features)(?:\/|$)/
const memberPage = /^\/(?:$|sign-in$|auth\/oidc\/confirm$|settings$|boards|activity|kanban|task|tasks|table|today|upcoming|timeline|calendar|tickets|t|new|pinned|inactivity|mention-inbox|planning|projects|areas|progress$|goals|routines|habits$|deferred|eisenhower|triage|manifest.webmanifest)(?:\/|$)/

type Admission = { account?: BrowserAccount, renewCookie?: string }

export async function admitBrowser(request: Request, path: string, route: string, agent: boolean): Promise<Admission | Response> {
  const origin = standaloneOrigin()
  const host = request.headers.get("host")?.toLowerCase()
  const tool = agent && getIngressTransport()?.peer === "127.0.0.1" &&
    host === "127.0.0.1:" + (process.env.PORT ?? (import.meta.env.DEV ? "4321" : "3000"))
  if (!tool && host !== new URL(origin).host) return browserProblem(403, "Use the configured Meitheal address.")
  const credential = browserCredential(request, origin.startsWith("https:"))
  const sessionRoute = route === "/api/auth/session"
  if (agent) {
    if (credential !== undefined || sessionRoute || route.startsWith("/auth/")) return browserProblem(403, "Use one sign-in method.")
    return {}
  }
  if (request.headers.has("authorization")) return browserProblem(403, "Use a browser session.")
  if (route === "/api/mcp" && path === route && !credential) {
    return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } })
  }
  const write = !["GET", "HEAD"].includes(request.method)
  if (write && request.headers.get("origin") !== origin) return browserProblem(403, "Open Meitheal at its configured address.")
  try {
    await prepareProvider(getPersistenceClient())
  } catch (error) {
    if (error instanceof LocalAccountError && error.code === "provider_missing") {
      return browserProblem(503, "Provider sign-in is unavailable. Ask the host to restore the provider settings.")
    }
    throw error
  }
  const active = await readBrowserSession(getPersistenceClient(), credential, Date.now(), !route.startsWith("/api/"))
  const expected = request.headers.get("x-meitheal-browser")
  if (expected !== null && expected !== active?.account.sessionId) return browserProblem(401, "The browser session changed.")
  if (active && write && !expected) return browserProblem(403, "Reload this page before making changes.")
  if ((route === "/auth/ha/callback" || route === "/auth/oidc/callback" || route === "/auth/oidc/confirm") && path === route && request.method === "GET") return active ? { account: active.account } : {}
  if (!active) {
    if ((route === "/sign-in" && path === route && !write) || (sessionRoute && path === route && request.method === "POST")) return {}
    if (write || path.startsWith("/api/") || !request.headers.get("accept")?.includes("text/html")) {
      return browserProblem(401, "Sign in to Meitheal.")
    }
    return requestSignIn(request, path)
  }
  if (!active.account.isAdmin) {
    const allowed = route.startsWith("/api/") ? memberApi : memberPage
    if (!allowed.test(route) || !allowed.test(path) ||
        (write && ["/api/features", "/api/users", "/api/settings", "/api/organization-labels", "/api/organization-features"].includes(route))) {
      return browserProblem(403, "This action needs an administrator.")
    }
  }
  return { account: active.account, ...(active.renew && credential ? { renewCookie: credential } : {}) }
}
