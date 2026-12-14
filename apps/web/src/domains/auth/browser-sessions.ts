import { createHash, randomBytes, randomUUID } from "node:crypto"
import type { Client } from "@libsql/client"
import { accountWrite, recordAccountEvent } from "../../../scripts/local-account-codes.mjs"
import { providerOnly } from "../../../scripts/installation-mode.mjs"
import type { LocalAccount } from "./local-accounts"

const day = 86_400_000
export const sessionDurations = [
  ["browser", "Browser session · up to 12h"],
  ["1", "1 day"],
  ["7", "7 days"],
  ["30", "30 days"],
  ["90", "90 days"],
  ["365", "365 days"],
  ["unlimited", "Unlimited"],
] as const
export type SessionDuration = typeof sessionDurations[number][0]
export type BrowserAccount = LocalAccount & {
  hasPassword: boolean
  installationId: string
  sessionId: string
  duration: SessionDuration
  expiresAt: number | null
}

type Reader = Pick<Client, "execute">

export function validDuration(value: unknown): value is SessionDuration {
  return sessionDurations.some(([duration]) => duration === value)
}

export { providerOnly }

function credentialHash(secret: string): string {
  return createHash("sha256").update(providerOnly() ? "provider:" + secret : secret).digest("hex")
}

export function browserSessionAttributes(account: BrowserAccount | undefined) {
  return {
    "data-browser-session": account?.sessionId,
    "data-browser-remaining": account?.expiresAt == null ? undefined : Math.max(0, account.expiresAt - Date.now()),
  }
}

export function browserStreamView(account: BrowserAccount) {
  return credentialHash("stream:" + account.sessionId).slice(0, 24)
}

export function browserCookieName(secure: boolean): string {
  return secure ? "__Host-meitheal" : "meitheal-dev"
}

export function browserCookie(secure: boolean, value = "", duration?: SessionDuration): string {
  const age = duration === "browser" ? "" :
    "; Max-Age=" + (duration ? (duration === "unlimited" ? 365 : Number(duration)) * 86400 : 0)
  return browserCookieName(secure) + "=" + value + "; Path=/; HttpOnly; SameSite=Lax" +
    (secure ? "; Secure" : "") + age
}

export function browserCredential(request: Request, secure: boolean): string | undefined {
  const prefix = browserCookieName(secure) + "="
  const entries = request.headers.get("cookie")?.split(";").map(item => item.trim()).filter(item => item.startsWith(prefix))
  // Ambiguous cookies are present, but can never authenticate a browser.
  if (!entries?.length) return undefined
  return entries.length === 1 ? entries[0]?.slice(prefix.length) : ""
}

const liveSession = `FROM local_sessions s JOIN local_accounts a ON s.account_id = a.id
  WHERE a.disabled_at IS NULL AND a.password_hash IS NOT NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`

export async function isLocalSessionActive(db: Reader, account: Pick<BrowserAccount, "id" | "sessionId">): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT 1 " + liveSession + " AND s.id = ? AND a.id = ?",
    args: [Date.now(), account.sessionId, account.id],
  })
  return result.rows.length === 1
}

export async function readBrowserSession(db: Reader, secret: string | undefined, now = Date.now(), allowRenewal = true) {
  if (!secret || !/^[\w-]{43}$/.test(secret)) return null
  const { rows } = await db.execute({
    sql: `SELECT a.id, a.handle, a.display_name, a.is_admin, a.password_hash != 'oidc-only' AS has_password, s.id AS session_id, s.duration,
      s.expires_at, s.renewed_at, (SELECT installation_id FROM auth_installation WHERE singleton = 1) AS installation_id
      ${liveSession} AND s.token_hash = ?`,
    args: [now, credentialHash(secret)],
  })
  const row = rows[0]
  if (!row || typeof row.installation_id !== "string" || !validDuration(row.duration) || (row.duration === "unlimited") !== (row.expires_at === null)) return null
  const account: BrowserAccount = {
    hasPassword: row.has_password === 1, installationId: row.installation_id, id: String(row.id), handle: String(row.handle), displayName: String(row.display_name),
    isAdmin: row.is_admin === 1, sessionId: String(row.session_id), duration: row.duration,
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
  }
  // Persistent cookies have a finite lifetime even when the server session has none.
  const renew = allowRenewal && account.duration === "unlimited" && Number(row.renewed_at) <= now - day
  if (renew) {
    await db.execute({ sql: "UPDATE local_sessions SET renewed_at = ? WHERE id = ? AND renewed_at = ?",
      args: [now, account.sessionId, Number(row.renewed_at)] })
  }
  return { account, renew }
}

export async function issueBrowserSession(db: Client, person: LocalAccount & { authVersion: number },
  duration: SessionDuration, previous?: string, now = Date.now(), providerStarted?: number) {
  if (!validDuration(duration)) throw new Error("Unknown session duration")
  const secret = randomBytes(32).toString("base64url")
  const expires = duration === "unlimited" ? null : now + (duration === "browser" ? day / 2 : Number(duration) * day)
  const tx = await db.transaction("write")
  try {
    await tx.execute({ sql: "DELETE FROM local_sessions WHERE expires_at <= ?", args: [now] })
    // A provider callback can arrive after another browser revoked access.
    if (providerStarted !== undefined) {
      const newer = await tx.execute({
        sql: `SELECT 1 FROM local_account_events WHERE handle = ? AND created_at >= ?
          AND action NOT IN ('linked_assignee','unlinked_assignee') LIMIT 1`,
        args: [person.handle, providerStarted],
      })
      if (newer.rows.length) return null
    }
    if (previous) {
      const removed = await tx.execute({
        sql: "DELETE FROM local_sessions WHERE id = ? AND account_id = ? AND (expires_at IS NULL OR expires_at > ?)",
        args: [previous, person.id, Date.now()],
      })
      if (!removed.rowsAffected) return null
    }
    const result = await tx.execute({
      sql: `INSERT INTO local_sessions(id,token_hash,account_id,duration,created_at,expires_at,renewed_at)
        SELECT ?,?,id,?,?,?,? FROM local_accounts WHERE id = ? AND auth_version = ? AND disabled_at IS NULL AND password_hash IS NOT NULL`,
      args: [randomUUID(), credentialHash(secret), duration, now, expires, now, person.id, person.authVersion],
    })
    if (!result.rowsAffected) return null
    await tx.commit()
    return secret
  } finally {
    tx.close()
  }
}

export async function endBrowserSessions(db: Client, account: BrowserAccount, action: "logout" | "logout-all" | "logout-others") {
  return accountWrite(db, async tx => {
    if (!await isLocalSessionActive(tx, account)) return false
    await recordAccountEvent(tx, action, account.id, account.handle)
    if (action !== "logout") {
      await tx.execute({ sql: "UPDATE local_accounts SET auth_version = auth_version + 1 WHERE id = ?", args: [account.id] })
    }
    await tx.execute({
      sql: `DELETE FROM local_sessions WHERE account_id = ? AND
        (CASE ? WHEN 'logout-all' THEN 1 WHEN 'logout-others' THEN id <> ? ELSE id = ? END)`,
      args: [account.id, action, account.sessionId, account.sessionId],
    })
    return true
  })
}
