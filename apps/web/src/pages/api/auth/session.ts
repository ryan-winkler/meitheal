import type { APIRoute } from "astro"
import {
  type AdminCommand, type BrowserAccount, pairedHomeAssistant, providerOnly, listLocalAccounts,
  checkEnrollmentCode, confirmEnrollment, takeAdminCommand, takeDestination, beginHomeAssistant, beginOpenId, clearPendingIdentity, confirmOpenId, browserCookie, changeLocalPassword, endBrowserSessions, isLocalSessionActive, issueBrowserSession,
  issueLocalInvite, issueLocalReset, LocalAccountError, redeemLocalCode,
  setLocalAccountDisabled, setLocalAssignee, validDuration, verifyLocalPassword,
} from "@domains/auth"
import { getPersistenceClient } from "@domains/tasks"
import { browserProblem } from "@lib/browser-admission"
import { standaloneOrigin } from "../../../../scripts/installation-mode.mjs"

const failures = new Map<string, { count: number, until: number }>()
const invalidCredentials = "Check your handle and password."
const invalidHandle = "Use 3–32 letters, numbers or internal hyphens."
const messages = new Map(Object.entries({
  invalid_handle: invalidHandle,
  invalid_display_name: "Enter a display name.",
  invalid_password: "Use a password of 15 to 256 characters.",
  invalid_code: "Check your handle and code, or request a new code.",
  invalid_credentials: invalidCredentials,
  host_recovery: "Ask the host to recover this account.",
  handle_taken: "That handle is already in use.",
  last_admin: "Keep one administrator available.",
  assignee_changed: "Refresh the page and select an available person.",
  board_owner: "Transfer ownership of this person’s Boards first.",
  busy: "Please wait a moment and try again.",
}))

function adminVerb(action: AdminCommand["action"]) {
  switch (action) {
    case "invite": return "Invite"
    case "enable": return "Enable"
    case "disable": return "Disable"
    case "reset": return "Reset access for"
    case "assignee": return "Update assignment for"
  }
}

const expired = () => browserProblem(409, "This confirmation expired. Start again.")
const unavailable = () => browserProblem(503, "Could not connect to your sign-in provider. Try again later.")

async function administer(account: BrowserAccount, op: AdminCommand) {
  const db = getPersistenceClient()
  const { action, target, handle, previous, assignee } = op
  if (action === "assignee" && typeof previous === "string" && typeof assignee === "string") {
    await setLocalAssignee(db, account.id, account.sessionId, target, previous, assignee)
    return Response.json({ ok: true })
  }
  if (action === "invite") return Response.json(await issueLocalInvite(db, account.id, handle, account.sessionId))
  if (action === "reset") return Response.json(await issueLocalReset(db, account.id, target, account.sessionId))
  if (action === "disable" || action === "enable") {
    await setLocalAccountDisabled(db, account.id, target, action === "disable", account.sessionId)
    return Response.json({ ok: true })
  }
  return browserProblem(400, "Check the form.")
}

export const GET: APIRoute = ({ locals }) =>
  locals.localAccount ? Response.json({ ok: true }) : browserProblem(401, "Sign in again.")

export const POST: APIRoute = async ({ request, locals }) => {
  const account = locals.localAccount
  const size = Number(request.headers.get("content-length"))
  if (!Number.isInteger(size) || size < 2 || size > 8192 ||
      request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return browserProblem(400, "Send a short JSON request.")
  }
  const input = await request.json().catch(() => null)
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.values(input).some(value => typeof value !== "string")) return browserProblem(400, "Check the form.")
  const { action, duration, handle = "", password = "", target = "" } = input as Record<string, string>
  const secure = standaloneOrigin().startsWith("https:")
  const db = getPersistenceClient()
  const external = providerOnly() || account?.hasPassword === false
  const end = () => clearPendingIdentity(request,
    Response.json({ ok: true, signedOut: true }, { headers: { "set-cookie": browserCookie(secure) } }))
  if (account && (action === "logout" || action === "logout-all" || action === "logout-others")) {
    if (!await endBrowserSessions(db, account, action)) return browserProblem(401, "Sign in again.")
    return action === "logout-others" ? Response.json({ ok: true }) : end()
  }
  if (external && !account && action === "confirm-enroll") {
    let cookie
    try {
      cookie = await confirmEnrollment(db, request, input.confirmation)
    } catch (error) {
      if (!(error instanceof LocalAccountError)) throw error
      if (error.code === "identity_conflict") {
        return browserProblem(409, "This sign-in cannot be linked. Use the original provider account or ask your host to replace a lost sign-in.")
      }
      return browserProblem(400, messages.get(error.code) ?? "Check your code and start again.")
    }
    if (!cookie) return expired()
    return clearPendingIdentity(request, Response.json({ ok: true, destination: takeDestination(request) },
      { headers: { "set-cookie": cookie } }))
  }
  if (external && !account && action === "cancel-enroll") {
    return clearPendingIdentity(request, Response.json({ signedOut: true }))
  }
  if (account && action === "provider-duration" && validDuration(duration)) {
    return await beginOpenId(db, { action, sessionId: account.sessionId, duration }).catch(() => null) ?? unavailable()
  }
  if (external && ["login", "duration", "password", "link", "unlink", "confirm-link", "confirm-unlink"].includes(action)) {
    return browserProblem(403, "Use your sign-in provider.")
  }
  const expected = handle.trim().toLowerCase().replace(/^@/, "")
  if (!account && (action === "ha" || action === "oidc") && handle.trim() && !expected) {
    return browserProblem(400, invalidHandle)
  }
  if (!account && action === "ha" && validDuration(duration)) {
    return await beginHomeAssistant({ action, duration, expected }) ?? unavailable()
  }
  if (account && (action === "confirm-link-ha" || action === "confirm-unlink-ha" || action === "confirm-link" || action === "confirm-unlink" || action === "cancel-link")) {
    if (!await confirmOpenId(db, request, account, action, input.confirmation).catch(() => false)) return browserProblem(409, "This confirmation expired or is unavailable. Restart from Settings.")
    return action === "cancel-link" ? clearPendingIdentity(request, Response.json({ cancelled: true })) : end()
  }
  if (!account && action === "oidc" && validDuration(duration)) {
    if (input.automatic === "on" && !expected) return browserProblem(400, "Enter your handle for automatic sign-in.")
    return await beginOpenId(db, { action, duration, automatic: input.automatic === "on", expected }).catch(() => null) ??
      browserProblem(503, [
        "Provider unavailable.",
        !external && "Use your existing Meitheal password.",
        pairedHomeAssistant() && "You can use a linked Home Assistant login.",
        "If you cannot sign in, ask your host for recovery.",
      ].filter(Boolean).join(" "))
  }
  if (!account && action !== "login" && action !== "redeem") return browserProblem(401, "Sign in again.")
  if (account && (action === "login" || action === "redeem")) return browserProblem(409, "Sign out before switching accounts.")
  if ((!account || action === "duration") && !validDuration(duration)) return browserProblem(400, "Choose a session length.")
  const now = Date.now()
  for (const [key, bucket] of failures) if (bucket.until <= now) failures.delete(key)
  const key = account?.id ?? expected.slice(0, 32)
  const bucket = failures.get(key) ?? { count: 0, until: now + 60_000 }
  if (bucket.count >= 6 || failures.size >= 1000) return browserProblem(429, "Wait a minute before trying again.")
  bucket.count++
  failures.set(key, bucket)
  try {
    if (external && !account && action === "redeem" && validDuration(duration)) {
      const grant = await checkEnrollmentCode(db, input.code ?? "", handle)
      const displayName = grant.recovery ? grant.originalName : input.displayName?.trim()
      if (!displayName) return browserProblem(400, "Enter a display name for your new account.")
      return await beginOpenId(db, { action: "enroll", duration, grant: { ...grant, displayName } })
        .catch(() => null) ?? unavailable()
    }
    const admin = account?.isAdmin && (action === "invite" || action === "reset" || action === "enable" ||
      action === "disable" || action === "assignee")
    if (external && account && (action === "link-ha" || action === "unlink-ha")) {
      return await beginOpenId(db, { action: "verify-ha", operation: action, sessionId: account.sessionId })
        .catch(() => null) ?? unavailable()
    }
    if (external && account) {
      if (!account.isAdmin) return browserProblem(403, "Administrator access required.")
      if (action === "confirm-manage") {
        const op = takeAdminCommand(request, input.confirmation, account)
        if (!op) return expired()
        failures.delete(key)
        return clearPendingIdentity(request, await administer(account, op))
      }
      if (!admin) return browserProblem(400, "Check the form.")
      const person = action === "invite" ? handle.trim().replace(/^@/, "") :
        (await listLocalAccounts(db, account.id, account.sessionId)).find(p => p.id === target)?.handle
      if (!person) return browserProblem(400, "Check the handle.")
      const operation: AdminCommand = { action, target, handle, previous: input.previous, assignee: input.assignee }
      return await beginOpenId(db, { action: "manage", operation, sessionId: account.sessionId, title: adminVerb(action) + " @" + person + "?" })
        .catch(() => null) ?? unavailable()
    }
    if (account && action === "password") {
      await changeLocalPassword(db, account.id, password, input.newPassword ?? "", account.sessionId)
      failures.delete(key)
      return end()
    }
    const person = action === "redeem"
      ? await redeemLocalCode(db, input.code ?? "", handle, input.displayName ?? "", password)
      : await verifyLocalPassword(db, account?.handle ?? handle, password)
    if (!person || (account && person.id !== account.id)) return browserProblem(401, invalidCredentials)
    failures.delete(key)
    if ((!account || action === "duration") && validDuration(duration)) {
      const secret = await issueBrowserSession(db, person, duration, account?.sessionId)
      if (!secret) return browserProblem(401, "Sign in again.")
      return clearPendingIdentity(request, Response.json({ ok: true, destination: takeDestination(request) }, { headers: { "set-cookie": browserCookie(secure, secret, duration) } }))
    }
    if (account && (action === "link-ha" || action === "unlink-ha")) {
      return await beginHomeAssistant({ action, person, sessionId: account.sessionId }) ?? unavailable()
    }
    if (account && (action === "link" || action === "unlink")) {
      return await beginOpenId(db, { action, person, sessionId: account.sessionId }).catch(() => null) ??
        browserProblem(503, "Check the provider configuration and try again.")
    }
    if (!account?.isAdmin || !await isLocalSessionActive(db, account)) return browserProblem(403, "Administrator access required.")
    if (!admin) return browserProblem(400, "Check the form.")
    return await administer(account, { action, target, handle, previous: input.previous, assignee: input.assignee })
  } catch (error) {
    if (!(error instanceof LocalAccountError)) throw error
    return browserProblem(400, messages.get(error.code) ?? "That change is unavailable. Check your access and try again.")
  }
}
