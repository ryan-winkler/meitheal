import { randomBytes } from "node:crypto"
import { rm } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { canDisableBoardOwner, eligibleLocalBoardAccounts } from "../../apps/web/scripts/local-board-enrollment.mjs"
import {
  browserCookieName, checkEnrollmentCode, endBrowserSessions, issueBrowserSession, issueLocalInvite,
  issueLocalReset, pinLocalProvider, readBrowserSession, redeemLocalCode, redeemProviderCode, setLocalAccountDisabled, takeDestination,
  verifyLocalPassword, type BrowserAccount,
} from "../../apps/web/src/domains/auth"
import { NamedBoardRepository } from "../../apps/web/src/domains/tasks/persistence/named-board-repository"
import { admitBrowser } from "../../apps/web/src/lib/browser-admission"
import { currentSettingsAccess } from "../../apps/web/src/lib/current-settings-access"
import { boardSessionProof, currentBoardContext } from "../../apps/web/src/lib/named-board-request"
import { POST } from "../../apps/web/src/pages/api/auth/session"
import { ensureSchema, getPersistenceClient, resetPersistenceForTests } from "../helpers/persistence-fixture"
import { standaloneHousehold } from "../helpers/standalone-household"

const origin = "https://tasks.example.org"
const sessionRoute = "/api/auth/session"
const original = { ...process.env }
const password = () => randomBytes(24).toString("base64url")
let household: Awaited<ReturnType<typeof standaloneHousehold>>

test.beforeEach(async () => {
  household = await standaloneHousehold({ MEITHEAL_ORIGIN: origin })
  const { MEITHEAL_MODE, MEITHEAL_ORIGIN, MEITHEAL_DB_URL, MEITHEAL_BOARD_GRANT_PATH } = household.env
  Object.assign(process.env, { MEITHEAL_MODE, MEITHEAL_ORIGIN, MEITHEAL_DB_URL, MEITHEAL_BOARD_GRANT_PATH })
  await ensureSchema({ markerPath: MEITHEAL_BOARD_GRANT_PATH })
})

test.afterEach(async () => {
  resetPersistenceForTests()
  for (const key of ["MEITHEAL_MODE", "MEITHEAL_ORIGIN", "MEITHEAL_DB_URL", "MEITHEAL_BOARD_GRANT_PATH", "MEITHEAL_OIDC_ONLY"]) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
  if (household) await rm(household.folder, { recursive: true, force: true })
})

function visit(path: string, headers: Record<string, string> = {}, method = "GET") {
  return new Request(origin + path, { method, headers: { host: new URL(origin).host, origin, ...headers } })
}

async function signIn(person: Awaited<ReturnType<typeof redeemLocalCode>>) {
  const db = getPersistenceClient()
  const token = await issueBrowserSession(db, person, "365")
  const session = await readBrowserSession(db, token!)
  if (!session) throw new Error("Missing browser session")
  return { account: session.account, cookie: browserCookieName(true) + "=" + token }
}

async function people() {
  const db = getPersistenceClient()
  const owner = await redeemLocalCode(db, household.code, "alex", "Alex", household.password)
  const alex = await signIn(owner)
  const invite = await issueLocalInvite(db, owner.id, "sam", alex.account.sessionId)
  const secret = password()
  const member = await redeemLocalCode(db, invite.code, "sam", "Sam", secret)
  return { alex, sam: await signIn(member), member, secret }
}

test("a private return path stays on the server, follows the latest visit and works once", async () => {
  async function redirect(path: string, cookie = "") {
    const response = await admitBrowser(visit(path, { accept: "text/html", cookie }), path, path, false)
    if (!(response instanceof Response)) throw new Error("Expected sign-in")
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/sign-in")
    expect(response.headers.get("cache-control")).toBe("no-store")
    return response.headers.get("set-cookie")
  }
  const first = (await redirect("/boards/HOME"))!.split(";")[0]
  const latest = (await redirect("/tickets/HOME-42", first))!
  expect(latest).toContain("HttpOnly; SameSite=Lax; Secure")
  expect(latest).not.toContain("HOME")
  expect(takeDestination(visit(sessionRoute, { cookie: first }))).toBe("/boards")
  const request = visit(sessionRoute, { cookie: latest.split(";")[0] })
  expect(takeDestination(request)).toBe("/tickets/HOME-42")
  expect(takeDestination(request)).toBe("/boards")
  for (const path of ["/boards/home/extra", "/tickets/home?jump=elsewhere", "/settings"]) {
    expect(await redirect(path)).toBeNull()
  }
})

test("admission checks the address, current tab and role again before allowing changes", async () => {
  const { alex, sam } = await people()
  const read = (path: string, headers: Record<string, string>, agent = false) =>
    admitBrowser(visit(path, headers), path, path, agent)
  const write = (path: string, headers: Record<string, string>) =>
    admitBrowser(visit(path, headers, "POST"), path, path, false)
  const tab = { cookie: sam.cookie, "x-meitheal-browser": sam.account.sessionId }
  expect(await read("/api/tasks", { ...tab, host: "other.example.org" })).toMatchObject({ status: 403 })
  expect(await read("/api/tasks", tab, true)).toMatchObject({ status: 403 })
  expect(await read("/api/tasks", { cookie: sam.cookie + "; " + sam.cookie }, true)).toMatchObject({ status: 403 })
  expect(await read(sessionRoute, {}, true)).toMatchObject({ status: 403 })
  for (const route of ["/auth/ha/callback", "/auth/oidc/callback", "/auth/oidc/confirm"]) {
    expect(await read(route, {}, true)).toMatchObject({ status: 403 })
    expect(await read(route, tab)).toMatchObject({ account: sam.account })
    expect(await read(route, {})).toEqual({})
  }
  expect(await read("/api/tasks", { cookie: sam.cookie + "; " + sam.cookie })).toMatchObject({ status: 401 })
  expect(await write("/api/tasks", { ...tab, origin: "https://other.example.org" })).toMatchObject({ status: 403 })
  expect(await write("/api/tasks", { cookie: sam.cookie })).toMatchObject({ status: 403 })
  expect(await write("/api/tasks", { ...tab, cookie: alex.cookie })).toMatchObject({ status: 401 })
  expect(await write("/api/tasks", tab)).toMatchObject({ account: sam.account })
  expect(await write("/api/settings", tab)).toMatchObject({ status: 403 })
  expect(await read("/api/settings", tab)).toMatchObject({ account: sam.account })
  expect(await read("/api/backups", tab)).toMatchObject({ status: 403 })
  expect(await read("/api/backups", { cookie: alex.cookie })).toMatchObject({ account: alex.account })
  const settings = (localAccount: BrowserAccount, admin: boolean) =>
    currentSettingsAccess(visit("/settings"), { localAccount } as App.Locals, admin)
  expect(await settings(sam.account, false)).toEqual({ admin: false })
  expect(await settings(sam.account, true)).toMatchObject({ status: 403 })
  expect(await settings(alex.account, true)).toEqual({ admin: true })
})

async function submit(user: Awaited<ReturnType<typeof signIn>>, input: Record<string, string>) {
  const body = JSON.stringify(input)
  const request = new Request(origin + sessionRoute, {
    method: "POST", body, headers: {
      host: new URL(origin).host, origin, cookie: user.cookie, "x-meitheal-browser": user.account.sessionId,
      "content-type": "application/json", "content-length": String(Buffer.byteLength(body)),
    },
  })
  const admission = await admitBrowser(request, sessionRoute, sessionRoute, false)
  if (admission instanceof Response) return admission
  return POST({ request, locals: { localAccount: admission.account } } as Parameters<typeof POST>[0])
}

test("changing a password requires the current credential and invalidates every previous tab", async () => {
  const { sam, member, secret } = await people()
  const db = getPersistenceClient()
  const other = await signIn(member)
  const next = password()
  const change = (current: string, replacement: string) =>
    submit(sam, { action: "password", password: current, newPassword: replacement })
  expect((await change(password(), next)).status).toBe(400)
  expect((await change(secret, "short")).status).toBe(400)
  expect(await verifyLocalPassword(db, "sam", secret)).toMatchObject({ id: member.id })
  expect(await (await change(secret, next)).json()).toMatchObject({ signedOut: true })
  for (const previous of [other, sam]) {
    expect((await submit(previous, { action: "duration", duration: "unlimited", password: next })).status).toBe(401)
  }
  expect(await verifyLocalPassword(db, "sam", secret)).toBeNull()
  expect(await verifyLocalPassword(db, "sam", next)).toMatchObject({ id: member.id, isAdmin: false })
})

test("an expired session cannot renew itself or revoke a current browser", async () => {
  const { member, sam, secret } = await people()
  const db = getPersistenceClient()
  await db.execute({ sql: "UPDATE local_sessions SET expires_at = ? WHERE id = ?", args: [Date.now(), sam.account.sessionId] })
  const current = await signIn(member)
  expect(await endBrowserSessions(db, sam.account, "logout-all")).toBe(false)
  expect(await issueBrowserSession(db, member, "unlimited", sam.account.sessionId)).toBeNull()
  expect((await submit(sam, { action: "duration", duration: "unlimited", password: secret })).status).toBe(401)
  const rotated = await submit(current, { action: "duration", duration: "unlimited", password: secret })
  expect(rotated.status).toBe(200)
  expect(rotated.headers.get("set-cookie")).toContain("Max-Age=31536000")
  expect(await endBrowserSessions(db, current.account, "logout-all")).toBe(false)
})

test("a Board owner has no household administration rights and cannot be disabled until handoff", async () => {
  const { alex, sam, member, secret } = await people()
  const db = getPersistenceClient()
  const boards = new NamedBoardRepository(db)
  const context = (localAccount: BrowserAccount) => currentBoardContext({
    request: visit("/api/boards", { "x-meitheal-board-session": boardSessionProof(localAccount.id) }, "POST"),
    locals: { localAccount } as App.Locals,
  }, true)
  const owner = (await context(alex.account))!.actor
  const guest = (await context(sam.account))!.actor
  const roster = [alex.account.id, member.id]
  const grant = { role: "owner", denyCompletion: false, denyDeletion: false } as const
  expect((await boards.updateMember(owner, "household", member.id, grant, roster)).status).toBe("committed")
  expect((await boards.updateMember(owner, "household", alex.account.id, null, roster)).status).toBe("committed")
  expect((await submit(sam, { action: "invite", handle: "nic", password: secret })).status).toBe(403)
  const disable = (disabled: boolean) =>
    setLocalAccountDisabled(db, alex.account.id, member.id, disabled, alex.account.sessionId)
  await expect(disable(true)).rejects.toThrow("board_owner")
  expect((await boards.updateMember(guest, "household", alex.account.id, grant, roster)).status).toBe("committed")
  await disable(true)
  await disable(true)
  expect(await context(sam.account)).toBeNull()
  const reset = () => issueLocalReset(db, alex.account.id, member.id, alex.account.sessionId)
  await expect(reset()).rejects.toThrow("unavailable")
  await disable(false)
  const prior = await reset()
  const recovery = await reset()
  await expect(checkEnrollmentCode(db, prior.code, member.handle)).rejects.toThrow("invalid_code")
  // The stale roster still includes Sam, who cannot sign in until recovery ends.
  expect(await canDisableBoardOwner(db, alex.account.id)).toBe(false)
  const remaining = (await context(alex.account))!.actor
  expect(await boards.updateMember(remaining, "household", alex.account.id, null, roster)).toMatchObject({ result: "last-owner" })
  const recovered = await redeemLocalCode(db, recovery.code, member.handle, "Ignored", password())
  expect(recovered).toMatchObject({ id: member.id, displayName: "Sam", isAdmin: false })
  expect(await canDisableBoardOwner(db, alex.account.id)).toBe(true)
  const next = await signIn(recovered)
  expect(await boards.findAccess((await context(next.account))!.actor, "household")).toMatchObject({ role: "owner" })
  expect(await context(sam.account)).toBeNull()
})

test("a suspended provider cannot qualify as an independent method for a Board handoff", async () => {
  const { alex } = await people()
  const db = getPersistenceClient()
  const { id, sessionId } = alex.account
  const provider = { issuer: "https://id.example.org", clientId: "home", clientSecret: password() }
  const epoch = (await pinLocalProvider(db, provider))!
  const invite = await issueLocalInvite(db, id, "lee", sessionId)
  const grant = await checkEnrollmentCode(db, invite.code, "lee")
  const lee = await redeemProviderCode(db, { ...grant, displayName: "Lee" },
    { issuer: provider.issuer, epoch, subject: "Lee" })
  expect(await eligibleLocalBoardAccounts(db)).toContain(lee.id)
  await setLocalAccountDisabled(db, id, lee.id, true, sessionId)
  await setLocalAccountDisabled(db, id, lee.id, false, sessionId)
  expect(await eligibleLocalBoardAccounts(db)).not.toContain(lee.id)

  // A separate Home Assistant link does not replace the required issuer.
  await db.execute({
    sql: "INSERT INTO local_identities(issuer, subject, account_id, epoch, suspended) VALUES (?, ?, ?, ?, 0)",
    args: ["ha+https://ha.example.org", "a".repeat(32), lee.id, epoch],
  })
  expect(await eligibleLocalBoardAccounts(db)).not.toContain(lee.id)
  expect(await eligibleLocalBoardAccounts(db)).toContain(id)
  process.env.MEITHEAL_OIDC_ONLY = "true"
  expect(await eligibleLocalBoardAccounts(db)).toEqual([])
  await db.execute("UPDATE local_identity_provider SET issuer = 'https://new.example.org'")
  await expect(issueLocalReset(db, id, lee.id, sessionId)).rejects.toThrow("host_recovery")
})
