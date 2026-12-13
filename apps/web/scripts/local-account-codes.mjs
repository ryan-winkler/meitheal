import { createHash, randomBytes } from "node:crypto"
import { acquireWriteTransaction } from "./database-client.mjs"

export class LocalAccountError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export function localHandle(value) {
  const name = typeof value === "string" ? value.trim().replace(/^@/, "") : ""
  if (!/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/i.test(name)) throw new LocalAccountError("invalid_handle")
  return name.toLowerCase()
}

export const codeDigest = code => createHash("sha256").update(code).digest("hex")

// Keep slow password work outside the writer. Compare credentials again under the lock.
export async function accountWrite(db, operation) {
  const tx = await acquireWriteTransaction(db)
  try {
    const value = await operation(tx)
    await tx.commit()
    return value
  } finally { tx.close() }
}

export async function recordAccountEvent(tx, action, actorId, handle) {
  await tx.execute({
    sql: "INSERT INTO local_account_events(action, actor_id, handle, created_at) VALUES (?, ?, ?, ?)",
    args: [action, actorId, handle, Date.now()],
  })
}

export async function revokeAccountAccess(tx, accountId) {
  await tx.batch([
    { sql: "UPDATE local_accounts SET auth_version = auth_version + 1 WHERE id = ?", args: [accountId] },
    { sql: "DELETE FROM local_sessions WHERE account_id = ?", args: [accountId] },
    {
      sql: "DELETE FROM local_codes WHERE issuer_id = ? OR handle = (SELECT handle FROM local_accounts WHERE id = ?)",
      args: [accountId, accountId],
    },
  ])
}

export async function issueCode(tx, purpose, handle, issuerId) {
  const code = randomBytes(24).toString("base64url")
  const now = Date.now()
  const expiresAt = now + 15 * 60_000
  await tx.batch([
    { sql: "DELETE FROM local_codes WHERE expires_at <= ? OR handle = ?", args: [now, handle] },
    {
      sql: "INSERT INTO local_codes(code_hash, purpose, handle, issuer_id, expires_at) VALUES (?, ?, ?, ?, ?)",
      args: [codeDigest(code), purpose, handle, issuerId, expiresAt],
    },
  ])
  await recordAccountEvent(tx, purpose + "_issued", issuerId, handle)
  return { code, expiresAt }
}

export async function startRecovery(tx, accountId, handle, issuerId) {
  await revokeAccountAccess(tx, accountId)
  await tx.batch([
    { sql: "UPDATE local_accounts SET password_hash = NULL WHERE id = ?", args: [accountId] },
    { sql: "UPDATE local_identities SET suspended = 1 WHERE account_id = ?", args: [accountId] },
  ])
  return issueCode(tx, issuerId === null ? "recover" : "reset", handle, issuerId)
}
