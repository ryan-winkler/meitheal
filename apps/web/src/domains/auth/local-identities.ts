import { createHmac, randomUUID } from "node:crypto"
import type { Client, Transaction } from "@libsql/client"
import {
  LocalAccountError, accountWrite, recordAccountEvent, revokeAccountAccess,
} from "../../../scripts/local-account-codes.mjs"
import { isLocalSessionActive, providerOnly } from "./browser-sessions"
import type { LocalAccount } from "./local-accounts"

export type LocalProvider = { issuer: string, clientId: string, clientSecret: string }
export type LocalIdentity = { issuer: string, subject: string, epoch: string }
type Proof = { id: string, authVersion: number }

/** Replacing or removing the provider invalidates outstanding callbacks and active links. */
export async function pinLocalProvider(db: Client, provider: LocalProvider | null, only = providerOnly()): Promise<string | null> {
  if (provider) {
    const url = URL.canParse(provider.issuer) ? new URL(provider.issuer) : null
    if (!url || url.protocol !== "https:" || url.username || url.password ||
        /[?#\s]/.test(provider.issuer) || !provider.clientId.trim() || !provider.clientSecret?.trim()) throw new LocalAccountError("provider_changed")
  }
  // Store a registration fingerprint in place of the client ID. Replacing the
  // credential at the same address suspends links, normal signing-key rotation does not.
  const fingerprint = provider ? createHmac("sha256", provider.clientSecret)
    .update(JSON.stringify([provider.issuer, provider.clientId])).digest("hex") : null
  const registration = only && fingerprint ? "oidc-only:" + fingerprint : fingerprint
  return accountWrite(db, async tx => {
    const { rows: [prior] } = await tx.execute("SELECT issuer, client_id, epoch FROM local_identity_provider")
    if (prior && provider && prior.issuer === provider.issuer && prior.client_id === registration) return String(prior.epoch)
    if (!prior && !provider) return null

    const wasOnly = String(prior?.client_id).startsWith("oidc-only:")
    if (wasOnly !== only) {
      if (wasOnly && !provider && process.env.MEITHEAL_OIDC_ONLY !== "false") {
        throw new LocalAccountError("provider_missing")
      }
      // A policy rollback must never restore a previous session or an in-flight proof.
      await tx.batch([
        "DELETE FROM local_sessions", "DELETE FROM local_codes WHERE issuer_id IS NOT NULL",
        "UPDATE local_accounts SET auth_version = auth_version + 1",
      ])
      if (provider && prior?.issuer === provider.issuer && String(prior.client_id).replace(/^oidc-only:/, "") === fingerprint) {
        const epoch = randomUUID()
        await tx.execute({ sql: "UPDATE local_identity_provider SET client_id = ?, epoch = ?", args: [registration, epoch] })
        await tx.execute({
          sql: "UPDATE local_identities SET epoch = ? WHERE epoch = ? AND suspended = 0", args: [epoch, prior.epoch],
        })
        return epoch
      }
    }
    const { rows } = await tx.execute(`SELECT DISTINCT a.id, a.handle FROM local_accounts a
      JOIN local_identities i ON i.account_id = a.id WHERE i.suspended = 0`)
    for (const row of rows) {
      await revokeAccountAccess(tx, String(row.id))
      await recordAccountEvent(tx, "provider_changed", null, String(row.handle))
    }
    await tx.batch(["UPDATE local_identities SET suspended = 1", "DELETE FROM local_identity_provider"])
    if (!provider) return null
    const epoch = randomUUID()
    await tx.execute({
      sql: "INSERT INTO local_identity_provider(singleton, issuer, client_id, epoch) VALUES (1, ?, ?, ?)",
      args: [provider.issuer, registration, epoch],
    })
    return epoch
  })
}

function validSubject(subject: string) {
  return typeof subject === "string" && /^[\x20-\x7e]{1,255}$/.test(subject) && subject.trim().length > 0
}

export async function findLocalIdentity(
  db: Client, identity: LocalIdentity,
): Promise<(LocalAccount & { authVersion: number }) | null> {
  if (!validSubject(identity.subject)) return null
  const { rows: [person] } = await db.execute({
    sql: `SELECT a.id, a.handle, a.display_name, a.is_admin, a.auth_version
      FROM local_identities i JOIN local_identity_provider p ON p.issuer = i.issuer AND p.epoch = i.epoch
      JOIN local_accounts a ON i.account_id = a.id
      WHERE i.issuer = ? AND i.subject = ? AND i.epoch = ? AND i.suspended = 0
        AND a.disabled_at IS NULL AND a.password_hash IS NOT NULL`,
    args: [identity.issuer, identity.subject, identity.epoch],
  })
  return person ? {
    id: String(person.id), handle: String(person.handle), displayName: String(person.display_name),
    isAdmin: person.is_admin === 1, authVersion: Number(person.auth_version),
  } : null
}

export async function listLocalIdentities(db: Client, accountId: string, sessionId: string) {
  const tx = await db.transaction("read")
  try {
    if (!await isLocalSessionActive(tx, { id: accountId, sessionId })) throw new LocalAccountError("forbidden")
    const { rows } = await tx.execute({
      sql: "SELECT issuer, suspended FROM local_identities WHERE account_id = ? ORDER BY issuer",
      args: [accountId],
    })
    return rows.map(row => ({ issuer: String(row.issuer), suspended: row.suspended === 1 }))
  } finally { tx.close() }
}

/** Redeeming a code and claiming the verified subject must commit together. */
export async function attachIdentity(tx: Transaction, id: string, { issuer, subject, epoch }: LocalIdentity) {
  if (!validSubject(subject)) throw new LocalAccountError("identity_conflict")
  // Only resume the same pair. A retired subject stays reserved.
  await tx.execute({
    sql: "DELETE FROM local_identities WHERE issuer = ? AND subject = ? AND account_id = ? AND suspended = 1",
    args: [issuer, subject, id],
  })
  const result = await tx.execute({
    sql: `INSERT INTO local_identities(issuer, subject, account_id, epoch, suspended)
      SELECT issuer, ?, ?, epoch, 0 FROM local_identity_provider WHERE issuer = ? AND epoch = ?
      ON CONFLICT DO NOTHING`,
    args: [subject, id, issuer, epoch],
  })
  if (!result.rowsAffected) throw new LocalAccountError("identity_conflict")
}

// The caller must obtain fresh password and provider proofs for the same operation.
// Require the original browser, account version and provider generation at commit.
async function updateIdentity(db: Client, account: Proof, sessionId: string, identity: LocalIdentity, link: boolean) {
  if (!validSubject(identity.subject)) throw new LocalAccountError("identity_conflict")
  await accountWrite(db, async tx => {
    const { issuer, subject, epoch } = identity
    const provider = await tx.execute({
      sql: "SELECT 1 FROM local_identity_provider WHERE issuer = ? AND epoch = ?", args: [issuer, epoch],
    })
    if (!provider.rows.length) throw new LocalAccountError("provider_changed")
    const { rows: [person] } = await tx.execute({
      sql: `SELECT handle FROM local_accounts WHERE id = ? AND auth_version = ?
        AND disabled_at IS NULL AND password_hash IS NOT NULL`,
      args: [account.id, account.authVersion],
    })
    if (!person || !await isLocalSessionActive(tx, { id: account.id, sessionId })) throw new LocalAccountError("forbidden")

    if (link) await attachIdentity(tx, account.id, identity)
    else {
      const result = await tx.execute({
        sql: "DELETE FROM local_identities WHERE issuer = ? AND subject = ? AND account_id = ? AND epoch = ? AND suspended = 0",
        args: [issuer, subject, account.id, epoch],
      })
      if (!result.rowsAffected) throw new LocalAccountError("identity_conflict")
    }
    await revokeAccountAccess(tx, account.id)
    await recordAccountEvent(tx, link ? "identity_linked" : "identity_unlinked", account.id, String(person.handle))
  })
}

export function linkLocalIdentity(db: Client, account: Proof, sessionId: string, identity: LocalIdentity) {
  return updateIdentity(db, account, sessionId, identity, true)
}

export function unlinkLocalIdentity(db: Client, account: Proof, sessionId: string, identity: LocalIdentity) {
  return updateIdentity(db, account, sessionId, identity, false)
}
