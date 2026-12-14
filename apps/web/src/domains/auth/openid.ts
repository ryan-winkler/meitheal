import { randomBytes } from "node:crypto"
import type { Client } from "@libsql/client"
import * as oidc from "openid-client"
import { configuredProvider, standaloneOrigin } from "../../../scripts/installation-mode.mjs"
import { exchangeHomeAssistant, pairedHomeAssistant } from "./home-assistant-proof"
import { takeDestination } from "./sign-in-destination"
import { browserCookie, issueBrowserSession, type BrowserAccount, type SessionDuration } from "./browser-sessions"
import { redeemProviderCode, type Enrollment, type LocalAccount } from "./local-accounts"
import { findLocalIdentity, linkLocalIdentity, pinLocalProvider, unlinkLocalIdentity } from "./local-identities"

type Proof = { person: LocalAccount & { authVersion: number }, sessionId: string }
export type AdminCommand = {
  action: "invite" | "reset" | "enable" | "disable" | "assignee"
  target: string, handle: string, previous?: string, assignee?: string
}
type Intent = { action: "oidc", duration: SessionDuration, expected?: string, automatic: boolean } |
  { action: "enroll", duration: SessionDuration, grant: Enrollment } |
  { action: "provider-duration", duration: SessionDuration, sessionId: string } |
  { action: "manage", operation: AdminCommand, title: string, sessionId: string } |
  { action: "verify-ha", operation: "link-ha" | "unlink-ha", sessionId: string } |
  ({ action: "link" | "unlink" } & Proof)
type HaIntent = { action: "ha", duration: SessionDuration, expected?: string } | ({ action: "link-ha" | "unlink-ha" } & Proof)
type Attempt = {
  consumed?: boolean, expires: number, epoch: string, browser: string, state: string,
  verifier: string, issuer: string
} & ({ intent: Intent, nonce: string, config: oidc.Configuration } | { intent: HaIntent, config: null })
type Confirmation = Attempt & { confirmation: string, subject: string, label: string, username?: string }
const attempts = new Map<string, Attempt>()
const confirmations = new Map<string, Confirmation>()
const cookie = "__Host-meitheal-flow"
const random = () => randomBytes(32).toString("base64url")
const redirectUri = () => standaloneOrigin() + "/auth/oidc/callback"
const lifetime = 300_000
const pinned = new WeakMap<Client, Promise<string | null>>()

export function localProvider() {
  return standaloneOrigin().startsWith("https:") ? configuredProvider() : null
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
  const automatic = intent.action === "oidc" && intent.automatic && intent.expected
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri(), scope: "openid profile", state, nonce, code_challenge_method: "S256",
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    ...(automatic ? { prompt: "none" } : { prompt: "login", max_age: "0" }),
  })
  return startFlow({ intent, epoch, browser, state, nonce, verifier, config, expires, issuer: provider.issuer }, url)
}

function startFlow(flow: Attempt, url: URL, redirect = false) {
  if (attempts.size + confirmations.size >= 128) return null
  const { browser, state } = flow
  attempts.set(state, flow)
  const headers = { "set-cookie": cookie + "=" + browser + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300" }
  if (redirect) return new Response(null, { status: 303, headers: { ...headers, location: url.href } })
  return Response.json({ authorize: url.href }, { headers })
}

export async function beginHomeAssistant(intent: HaIntent, expires = Date.now() + lifetime, redirect = false) {
  prune()
  const pair = pairedHomeAssistant()
  if (!pair || expires <= Date.now()) return null
  const state = oidc.randomState()
  const verifier = oidc.randomPKCECodeVerifier()
  const url = new URL("/auth/authorize", pair.origin)
  url.search = new URLSearchParams({
    response_type: "code", client_id: pair.clientId, redirect_uri: pair.clientId + "auth/ha/callback",
    code_challenge_method: "S256", code_challenge: await oidc.calculatePKCECodeChallenge(verifier), state,
  }).toString()
  return startFlow({ intent, epoch: pair.epoch, browser: random(), state, verifier, config: null, expires, issuer: pair.issuer }, url, redirect)
}

export async function finishHomeAssistant(db: Client, request: Request, account?: BrowserAccount) {
  prune()
  const params = new URL(request.url).searchParams
  const state = params.get("state")
  const flow = state && attempts.get(state)
  const browser = browserFlow(request)
  const pair = pairedHomeAssistant()
  if (!flow || flow.config !== null || !pair || flow.epoch !== pair.epoch || flow.issuer !== pair.issuer ||
      !browser || browser !== flow.browser || params.getAll("state").length !== 1 || flow.consumed) return null
  flow.consumed = true
  const { intent } = flow
  const code = params.get("code")
  if (!code || code.length > 512 || params.getAll("code").length !== 1 || params.has("error") ||
      ("sessionId" in intent ? account?.sessionId !== intent.sessionId : !!account)) return null
  const started = flow.expires - lifetime
  const receipt = await exchangeHomeAssistant(flow.epoch, code, flow.verifier, started)
  if (!receipt || !attempts.has(state) || Date.now() >= flow.expires) return null
  if (intent.action === "ha") {
    const person = await findLocalIdentity(db, { issuer: pair.issuer, subject: receipt.user_id, epoch: pair.epoch })
    if (!person || (intent.expected && intent.expected !== person.handle) || !attempts.has(state)) return null
    const secret = await issueBrowserSession(db, person, intent.duration, undefined, Date.now(), started)
    if (!attempts.delete(state)) return null
    return secret ? signInRedirect(takeDestination(request), browserCookie(true, secret, intent.duration)) : null
  }
  return showConfirmation(flow, receipt.user_id, receipt.name, receipt.username)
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
  if (flow.consumed || flow.config === null) return null
  flow.consumed = true
  const { intent, config, epoch, nonce, verifier } = flow
  if ("sessionId" in intent ? account?.sessionId !== intent.sessionId : !!account) return null
  const callback = new URL(redirectUri())
  callback.search = params.toString()
  const automatic = intent.action === "oidc" && intent.automatic && intent.expected
  const result = await oidc.authorizationCodeGrant(config, callback, {
    expectedNonce: nonce, expectedState: flow.state, pkceCodeVerifier: verifier, idTokenExpected: true,
    ...(automatic ? {} : { maxAge: 300 }),
  })
  const claims = result.claims()
  if (!attempts.has(flow.state) || !claims?.sub || claims.sub.length > 255 || Date.now() >= flow.expires) return null
  if (!automatic && (!claims.auth_time || claims.auth_time * 1000 < flow.expires - lifetime - 5000 ||
      claims.auth_time * 1000 > Date.now() + 5000)) return null
  if (intent.action === "oidc") {
    const person = await findLocalIdentity(db, { issuer: claims.iss, subject: claims.sub, epoch })
    if (!attempts.has(flow.state) || !person || (intent.expected && intent.expected !== person.handle)) return null
    const secret = await issueBrowserSession(db, person, intent.duration, undefined, Date.now(), flow.expires - lifetime)
    if (!attempts.delete(flow.state)) return null
    return secret ? signInRedirect(takeDestination(request), browserCookie(true, secret, intent.duration)) : null
  }
  if (intent.action === "provider-duration" || intent.action === "manage" || intent.action === "verify-ha") {
    const person = await findLocalIdentity(db, { issuer: claims.iss, subject: claims.sub, epoch })
    if (!account || !person || person.id !== account.id || !attempts.has(flow.state)) return null
    if (intent.action === "verify-ha") {
      attempts.delete(flow.state)
      return beginHomeAssistant({ action: intent.operation, person, sessionId: account.sessionId }, flow.expires, true)
    }
    if (intent.action === "provider-duration") {
      attempts.delete(flow.state)
      const secret = await issueBrowserSession(db, person, intent.duration, account.sessionId, Date.now(), flow.expires - lifetime)
      return secret ? signInRedirect("/settings#sign-in", browserCookie(true, secret, intent.duration)) : null
    }
    if (!person.isAdmin) return null
  }
  const label = typeof claims.preferred_username === "string" ? claims.preferred_username :
    typeof claims.name === "string" ? claims.name : claims.sub
  return showConfirmation(flow, claims.sub, label)
}

function showConfirmation(flow: Attempt, subject: string, label: string, username?: string) {
  attempts.delete(flow.state)
  confirmations.set(flow.browser, { ...flow, confirmation: random(), subject, label: label.slice(0, 255), ...(username ? { username } : {}) })
  return new Response(null, { status: 303, headers: { location: "/auth/oidc/confirm", "cache-control": "no-store" } })
}

export function openIdConfirmation(request: Request, account?: BrowserAccount) {
  prune()
  const browser = browserFlow(request)
  const pending = browser && confirmations.get(browser)
  if (!pending || pending.intent.action === "ha" || pending.intent.action === "verify-ha" || pending.intent.action === "oidc" || pending.intent.action === "provider-duration" ||
      ("sessionId" in pending.intent ? pending.intent.sessionId !== account?.sessionId : !!account)) return null
  return pending
}

function consumeConfirmation(request: Request, confirmation: string, account?: BrowserAccount) {
  const pending = openIdConfirmation(request, account)
  if (!pending || confirmation !== pending.confirmation) return null
  confirmations.delete(pending.browser)
  return pending
}

export async function confirmEnrollment(db: Client, request: Request, confirmation: string) {
  const pending = consumeConfirmation(request, confirmation)
  if (pending?.intent.action !== "enroll") return null
  const { grant, duration } = pending.intent
  const person = await redeemProviderCode(db, grant, {
    issuer: pending.issuer, subject: pending.subject, epoch: pending.epoch,
  })
  const secret = await issueBrowserSession(db, person, duration)
  return secret ? browserCookie(true, secret, duration) : null
}

export function takeAdminCommand(request: Request, confirmation: string, account: BrowserAccount) {
  const pending = consumeConfirmation(request, confirmation, account)
  return pending?.intent.action === "manage" ? pending.intent.operation : null
}

export async function confirmOpenId(db: Client, request: Request, account: BrowserAccount, action: string, confirmation: string) {
  const pending = consumeConfirmation(request, confirmation, account)
  if (!pending) return false
  if (action === "cancel-link") return true
  if (!("person" in pending.intent) || action !== "confirm-" + pending.intent.action) return false
  const { person, sessionId } = pending.intent
  const apply = pending.intent.action.startsWith("link") ? linkLocalIdentity : unlinkLocalIdentity
  await apply(db, person, sessionId, {
    issuer: pending.issuer, subject: pending.subject, epoch: pending.epoch,
  })
  return true
}
