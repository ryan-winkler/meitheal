import type { Client, Transaction } from "@libsql/client"
import {
  LocalAccountError, accountWrite, recordAccountEvent, revokeAccountAccess,
} from "../../../scripts/local-account-codes.mjs"
import { eligibleLocalBoardAccounts } from "../../../scripts/local-board-enrollment.mjs"
import { isLocalSessionActive, providerOnly } from "./browser-sessions"
import { pairedHomeAssistant, reconcileSignIn } from "../../../scripts/sign-in-policy.mjs"
import type { LocalAccount } from "./local-accounts"

export type LocalProvider = { issuer: string, clientId: string, clientSecret: string }
export type LocalIdentity = { issuer: string, subject: string, epoch: string }
type Proof = { id: string, authVersion: number }

export function pinLocalProvider(db: Client, provider: LocalProvider | null, only = providerOnly()) {
  return accountWrite(db, tx => reconcileSignIn(tx, provider, only))
}

function validSubject(subject: string) {
  return typeof subject === "string" && /^[\x20-\x7e]{1,255}$/.test(subject) && subject.trim().length > 0
}

function matchesPair(identity: LocalIdentity) {
  const pair = pairedHomeAssistant()
  return pair?.issuer === identity.issuer && pair.epoch === identity.epoch && /^[0-9a-f]{32}$/.test(identity.subject)
}

export async function findLocalIdentity(
  db: Client, identity: LocalIdentity,
): Promise<(LocalAccount & { authVersion: number }) | null> {
  if (!validSubject(identity.subject)) return null
  const { rows: [person] } = await db.execute({
    sql: `SELECT a.id, a.handle, a.display_name, a.is_admin, a.auth_version
      FROM local_identities i LEFT JOIN local_identity_provider p ON p.issuer = i.issuer AND p.epoch = i.epoch
      JOIN local_accounts a ON i.account_id = a.id
      WHERE i.issuer = ? AND i.subject = ? AND i.epoch = ? AND i.suspended = 0
        AND (p.epoch IS NOT NULL OR ? = 1)
        AND a.disabled_at IS NULL AND a.password_hash IS NOT NULL`,
    args: [identity.issuer, identity.subject, identity.epoch, Number(matchesPair(identity))],
  })
  if (person && matchesPair(identity) && !(await eligibleLocalBoardAccounts(db)).includes(String(person.id))) return null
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
  if (matchesPair({ issuer, subject, epoch })) {
    const inserted = await tx.execute({
      sql: `INSERT INTO local_identities(issuer, subject, account_id, epoch, suspended)
        VALUES (?, ?, ?, ?, 0) ON CONFLICT DO NOTHING`,
      args: [issuer, subject, id, epoch],
    })
    if (!inserted.rowsAffected) throw new LocalAccountError("identity_conflict")
    return
  }
  const result = await tx.execute({
    sql: `INSERT INTO local_identities(issuer, subject, account_id, epoch, suspended)
      SELECT issuer, ?, ?, epoch, 0 FROM local_identity_provider WHERE issuer = ? AND epoch = ?
      ON CONFLICT DO NOTHING`,
    args: [subject, id, issuer, epoch],
  })
  if (!result.rowsAffected) throw new LocalAccountError("identity_conflict")
}

// The caller must obtain fresh independent and provider proofs for the same operation.
// Require the original browser, account version and provider generation at commit.
async function updateIdentity(db: Client, account: Proof, sessionId: string, identity: LocalIdentity, link: boolean) {
  if (!validSubject(identity.subject)) throw new LocalAccountError("identity_conflict")
  await accountWrite(db, async tx => {
    const { issuer, subject, epoch } = identity
    const provider = await tx.execute({
      sql: "SELECT 1 FROM local_identity_provider WHERE issuer = ? AND epoch = ?", args: [issuer, epoch],
    })
    if (!provider.rows.length && !matchesPair(identity)) throw new LocalAccountError("provider_changed")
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
