import { createHash, randomBytes } from "node:crypto"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, test } from "@playwright/test"
import { openDatabaseForStartup } from "../../apps/web/scripts/database-client.mjs"
import { autoBackupDb } from "../../apps/web/scripts/startup-backup.mjs"
import {
  changeLocalPassword, checkEnrollmentCode, redeemProviderCode, issueLocalInvite, issueLocalReset, listLocalAccounts,
  redeemLocalCode, setLocalAccountDisabled, verifyLocalPassword,
} from "../../apps/web/src/domains/auth/local-accounts"
import {
  findLocalIdentity, linkLocalIdentity, listLocalIdentities, pinLocalProvider, unlinkLocalIdentity,
} from "../../apps/web/src/domains/auth/local-identities"
import { pairedHomeAssistant } from "../../apps/web/src/domains/auth/home-assistant-proof"
import { issueBrowserSession, readBrowserSession } from "../../apps/web/src/domains/auth/browser-sessions"
import { execFile } from "../helpers/isolated-process"

const cwd = fileURLToPath(new URL("../../apps/web/", import.meta.url))
const run = promisify(execFile)
const freshPassword = () => randomBytes(24).toString("base64url")
let directory: string
let env: NodeJS.ProcessEnv
let db: Awaited<ReturnType<typeof openDatabaseForStartup>>

async function host(...args: string[]) {
  const { stdout } = await run(process.execPath, ["scripts/local-account.mjs", ...args], { cwd, env })
  return stdout.trim()
}

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "meitheal-accounts-"))
  env = {
    ...process.env, MEITHEAL_MODE: "standalone", MEITHEAL_ORIGIN: "http://127.0.0.1:3100",
    MEITHEAL_DB_URL: "file:" + join(directory, "test.db"), MEITHEAL_BOARD_GRANT_PATH: join(directory, "marker"),
    SUPERVISOR_TOKEN: "",
  }
  await run(process.execPath, ["scripts/migrate.mjs"], { cwd, env })
  db = await openDatabaseForStartup(env.MEITHEAL_DB_URL!, { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
})

test.afterEach(async () => {
  db?.close()
  await rm(directory, { recursive: true, force: true })
})

async function setup() {
  const password = freshPassword()
  const code = await host("setup", "alex", "--adopt-operator-boards")
  const owner = await redeemLocalCode(db, code, "@Alex", "Alex Murphy", password)
  const secret = await issueBrowserSession(db, owner, "unlimited")
  const session = await readBrowserSession(db, secret!)
  return { owner, secret, password, sid: session!.account.sessionId }
}

test("only host-approved setup can adopt the existing operator and concurrent redemption wins once", async () => {
  await expect(host("setup", "alex")).rejects.toThrow()
  const expired = await host("setup", "a-person", "--adopt-operator-boards")
  const code = await host("setup", "alex", "--adopt-operator-boards")
  const password = freshPassword()
  const redeem = (key = code, handle = "alex", pw = password) => redeemLocalCode(db, key, handle, "Alex", pw)
  await expect(redeem(expired, "a-person")).rejects.toThrow("invalid_code")
  await expect(redeem(code, "other")).rejects.toThrow("invalid_code")
  await expect(redeem(code, "Kim")).rejects.toThrow("invalid_handle")
  await expect(redeemLocalCode(db, code, "alex", "  ", password)).rejects.toThrow("invalid_display_name")
  await expect(redeem(code, "alex", "🧭".repeat(14))).rejects.toThrow("invalid_password")
  const attempts = await Promise.allSettled([redeem(), redeem()])
  expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1)
  await expect(redeem()).rejects.toThrow("invalid_code")
  await expect(host("setup", "sam", "--adopt-operator-boards")).rejects.toThrow()
  const owner = await verifyLocalPassword(db, "@ALEX", password)
  const operator = await db.execute("SELECT value FROM app_settings WHERE key = 'local_operator_identity'")
  expect(owner).toMatchObject({ isAdmin: true, id: operator.rows[0]!.value })
  expect(await verifyLocalPassword(db, "alex", freshPassword())).toBeNull()
  const raw = await db.execute("SELECT password_hash FROM local_accounts")
  expect(raw.rows[0]!.password_hash).toMatch(/^scrypt-v1:/)
  expect((await db.execute("SELECT * FROM local_codes")).rows).toHaveLength(0)
})

test("invitations, reset and disablement recheck administrator access and retire earlier credentials", async () => {
  const { owner, sid } = await setup()
  const invite = () => issueLocalInvite(db, owner.id, "@sam", sid)
  const stale = await invite()
  await db.execute("UPDATE local_codes SET expires_at = 0")
  await expect(redeemLocalCode(db, stale.code, "sam", "Sam", freshPassword())).rejects.toThrow("invalid_code")
  const { code } = await invite()
  const pw = freshPassword()
  const sam = await redeemLocalCode(db, code, "sam", "Sam", pw)
  expect(sam.isAdmin).toBe(false)
  const token = await issueBrowserSession(db, sam, "365")
  const session = await readBrowserSession(db, token!)
  await expect(issueLocalInvite(db, sam.id, "bob", session!.account.sessionId)).rejects.toThrow("forbidden")
  await expect(listLocalAccounts(db, owner.id, session!.account.sessionId)).rejects.toThrow("forbidden")
  expect(await listLocalAccounts(db, owner.id, sid)).toHaveLength(2)
  await expect(setLocalAccountDisabled(db, owner.id, owner.id, true, sid)).rejects.toThrow("last_admin")
  await expect(issueLocalReset(db, owner.id, owner.id, sid)).rejects.toThrow("last_admin")
  await setLocalAccountDisabled(db, owner.id, sam.id, true, sid)
  await expect(invite()).rejects.toThrow("handle_taken")
  expect(await verifyLocalPassword(db, "sam", pw)).toBeNull()
  expect(await readBrowserSession(db, token!)).toBeNull()
  await setLocalAccountDisabled(db, owner.id, sam.id, false, sid)
  expect(await issueBrowserSession(db, sam, "365")).toBeNull()
  const reset = await issueLocalReset(db, owner.id, sam.id, sid)
  expect(await verifyLocalPassword(db, "sam", pw)).toBeNull()
  const restored = await redeemLocalCode(db, reset.code, "sam", "New identity", freshPassword())
  expect(restored).toMatchObject({ id: sam.id, displayName: "Sam" })
  await expect(redeemLocalCode(db, reset.code, "sam", "Sam", pw)).rejects.toThrow("invalid_code")
})

test("password changes and host recovery revoke every affected browser and outstanding invitation", async () => {
  const { owner, secret, sid, password } = await setup()
  const second = await issueBrowserSession(db, owner, "365")
  const invitation = await issueLocalInvite(db, owner.id, "sam", sid)
  const replacement = freshPassword()
  await changeLocalPassword(db, owner.id, password, replacement, sid)
  expect(await readBrowserSession(db, secret!)).toBeNull()
  expect(await readBrowserSession(db, second!)).toBeNull()
  await expect(redeemLocalCode(db, invitation.code, "sam", "Sam", password)).rejects.toThrow("invalid_code")
  await expect(issueLocalInvite(db, owner.id, "bob", sid)).rejects.toThrow("forbidden")
  expect(await issueBrowserSession(db, owner, "1")).toBeNull()
  const verified = await verifyLocalPassword(db, "alex", replacement)
  const third = await issueBrowserSession(db, verified!, "unlimited")
  const recovery = await host("recover", "alex")
  expect(await readBrowserSession(db, third!)).toBeNull()
  expect(await verifyLocalPassword(db, "alex", replacement)).toBeNull()
  expect(await redeemLocalCode(db, recovery, "alex", "", freshPassword())).toMatchObject({ id: owner.id })
})

test("a startup snapshot requires fresh host proof and keeps current sign-in on the original volume", async () => {
  const { owner, secret, sid, password } = await setup()
  const invite = await issueLocalInvite(db, owner.id, "sam", sid)
  await autoBackupDb(db)
  expect(await readBrowserSession(db, secret!)).toBeTruthy()
  const [backup] = await readdir(join(directory, "backups"))
  env.MEITHEAL_DB_URL = "file:" + join(directory, "backups", backup!)
  db.close()
  db = await openDatabaseForStartup(env.MEITHEAL_DB_URL, { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
  expect(await readBrowserSession(db, secret!)).toBeNull()
  expect(await verifyLocalPassword(db, "alex", password)).toBeNull()
  await expect(redeemLocalCode(db, invite.code, "sam", "Sam", password)).rejects.toThrow("invalid_code")
  const code = await host("recover", "alex")
  const fresh = await redeemLocalCode(db, code, "alex", "", freshPassword())
  expect(fresh).toMatchObject({ id: owner.id, isAdmin: true })
  const renewed = await issueBrowserSession(db, fresh, "unlimited")
  await host("lock-restored", "--invalidate-logins")
  expect(await readBrowserSession(db, renewed!)).toBeNull()
})

test("upgrading a schema 29 operator requires confirmation and leaves the original Board owner intact", async () => {
  const prior = await db.execute("SELECT value FROM app_settings WHERE key = 'local_operator_identity'")
  await db.batch([
    "DROP TABLE local_identities", "DROP TABLE local_identity_provider",
    "DROP TABLE local_assignees", "DROP TABLE local_account_events", "DROP TABLE local_sessions",
    "DROP TABLE local_codes", "DROP TABLE local_accounts", "DROP TABLE auth_installation",
    "DELETE FROM __meitheal_migrations WHERE name = '0020_local_accounts.mjs'",
    "UPDATE app_settings SET value='29' WHERE key='schema_version'",
  ])
  db.close()
  delete env.MEITHEAL_CONFIRM_LOCAL_OWNER
  const migrate = () => run(process.execPath, ["scripts/migrate.mjs"], { cwd, env })
  await expect(migrate()).rejects.toThrow("Verify the existing local operator")
  env.MEITHEAL_CONFIRM_LOCAL_OWNER = "true"
  await migrate()
  delete env.MEITHEAL_CONFIRM_LOCAL_OWNER
  await migrate()
  db = await openDatabaseForStartup(env.MEITHEAL_DB_URL!, { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
  expect((await db.execute("PRAGMA foreign_key_check")).rows).toHaveLength(0)
  expect((await db.execute("SELECT * FROM local_accounts")).rows).toHaveLength(0)
  const { owner } = await setup()
  expect(owner.id).toBe(prior.rows[0]!.value)
  env.MEITHEAL_ORIGIN = "https://different.example.org"
  await expect(host("recover", "alex")).rejects.toThrow("Installation identity changed")
})

const provider = { issuer: "https://id.example.org", clientId: "household", clientSecret: freshPassword() }

async function browser(person: NonNullable<Awaited<ReturnType<typeof verifyLocalPassword>>>) {
  const credential = await issueBrowserSession(db, person, "unlimited")
  const session = await readBrowserSession(db, credential!)
  return session!.account.sessionId
}

test("a proven identity belongs to one account and only its owner can unlink it with fresh proofs", async () => {
  const { owner, secret, sid } = await setup()
  const invitation = await issueLocalInvite(db, owner.id, "sam", sid)
  const sam = await redeemLocalCode(db, invitation.code, "sam", "Alex Murphy", freshPassword())
  const otherSession = await browser(sam)
  const epoch = (await pinLocalProvider(db, provider))!
  const identity = { issuer: provider.issuer, subject: "Example-SUB", epoch }
  expect(await findLocalIdentity(db, identity)).toBeNull()
  await expect(linkLocalIdentity(db, owner, otherSession, identity)).rejects.toThrow("forbidden")
  await expect(linkLocalIdentity(db, owner, sid, { ...identity, subject: "X".repeat(256) })).rejects.toThrow("identity_conflict")
  await linkLocalIdentity(db, owner, sid, identity)
  expect(await readBrowserSession(db, secret!)).toBeNull()
  expect(await issueBrowserSession(db, owner, "365")).toBeNull()
  const linked = await findLocalIdentity(db, identity)
  expect(linked).toMatchObject({ id: owner.id })
  expect(await findLocalIdentity(db, { ...identity, subject: identity.subject.toLowerCase() })).toBeNull()
  expect(await findLocalIdentity(db, { ...identity, issuer: provider.issuer + "/" })).toBeNull()
  await expect(linkLocalIdentity(db, sam, otherSession, identity)).rejects.toThrow("identity_conflict")
  const current = await browser(linked!)
  await expect(linkLocalIdentity(db, linked!, current, { ...identity, subject: "Sam" })).rejects.toThrow("identity_conflict")
  expect(await listLocalIdentities(db, owner.id, current)).toEqual([{ issuer: provider.issuer, suspended: false }])
  await expect(unlinkLocalIdentity(db, sam, otherSession, identity)).rejects.toThrow("identity_conflict")
  await expect(unlinkLocalIdentity(db, owner, current, identity)).rejects.toThrow("forbidden")
  await unlinkLocalIdentity(db, linked!, current, identity)
  expect(await findLocalIdentity(db, identity)).toBeNull()
  expect(await issueBrowserSession(db, linked!, "365")).toBeNull()
})

test("replacing or removing the provider invalidates existing sessions and pending callbacks across reinstatement", async () => {
  const { owner, sid, password } = await setup()
  const epoch = (await pinLocalProvider(db, provider))!
  const identity = { issuer: provider.issuer, subject: "Subject", epoch }
  await linkLocalIdentity(db, owner, sid, identity)
  const prior = await findLocalIdentity(db, identity)
  const credential = await issueBrowserSession(db, prior!, "unlimited")
  expect(await pinLocalProvider(db, provider)).toBe(epoch)
  const stored = JSON.stringify((await db.execute("SELECT * FROM local_identity_provider")).rows)
  expect(stored.includes(provider.clientSecret)).toBe(false)
  expect(stored.includes(provider.clientId)).toBe(false)
  expect(await findLocalIdentity(db, identity)).toBeTruthy()
  await pinLocalProvider(db, { ...provider, clientId: "replacement" })
  expect(await readBrowserSession(db, credential!)).toBeNull()
  const next = (await pinLocalProvider(db, provider))!
  expect(next).not.toBe(epoch)
  expect(await findLocalIdentity(db, identity)).toBeNull()
  expect(await findLocalIdentity(db, { ...identity, epoch: next })).toBeNull()
  const fresh = await verifyLocalPassword(db, "alex", password)
  const current = await browser(fresh!)
  await expect(linkLocalIdentity(db, fresh!, current, identity)).rejects.toThrow("provider_changed")
  await linkLocalIdentity(db, fresh!, current, { ...identity, epoch: next })
  expect(await findLocalIdentity(db, { ...identity, epoch: next })).toBeTruthy()
  await pinLocalProvider(db, { ...provider, clientSecret: freshPassword() })
  expect(await findLocalIdentity(db, { ...identity, epoch: next })).toBeNull()
  await pinLocalProvider(db, null)
  const restored = await pinLocalProvider(db, provider)
  expect(await findLocalIdentity(db, { ...identity, epoch: restored! })).toBeNull()
})

test("an account reset, disablement and restore all suspend provider sign-in until renewed proof", async () => {
  const { owner, sid } = await setup()
  const invitation = await issueLocalInvite(db, owner.id, "sam", sid)
  const password = freshPassword()
  const sam = await redeemLocalCode(db, invitation.code, "sam", "Sam", password)
  const identity = { issuer: provider.issuer, subject: "Sam", epoch: (await pinLocalProvider(db, provider))! }
  await linkLocalIdentity(db, sam, await browser(sam), identity)
  await setLocalAccountDisabled(db, owner.id, sam.id, true, sid)
  await setLocalAccountDisabled(db, owner.id, sam.id, false, sid)
  expect(await findLocalIdentity(db, identity)).toBeNull()
  const enabled = await verifyLocalPassword(db, "sam", password)
  await linkLocalIdentity(db, enabled!, await browser(enabled!), identity)
  const reset = await issueLocalReset(db, owner.id, sam.id, sid)
  const recovered = await redeemLocalCode(db, reset.code, "sam", "Sam", freshPassword())
  expect(await findLocalIdentity(db, identity)).toBeNull()
  await linkLocalIdentity(db, recovered, await browser(recovered), identity)
  await host("lock-restored", "--invalidate-logins")
  const code = await host("recover", "sam")
  const fresh = await redeemLocalCode(db, code, "sam", "Sam", freshPassword())
  const epoch = await pinLocalProvider(db, provider)
  expect(await listLocalIdentities(db, sam.id, await browser(fresh))).toEqual([{ issuer: provider.issuer, suspended: true }])
  expect(await findLocalIdentity(db, { ...identity, epoch: epoch! })).toBeNull()
})

test("host retirement reserves the lost login and requires fresh proofs for a replacement at the same issuer", async () => {
  const { owner, sid } = await setup()
  const invitation = await issueLocalInvite(db, owner.id, "sam", sid)
  const sam = await redeemLocalCode(db, invitation.code, "sam", "Sam", freshPassword())
  const epoch = (await pinLocalProvider(db, provider))!
  const before = await host("check-retirements")
  await autoBackupDb(db)
  const [backup] = await readdir(join(directory, "backups"))
  const original = { issuer: provider.issuer, subject: "lost", epoch }
  const replacement = { ...original, subject: "replacement" }
  const retire = (issuer = provider.issuer) => host("retire-link", "sam", "--issuer=" + issuer)
  await linkLocalIdentity(db, sam, await browser(sam), original)
  await expect(retire()).rejects.toThrow("suspended sign-in")
  const recovery = await host("recover", "sam")
  await expect(retire()).rejects.toThrow("Complete recovery")
  const password = freshPassword()
  const recovered = await redeemLocalCode(db, recovery, "sam", "Sam", password)
  const pending = await browser(recovered)
  await expect(retire(provider.issuer + "/")).rejects.toThrow("suspended sign-in")
  await expect(linkLocalIdentity(db, recovered, pending, replacement)).rejects.toThrow("identity_conflict")
  await retire()
  await expect(retire()).rejects.toThrow("suspended sign-in")
  expect((await db.execute("SELECT handle FROM local_account_events WHERE action = 'identity_retired'")).rows).toEqual([{ handle: "sam" }])
  await expect(linkLocalIdentity(db, recovered, pending, replacement)).rejects.toThrow("forbidden")
  await expect(linkLocalIdentity(db, owner, sid, original)).rejects.toThrow("identity_conflict")
  const fresh = await verifyLocalPassword(db, "sam", password)
  const current = await browser(fresh!)
  await expect(linkLocalIdentity(db, fresh!, current, original)).rejects.toThrow("identity_conflict")
  await linkLocalIdentity(db, fresh!, current, replacement)
  expect(await findLocalIdentity(db, original)).toBeNull()
  expect(await findLocalIdentity(db, replacement)).toMatchObject({ id: sam.id })
  const digest = await host("check-retirements")
  expect(digest).toMatch(/^[a-f0-9]{64}$/)
  expect(digest).not.toBe(before)
  expect(await host("check-retirements", digest)).toBe(digest)
  env.MEITHEAL_DB_URL = "file:" + join(directory, "backups", backup!)
  expect(await host("check-retirements")).toBe(before)
  await expect(host("check-retirements", digest)).rejects.toThrow("Retired logins differ")
  await expect(host("check-retirements", "")).rejects.toThrow("Use check-retirements")
})

test("only the first administrator adopts existing operator reactions", async () => {
  await db.execute("INSERT INTO tasks (id,title,status,idempotency_key,request_id,created_at,updated_at) VALUES ('old','Before setup','active','old','old',1,1)")
  await db.execute("INSERT INTO task_reactions (task_id,owner_key,content,author) VALUES ('old','local:standalone','👍','Operator'),('old','automation','👍','Automation')")
  const { owner, sid } = await setup()
  const invite = await issueLocalInvite(db, owner.id, "sam", sid)
  await redeemLocalCode(db, invite.code, "sam", "Sam", freshPassword())
  const rows = await db.execute("SELECT owner_key FROM task_reactions ORDER BY id")
  expect(rows.rows.map(row => row.owner_key)).toEqual([
    createHash("sha256").update("comment-owner:local:" + owner.id).digest("hex"), "automation",
  ])
})

test("switching provider policy preserves proven links but retires sessions and pending proofs permanently", async () => {
  const { owner, sid } = await setup()
  const otherInvite = await issueLocalInvite(db, owner.id, "other", sid)
  const otherPassword = freshPassword()
  const other = await redeemLocalCode(db, otherInvite.code, "other", "Other", otherPassword)
  expect(JSON.parse(await host("review"))).toEqual([
    { handle: "alex", disabled: 0, password_retained: 1 },
    { handle: "other", disabled: 0, password_retained: 1 },
  ])
  const epoch = (await pinLocalProvider(db, provider, false))!
  const identity = { issuer: provider.issuer, subject: "Alex", epoch }
  await linkLocalIdentity(db, owner, sid, identity)
  const prior = (await findLocalIdentity(db, identity))!
  const first = await issueBrowserSession(db, prior, "unlimited")
  const before = (await readBrowserSession(db, first!))!
  const invite = await issueLocalInvite(db, owner.id, "sam", before.account.sessionId)
  const only = (await pinLocalProvider(db, provider, true))!
  expect(only).not.toBe(epoch)
  await expect(checkEnrollmentCode(db, invite.code, "sam")).rejects.toThrow("invalid_code")
  await expect(pinLocalProvider(db, null, false)).rejects.toThrow("provider_missing")
  expect(await findLocalIdentity(db, identity)).toBeNull()
  expect(await issueBrowserSession(db, prior, "365")).toBeNull()
  const linked = (await findLocalIdentity(db, { ...identity, epoch: only }))!
  expect(linked.id).toBe(owner.id)
  const second = await issueBrowserSession(db, linked, "365")
  expect(await pinLocalProvider(db, provider, true)).toBe(only)
  expect(await readBrowserSession(db, second!)).toBeTruthy()
  const both = (await pinLocalProvider(db, provider, false))!
  expect(await readBrowserSession(db, first!)).toBeNull()
  expect(await readBrowserSession(db, second!)).toBeNull()
  expect(await findLocalIdentity(db, { ...identity, epoch: both })).toMatchObject({ id: owner.id })
  const retained = (await verifyLocalPassword(db, "other", otherPassword))!
  expect(retained.id).toBe(other.id)
  await pinLocalProvider(db, provider, true)
  const lost = { ...env, MEITHEAL_OIDC_ONLY: "false" }
  await run(process.execPath, ["scripts/migrate.mjs"], { cwd, env: lost })
  env = lost
  await host("recover", "other")
  expect(await verifyLocalPassword(db, "other", otherPassword)).toBeNull()
  expect(JSON.parse(await host("review"))[1].password_retained).toBe(0)
})

test("only the host can replace a lost provider login during recovery and the old subject stays reserved", async () => {
  env.MEITHEAL_OIDC_ISSUER = provider.issuer
  env.MEITHEAL_OIDC_CLIENT_ID = provider.clientId
  env.MEITHEAL_OIDC_CLIENT_SECRET = provider.clientSecret
  env.MEITHEAL_ORIGIN = "https://tasks.example.org"
  env.MEITHEAL_DB_URL = "file:" + join(directory, "provider.db")
  env.MEITHEAL_BOARD_GRANT_PATH = join(directory, "provider-marker")
  db.close()
  await run(process.execPath, ["scripts/migrate.mjs"], { cwd, env })
  db = await openDatabaseForStartup(env.MEITHEAL_DB_URL, { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
  const setupCode = await host("setup", "alex", "--adopt-operator-boards")
  const setupGrant = await checkEnrollmentCode(db, setupCode, "alex")
  const identity = { issuer: provider.issuer, subject: "Old", epoch: (await pinLocalProvider(db, provider, true))! }
  const owner = await redeemProviderCode(db, { ...setupGrant, displayName: "Alex" }, identity)
  const replace = () => host("replace-link", "alex", "--issuer=" + provider.issuer)
  await expect(replace()).rejects.toThrow("Run recover first")
  const redeem = async (code: string, subject: string) => {
    const grant = await checkEnrollmentCode(db, code, "alex")
    return redeemProviderCode(db, { ...grant, displayName: "Alex" }, { ...identity, subject })
  }
  const initial = await host("recover", "alex")
  await expect(redeem(initial, "New")).rejects.toThrow("identity_conflict")
  const replacement = await replace()
  await expect(redeem(initial, "New")).rejects.toThrow("invalid_code")
  await expect(redeem(replacement, "Old")).rejects.toThrow("identity_conflict")
  expect(await redeem(replacement, "New")).toMatchObject({ id: owner.id })
  expect(await findLocalIdentity(db, identity)).toBeNull()
  expect(await findLocalIdentity(db, { ...identity, subject: "New" })).toMatchObject({ id: owner.id })
  await expect(redeem(replacement, "New")).rejects.toThrow("invalid_code")
  const original = process.env
  try {
    process.env = { ...env, MEITHEAL_HA_AUTH_ORIGIN: "https://home.example.org", MEITHEAL_HA_PAIRING_KEY: randomBytes(32).toString("hex") }
    const pair = pairedHomeAssistant()!
    const ha = { issuer: pair.issuer, subject: randomBytes(16).toString("hex"), epoch: pair.epoch }
    const current = (await findLocalIdentity(db, { ...identity, subject: "New" }))!
    await linkLocalIdentity(db, current, await browser(current), ha)
    await host("recover", "alex")
    const code = await host("replace-link", "alex", "--issuer=" + pair.issuer)
    const recovered = await redeem(code, "New")
    const currentId = await browser(recovered)
    await expect(linkLocalIdentity(db, recovered, currentId, ha)).rejects.toThrow("identity_conflict")
    await linkLocalIdentity(db, recovered, currentId, { ...ha, subject: randomBytes(16).toString("hex") })
    const pending = await host("recover", "alex")
    await pinLocalProvider(db, { ...provider, clientId: "replacement" }, true)
    await expect(checkEnrollmentCode(db, pending, "alex")).rejects.toThrow("invalid_code")
  } finally { process.env = original }
})

test("an HA identity survives a restart but never a pairing key change or rollback", async () => {
  const { owner, secret, sid, password } = await setup()
  const key = randomBytes(32).toString("hex")
  const original = process.env
  try {
    process.env = { ...original, MEITHEAL_ORIGIN: "https://tasks.example.org", MEITHEAL_HA_PAIRING_KEY: key }
    for (const address of ["http://ha.example.org", "https://tasks.example.org:8123", "https://ha.example.org/path"]) {
      process.env.MEITHEAL_HA_AUTH_ORIGIN = address
      expect(pairedHomeAssistant()).toBeNull()
    }
    process.env.MEITHEAL_HA_AUTH_ORIGIN = "https://ha.example.org"
    const pair = pairedHomeAssistant()!
    const identity = { issuer: pair.issuer, epoch: pair.epoch, subject: randomBytes(16).toString("hex") }
    await pinLocalProvider(db, null)
    await linkLocalIdentity(db, owner, sid, identity)
    expect(await readBrowserSession(db, secret!)).toBeNull()
    await pinLocalProvider(db, null)
    const account = (await findLocalIdentity(db, identity))!
    expect(account.id).toBe(owner.id)
    const cookie = (await issueBrowserSession(db, account, "unlimited"))!
    const current = (await readBrowserSession(db, cookie))!.account
    await expect(unlinkLocalIdentity(db, account, current.sessionId, {
      ...identity, subject: randomBytes(16).toString("hex"),
    })).rejects.toThrow("identity_conflict")
    process.env.MEITHEAL_HA_PAIRING_KEY = randomBytes(32).toString("hex")
    await pinLocalProvider(db, null)
    expect(await readBrowserSession(db, cookie)).toBeNull()
    process.env.MEITHEAL_HA_PAIRING_KEY = key
    await pinLocalProvider(db, null)
    expect(await findLocalIdentity(db, identity)).toBeNull()
    await host("retire-link", "alex", "--issuer=" + pair.issuer)
    const recovered = (await verifyLocalPassword(db, "alex", password))!
    const currentId = await browser(recovered)
    await expect(linkLocalIdentity(db, recovered, currentId, identity)).rejects.toThrow("identity_conflict")
    const renewed = { ...identity, subject: randomBytes(16).toString("hex") }
    await linkLocalIdentity(db, recovered, currentId, renewed)
    expect(await findLocalIdentity(db, renewed)).toBeTruthy()
    await pinLocalProvider(db, provider)
    expect(await findLocalIdentity(db, renewed)).toBeNull()
    const active = (await verifyLocalPassword(db, "alex", password))!
    await linkLocalIdentity(db, active, await browser(active), renewed)
    expect(await findLocalIdentity(db, renewed)).toBeTruthy()
    await pinLocalProvider(db, provider, true)
    await pinLocalProvider(db, provider, false)
    expect(await findLocalIdentity(db, renewed)).toBeNull()
  } finally { process.env = original }
})

test("an administrator cannot introduce a first password after a provider policy change", async () => {
  const { owner, sid } = await setup()
  const invitation = await issueLocalInvite(db, owner.id, "sam", sid)
  const epoch = (await pinLocalProvider(db, provider))!
  const grant = await checkEnrollmentCode(db, invitation.code, "sam")
  const sam = await redeemProviderCode(db, { ...grant, displayName: "Sam" }, { issuer: provider.issuer, subject: "sam", epoch })
  await expect(issueLocalReset(db, owner.id, sam.id, sid)).rejects.toThrow("host_recovery")
  const code = await host("recover", "sam")
  await expect(issueLocalReset(db, owner.id, sam.id, sid)).rejects.toThrow("host_recovery")
  const initialPolicy = process.env.MEITHEAL_OIDC_ONLY
  try {
    process.env.MEITHEAL_OIDC_ONLY = "true"
    // A provider-only administrator cannot supersede a host replacement in progress.
    await db.execute({ sql: "UPDATE local_identities SET account_id = NULL WHERE account_id = ? AND suspended = 1", args: [sam.id] })
    await expect(issueLocalReset(db, owner.id, sam.id, sid)).rejects.toThrow("host_recovery")
  } finally {
    if (initialPolicy === undefined) delete process.env.MEITHEAL_OIDC_ONLY
    else process.env.MEITHEAL_OIDC_ONLY = initialPolicy
  }
  expect(await checkEnrollmentCode(db, code, "sam")).toMatchObject({ recovery: true, originalName: "Sam" })
  expect((await redeemLocalCode(db, code, "sam", "", freshPassword())).id).toBe(sam.id)
})

test("both kinds of restore keep the explicit provider-only policy without reviving a link", async () => {
  await setup()
  await pinLocalProvider(db, provider, true)
  await autoBackupDb(db)
  const [backup] = await readdir(join(directory, "backups"))
  await host("lock-restored", "--invalidate-logins")
  await expect(pinLocalProvider(db, null, false)).rejects.toThrow("provider_missing")
  db.close()
  db = await openDatabaseForStartup("file:" + join(directory, "backups", backup!), { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
  await expect(pinLocalProvider(db, null, false)).rejects.toThrow("provider_missing")
})

test("an unvisited household cannot turn a provider setup code into a password", async () => {
  Object.assign(env, {
    MEITHEAL_OIDC_ISSUER: provider.issuer, MEITHEAL_OIDC_CLIENT_ID: provider.clientId,
    MEITHEAL_OIDC_CLIENT_SECRET: provider.clientSecret, MEITHEAL_ORIGIN: "https://tasks.example.org",
    MEITHEAL_DB_URL: "file:" + join(directory, "unvisited.db"), MEITHEAL_BOARD_GRANT_PATH: join(directory, "guard"),
  })
  db.close()
  await run(process.execPath, ["scripts/migrate.mjs"], { cwd, env })
  const code = await host("setup", "alex", "--adopt-operator-boards")
  db = await openDatabaseForStartup(env.MEITHEAL_DB_URL!, { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
  await expect(pinLocalProvider(db, null, false)).rejects.toThrow("provider_missing")
  await expect(redeemLocalCode(db, code, "alex", "Alex", freshPassword())).rejects.toThrow("invalid_code")
  const rotated = { ...provider, clientSecret: freshPassword() }
  await pinLocalProvider(db, rotated, true)
  await expect(checkEnrollmentCode(db, code, "alex")).rejects.toThrow("invalid_code")
  env.MEITHEAL_OIDC_CLIENT_SECRET = rotated.clientSecret
  const next = await host("setup", "alex", "--adopt-operator-boards")
  await pinLocalProvider(db, rotated, false)
  await expect(checkEnrollmentCode(db, next, "alex")).rejects.toThrow("invalid_code")
  await expect(host("setup", "alex", "--adopt-operator-boards")).rejects.toThrow("Restart with the intended sign-in policy")
})

test("clearing a disabled password prevents access after switching back to mixed mode and enabling", async () => {
  const { owner, sid, password } = await setup()
  const invitation = await issueLocalInvite(db, owner.id, "sam", sid)
  const prior = freshPassword()
  const sam = await redeemLocalCode(db, invitation.code, "sam", "Sam", prior)
  await expect(host("clear-disabled-password", "sam")).rejects.toThrow("Check that the account is disabled")
  await setLocalAccountDisabled(db, owner.id, sam.id, true, sid)
  await pinLocalProvider(db, provider, true)
  await host("clear-disabled-password", "sam")
  expect(JSON.parse(await host("review"))[1]).toEqual({ handle: "sam", disabled: 1, password_retained: 0 })
  await pinLocalProvider(db, provider, false)
  const administrator = (await verifyLocalPassword(db, "alex", password))!
  await setLocalAccountDisabled(db, owner.id, sam.id, false, await browser(administrator))
  expect(await verifyLocalPassword(db, "sam", prior)).toBeNull()
})
