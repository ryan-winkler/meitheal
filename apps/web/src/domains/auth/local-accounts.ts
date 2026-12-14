import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto"
import type { Client, Row, Transaction } from "@libsql/client"
import {
  LocalAccountError, accountWrite, codeDigest, issueCode, localHandle, recordAccountEvent,
  revokeAccountAccess, startRecovery,
} from "../../../scripts/local-account-codes.mjs"
import { adoptOperatorReactions, canDisableBoardOwner, enrollOperatorBoards } from "../../../scripts/local-board-enrollment.mjs"
import { commentOwnerKey } from "../../lib/comment-owner"
import { attachIdentity, type LocalIdentity } from "./local-identities"
import { isLocalSessionActive, providerOnly } from "./browser-sessions"

export { LocalAccountError }
export type LocalAccount = { id: string, handle: string, displayName: string, isAdmin: boolean }
type VerifiedAccount = LocalAccount & { authVersion: number }

function account(row: Row): LocalAccount {
  return { id: String(row.id), handle: String(row.handle), displayName: String(row.display_name), isAdmin: row.is_admin === 1 }
}

function passwordValue(password: string): string {
  if (typeof password !== "string" || password.length > 512 || /[\uD800-\uDFFF]/u.test(password)) {
    throw new LocalAccountError("invalid_password")
  }
  const normalized = password.normalize("NFC")
  const size = [...normalized].length
  if (size < 15 || size > 256 || !normalized.trim()) throw new LocalAccountError("invalid_password")
  return normalized
}

// Fixed OWASP scrypt profile for the 32 MiB memory tier. Do not accept cost parameters from storage.
let active = 0
async function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (active >= 2) throw new LocalAccountError("busy")
  active++
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024 }, (error, key) => {
        if (error) reject(error)
        else resolve(key)
      })
    })
  } finally { active-- }
}

async function hash(password: string) {
  const salt = randomBytes(16)
  const key = await derive(passwordValue(password), salt)
  return `scrypt-v1:${salt.toString("hex")}:${key.toString("hex")}`
}

async function authenticate(row: Row | undefined, password: string): Promise<VerifiedAccount | null> {
  const saved = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(String(row?.password_hash))
  // Perform the same work for absent, disabled and locked accounts.
  const key = await derive(password, saved ? Buffer.from(saved[1], "hex") : randomBytes(16))
  if (!row || !saved || !timingSafeEqual(key, Buffer.from(saved[2], "hex")) || row.disabled_at !== null) return null
  return { ...account(row), authVersion: Number(row.auth_version) }
}

export async function verifyLocalPassword(db: Client, handle: string, password: string): Promise<VerifiedAccount | null> {
  let name, normalized
  try {
    name = localHandle(handle)
    normalized = passwordValue(password)
  } catch { return null }
  const { rows } = await db.execute({ sql: "SELECT * FROM local_accounts WHERE handle = ?", args: [name] })
  return authenticate(rows[0], normalized)
}

async function checkAdmin(tx: Transaction, id: string, sessionId: string) {
  const admin = await tx.execute({
    sql: "SELECT 1 FROM local_accounts WHERE id = ? AND is_admin = 1 AND password_hash IS NOT NULL AND disabled_at IS NULL",
    args: [id],
  })
  if (!admin.rows.length || !await isLocalSessionActive(tx, { id, sessionId })) throw new LocalAccountError("forbidden")
}

// Only the host can add a first password or override a host recovery. A reset
// can replace a pending admin code if the independent method remains clear.
const adminResetAllowed = `CASE
  WHEN ? = 1 THEN EXISTS (
    SELECT 1 FROM local_identities i JOIN local_identity_provider p ON i.issuer = p.issuer
    WHERE i.account_id = a.id
  ) AND (a.password_hash IS NOT NULL OR EXISTS (
    SELECT 1 FROM local_codes c WHERE c.handle = a.handle AND c.purpose = 'reset'
  ))
  WHEN a.password_hash IS NOT NULL THEN a.password_hash != 'oidc-only'
  ELSE EXISTS (SELECT 1 FROM local_codes c WHERE c.handle = a.handle AND c.purpose = 'reset' AND
    NOT EXISTS (SELECT 1 FROM local_identities i WHERE i.account_id = a.id AND i.issuer LIKE 'https://%'))
  END`

export async function listLocalAccounts(db: Client, adminId: string, sessionId: string) {
  const tx = await db.transaction("read")
  try {
    await checkAdmin(tx, adminId, sessionId)
    const external = Number(providerOnly())
    const { rows } = await tx.execute({
      sql: `SELECT a.id, handle, display_name, is_admin, disabled_at, assignee_id,
        a.password_hash LIKE 'scrypt-v1:%' AS has_password, ${adminResetAllowed} AS can_reset
        FROM local_accounts a LEFT JOIN local_assignees ON account_id = a.id ORDER BY handle`,
      args: [external],
    })
    return rows.map(row => ({ ...account(row), disabled: row.disabled_at !== null,
      hasPassword: row.has_password === 1, canReset: row.can_reset === 1,
      assigneeId: typeof row.assignee_id === "string" ? row.assignee_id : "" }))
  } finally { tx.close() }
}

export async function issueLocalInvite(db: Client, adminId: string, handle: string, sessionId: string) {
  return accountWrite(db, async tx => {
    await checkAdmin(tx, adminId, sessionId)
    const name = localHandle(handle)
    const prior = await tx.execute({ sql: "SELECT 1 FROM local_accounts WHERE handle = ?", args: [name] })
    if (prior.rows.length) throw new LocalAccountError("handle_taken")
    return issueCode(tx, "invite", name, adminId)
  })
}

export async function issueLocalReset(db: Client, adminId: string, targetId: string, sessionId: string) {
  return accountWrite(db, async tx => {
    await checkAdmin(tx, adminId, sessionId)
    const external = Number(providerOnly())
    const { rows: [target] } = await tx.execute({
      sql: `SELECT a.handle, a.is_admin, ${adminResetAllowed} AS can_reset FROM local_accounts a
        WHERE a.id = ? AND a.disabled_at IS NULL`,
      args: [external, targetId],
    })
    if (!target) throw new LocalAccountError("unavailable")
    if (target.is_admin) throw new LocalAccountError("last_admin")
    if (!target.can_reset) throw new LocalAccountError("host_recovery")
    return startRecovery(tx, targetId, String(target.handle), adminId)
  })
}

export async function checkEnrollmentCode(db: Client, code: string, handle: string) {
  const name = localHandle(handle)
  if (typeof code !== "string" || !/^[\w-]{32}$/.test(code)) throw new LocalAccountError("invalid_code")
  const args = [codeDigest(code), name]
  const found = await db.execute({
    sql: `SELECT c.purpose, a.display_name FROM local_codes c
      LEFT JOIN local_accounts a ON c.handle = a.handle
      WHERE c.code_hash = ? AND c.handle = ? AND c.expires_at > ?`,
    args: [...args, Date.now()],
  })
  if (!found.rows.length) throw new LocalAccountError("invalid_code")
  const row = found.rows[0]!
  const recovery = row.purpose === "reset" || row.purpose === "recover"
  return { digest: args[0]!, handle: name, recovery, originalName: recovery ? String(row.display_name) : "" }
}

export type Enrollment = { digest: string, handle: string, displayName: string, recovery?: boolean }

export async function redeemLocalCode(db: Client, code: string, handle: string, displayName: string, password: string) {
  const grant = await checkEnrollmentCode(db, code, handle)
  return redeem(db, { ...grant, displayName }, await hash(password))
}

export function redeemProviderCode(db: Client, grant: Enrollment, identity: LocalIdentity) {
  // A non-password marker distinguishes an enabled provider account from locked recovery (NULL).
  return redeem(db, grant, "oidc-only", identity)
}

async function redeem(db: Client, { digest, handle: name, displayName }: Enrollment, passwordHash: string,
  identity?: LocalIdentity): Promise<VerifiedAccount> {
  return accountWrite(db, async tx => {
    const { rows: [grant] } = await tx.execute({
      sql: "DELETE FROM local_codes WHERE code_hash = ? AND handle = ? AND expires_at > ? RETURNING purpose",
      args: [digest, name, Date.now()],
    })
    if (!grant) throw new LocalAccountError("invalid_code")
    if (!identity) {
      const current = await tx.execute("SELECT 1 FROM local_identity_provider WHERE client_id GLOB 'oidc-only:*'")
      if (current.rows.length || providerOnly()) throw new LocalAccountError("invalid_code")
    }
    if (grant.purpose === "setup" || grant.purpose === "invite") {
      const label = typeof displayName === "string" ? displayName.trim() : ""
      if (!label || label.length > 64 || /[\p{Cc}\p{Bidi_Control}]/u.test(label)) throw new LocalAccountError("invalid_display_name")
      const first = grant.purpose === "setup"
      const id = first ? await enrollOperatorBoards(tx) : randomUUID()
      if (first) await adoptOperatorReactions(tx, commentOwnerKey("local", id))
      await tx.execute({
        sql: "INSERT INTO local_accounts(id, handle, display_name, is_admin, password_hash) VALUES (?, ?, ?, ?, ?)",
        args: [id, name, label, Number(first), passwordHash],
      })
    } else {
      const result = await tx.execute({
        sql: "UPDATE local_accounts SET password_hash = ? WHERE handle = ? AND disabled_at IS NULL AND password_hash IS NULL",
        args: [passwordHash, name],
      })
      if (!result.rowsAffected) throw new LocalAccountError("invalid_code")
    }
    const { rows: [saved] } = await tx.execute({ sql: "SELECT * FROM local_accounts WHERE handle = ?", args: [name] })
    if (identity) {
      await attachIdentity(tx, String(saved.id), identity)
      await recordAccountEvent(tx, "identity_linked", String(saved.id), name)
    }
    await recordAccountEvent(tx, String(grant.purpose), String(saved.id), name)
    return { ...account(saved), authVersion: Number(saved.auth_version) }
  })
}

export async function changeLocalPassword(
  db: Client, id: string, currentPassword: string, newPassword: string, sessionId: string,
) {
  const { rows } = await db.execute({ sql: "SELECT * FROM local_accounts WHERE id = ?", args: [id] })
  const verified = await authenticate(rows[0], passwordValue(currentPassword))
  if (!verified) throw new LocalAccountError("invalid_credentials")
  const replacement = await hash(newPassword)
  await accountWrite(db, async tx => {
    if (!await isLocalSessionActive(tx, { id, sessionId })) throw new LocalAccountError("forbidden")
    const updated = await tx.execute({
      sql: "UPDATE local_accounts SET password_hash = ? WHERE id = ? AND auth_version = ? AND disabled_at IS NULL",
      args: [replacement, id, verified.authVersion],
    })
    if (!updated.rowsAffected) throw new LocalAccountError("invalid_credentials")
    await revokeAccountAccess(tx, id)
    await recordAccountEvent(tx, "password_changed", id, verified.handle)
  })
}

export async function setLocalAccountDisabled(
  db: Client, adminId: string, targetId: string, disabled: boolean, sessionId: string,
) {
  await accountWrite(db, async tx => {
    await checkAdmin(tx, adminId, sessionId)
    const { rows: [target] } = await tx.execute({
      sql: "SELECT handle, is_admin, disabled_at FROM local_accounts WHERE id = ?", args: [targetId],
    })
    if (!target || typeof disabled !== "boolean") throw new LocalAccountError("unavailable")
    if (target.is_admin) throw new LocalAccountError("last_admin")
    if (disabled === (target.disabled_at !== null)) return
    if (disabled && !await canDisableBoardOwner(tx, targetId)) throw new LocalAccountError("board_owner")
    await revokeAccountAccess(tx, targetId)
    if (disabled) await tx.execute({
      sql: "UPDATE local_identities SET suspended = 1 WHERE account_id = ?", args: [targetId],
    })
    await tx.execute({
      sql: "UPDATE local_accounts SET disabled_at = ? WHERE id = ?", args: [disabled ? Date.now() : null, targetId],
    })
    await recordAccountEvent(tx, disabled ? "disabled" : "enabled", adminId, String(target.handle))
  })
}

/** Link a work directory entry without changing grants or rewriting assignments. */
export async function setLocalAssignee(
  db: Client, adminId: string, sessionId: string, targetId: string, previous: string, assignee: string,
) {
  await accountWrite(db, async tx => {
    await checkAdmin(tx, adminId, sessionId)
    const { rows: [target] } = await tx.execute({
      sql: `SELECT handle, disabled_at FROM local_accounts LEFT JOIN local_assignees ON account_id = id
        WHERE id = ? AND COALESCE(assignee_id, '') = ?`,
      args: [targetId, previous],
    })
    if (!target || (target.disabled_at !== null && assignee)) throw new LocalAccountError("assignee_changed")
    if (assignee === previous) return
    await tx.execute({ sql: "DELETE FROM local_assignees WHERE account_id = ?", args: [targetId] })
    if (assignee) {
      const result = await tx.execute({
        sql: `INSERT INTO local_assignees(account_id, assignee_id)
          SELECT ?, id FROM custom_users WHERE id = ? AND kind = 'human'
          ON CONFLICT(assignee_id) DO NOTHING`,
        args: [targetId, assignee],
      })
      if (!result.rowsAffected) throw new LocalAccountError("assignee_changed")
    }
    await recordAccountEvent(tx, assignee ? "linked_assignee" : "unlinked_assignee", adminId, String(target.handle))
  })
}
