import { randomBytes } from "node:crypto"
import type { Client } from "@libsql/client"
import * as oidc from "openid-client"
import { standaloneOrigin } from "../../../scripts/installation-mode.mjs"
import { takeDestination } from "./sign-in-destination"
import { browserCookie, issueBrowserSession, type BrowserAccount, type SessionDuration } from "./browser-sessions"
import type { LocalAccount } from "./local-accounts"
import { findLocalIdentity, linkLocalIdentity, pinLocalProvider, unlinkLocalIdentity } from "./local-identities"

type Proof = { person: LocalAccount & { authVersion: number }, sessionId: string }
type Intent = { action: "oidc", duration: SessionDuration, expected?: string } |
  ({ action: "link" | "unlink" } & Proof)
type Attempt = {
  consumed?: boolean, intent: Intent, expires: number, epoch: string, browser: string, state: string,
  nonce: string, verifier: string, config: oidc.Configuration
}
type Confirmation = Attempt & { confirmation: string, subject: string, label: string }
const attempts = new Map<string, Attempt>()
const confirmations = new Map<string, Confirmation>()
const cookie = "__Host-meitheal-flow"
const random = () => randomBytes(32).toString("base64url")
const redirectUri = () => standaloneOrigin() + "/auth/oidc/callback"
const lifetime = 300_000
const pinned = new WeakMap<Client, Promise<string | null>>()

export function localProvider() {
  const { MEITHEAL_OIDC_ISSUER: issuer, MEITHEAL_OIDC_CLIENT_ID: clientId, MEITHEAL_OIDC_CLIENT_SECRET: secret } = process.env
  if (!issuer || /[?#\s]/.test(issuer) || !clientId?.trim() || !secret?.trim() || !URL.canParse(issuer) || !standaloneOrigin().startsWith("https:")) return null
  const url = new URL(issuer)
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null
  return { issuer, clientId, label: process.env.MEITHEAL_OIDC_NAME?.trim().slice(0, 60) || "OpenID Connect" }
}

export function prepareProvider(db: Client) {
  let promise = pinned.get(db)
  if (!promise) {
    const provider = localProvider()
    promise = pinLocalProvider(db, provider ? { ...provider, clientSecret: process.env.MEITHEAL_OIDC_CLIENT_SECRET! } : null).catch(error => {
      pinned.delete(db)
      throw error
    })
    pinned.set(db, promise)
  }
  return promise
}

function browserFlow(request: Request) {
  const parts = request.headers.get("cookie")?.split(";").map(item => item.trim()).filter(item => item.startsWith(cookie + "="))
  return parts?.length === 1 ? parts[0]?.slice(cookie.length + 1) : undefined
}

function prune() {
  const now = Date.now()
  for (const map of [attempts, confirmations]) {
    for (const [id, entry] of map) if (entry.expires <= now) map.delete(id)
  }
}

export function clearPendingIdentity(request: Request, response: Response) {
  const browser = browserFlow(request)
  if (browser) {
    for (const [state, flow] of attempts) if (flow.browser === browser) attempts.delete(state)
    confirmations.delete(browser)
    response.headers.append("set-cookie", cookie + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0")
  }
  return response
}

export async function beginOpenId(db: Client, intent: Intent) {
  const expires = Date.now() + lifetime
  prune()
  const provider = localProvider()
  const epoch = await prepareProvider(db)
  if (!provider || !epoch || attempts.size + confirmations.size >= 128) return null
  const issuer = new URL(provider.issuer)
  const secret = process.env.MEITHEAL_OIDC_CLIENT_SECRET!
  const config = await oidc.discovery(issuer, provider.clientId, secret,
    process.env.MEITHEAL_OIDC_AUTH === "basic" ? oidc.ClientSecretBasic(secret) : oidc.ClientSecretPost(secret), {
      execute: [oidc.enableNonRepudiationChecks],
      timeout: 8,
      [oidc.customFetch]: (url, options) => {
        if (new URL(url).origin !== issuer.origin) throw new Error("Untrusted provider address")
        const { body, ...init } = options
        if (body && !(body instanceof URLSearchParams) && typeof body !== "string") throw new Error("Unsupported provider request")
        return fetch(url, { ...init, ...(body ? { body } : {}), redirect: "error" })
      },
    })
  const metadata = config.serverMetadata()
  if (metadata.issuer !== provider.issuer || !metadata.authorization_endpoint ||
      !metadata.token_endpoint || !metadata.jwks_uri ||
      [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri].some(endpoint => new URL(endpoint).origin !== issuer.origin) ||
      !metadata.code_challenge_methods_supported?.includes("S256")) return null
  const verifier = oidc.randomPKCECodeVerifier()
  const browser = random()
  const state = oidc.randomState()
  const nonce = oidc.randomNonce()
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri(), scope: "openid profile", state, nonce, code_challenge_method: "S256",
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    ...(intent.action !== "oidc" ? { prompt: "login", max_age: "0" } : intent.expected ? { prompt: "none" } : {}),
  })
  attempts.set(state, { intent, epoch, browser, state, nonce, verifier, config, expires })
  return Response.json({ authorize: url.href }, {
    headers: { "set-cookie": cookie + "=" + browser + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300" },
  })
}

export function signInRedirect(location: string, session?: string) {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" })
  headers.append("set-cookie", cookie + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0")
  if (session) headers.append("set-cookie", session)
  return new Response(null, { status: 303, headers })
}

export async function finishOpenId(db: Client, request: Request, account?: BrowserAccount) {
  prune()
  const params = new URL(request.url).searchParams
  const state = params.get("state")
  const flow = state && attempts.get(state)
  const browser = browserFlow(request)
  if (!flow || !browser || browser !== flow.browser || params.getAll("state").length !== 1) return null
  if (flow.consumed) return null
  flow.consumed = true
  const { intent, config, epoch, nonce, verifier } = flow
  if (intent.action === "oidc" ? !!account : account?.sessionId !== intent.sessionId) return null
  const callback = new URL(redirectUri())
  callback.search = params.toString()
  const result = await oidc.authorizationCodeGrant(config, callback, {
    expectedNonce: nonce, expectedState: flow.state, pkceCodeVerifier: verifier, idTokenExpected: true,
    ...(intent.action !== "oidc" ? { maxAge: 300 } : {}),
  })
  const claims = result.claims()
  if (!attempts.has(flow.state) || !claims?.sub || claims.sub.length > 255 || Date.now() >= flow.expires) return null
  if (intent.action === "oidc") {
    const person = await findLocalIdentity(db, { issuer: claims.iss, subject: claims.sub, epoch })
    if (!attempts.has(flow.state) || !person || (intent.expected && intent.expected !== person.handle)) return null
    const secret = await issueBrowserSession(db, person, intent.duration, undefined, Date.now(), flow.expires - lifetime)
    if (!attempts.delete(flow.state)) return null
    return secret ? signInRedirect(takeDestination(request), browserCookie(true, secret, intent.duration)) : null
  }
  if (!claims.auth_time || claims.auth_time * 1000 < flow.expires - lifetime - 5000) return null
  const label = typeof claims.preferred_username === "string" ? claims.preferred_username :
    typeof claims.name === "string" ? claims.name : claims.sub
  attempts.delete(flow.state)
  confirmations.set(browser, { ...flow, confirmation: random(), subject: claims.sub, label: label.slice(0, 120) })
  return new Response(null, { status: 303, headers: { location: "/auth/oidc/confirm", "cache-control": "no-store" } })
}

export function openIdConfirmation(request: Request, account: BrowserAccount) {
  prune()
  const browser = browserFlow(request)
  const pending = browser && confirmations.get(browser)
  if (!pending || pending.intent.action === "oidc" || pending.intent.sessionId !== account.sessionId) return null
  return pending
}

export async function confirmOpenId(db: Client, request: Request, account: BrowserAccount, action: string, confirmation: string) {
  const pending = openIdConfirmation(request, account)
  if (!pending || confirmation !== pending.confirmation) return false
  if (action === "cancel-link") {
    confirmations.delete(pending.browser)
    return true
  }
  if (pending.intent.action === "oidc" || action !== "confirm-" + pending.intent.action) return false
  confirmations.delete(pending.browser)
  const { person, sessionId } = pending.intent
  const apply = pending.intent.action === "link" ? linkLocalIdentity : unlinkLocalIdentity
  await apply(db, person, sessionId, {
    issuer: pending.config.serverMetadata().issuer, subject: pending.subject, epoch: pending.epoch,
  })
  return true
}
