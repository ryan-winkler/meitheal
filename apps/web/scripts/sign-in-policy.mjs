import { createHmac, randomUUID } from "node:crypto"
import { configuredProvider, providerOnly, standaloneOrigin } from "./installation-mode.mjs"
import { LocalAccountError, recordAccountEvent, revokeAccountAccess } from "./local-account-codes.mjs"

export function pairedHomeAssistant() {
  const origin = process.env.MEITHEAL_HA_AUTH_ORIGIN
  const secret = process.env.MEITHEAL_HA_PAIRING_KEY
  if (!origin || !secret || !/^[0-9a-f]{64}$/.test(secret) || !URL.canParse(origin)) return null
  const url = new URL(origin)
  const direct = new URL(standaloneOrigin())
  if (origin !== url.origin || url.protocol !== "https:" || direct.protocol !== "https:" ||
      direct.hostname === url.hostname) return null
  const clientId = direct.origin + "/"
  // Keep the key out of flow records and browser-visible configuration.
  const epoch = createHmac("sha256", Buffer.from(secret, "hex"))
    .update(JSON.stringify([origin, clientId])).digest("hex")
  return { origin, clientId, issuer: "ha+" + origin, epoch }
}

export function reconcileHostSignIn(tx) {
  const provider = standaloneOrigin().startsWith("https:") ? configuredProvider() : null
  return reconcileSignIn(tx, provider && { ...provider, clientSecret: process.env.MEITHEAL_OIDC_CLIENT_SECRET }, providerOnly())
}

/** Replacing or removing the provider invalidates outstanding callbacks and active links. */
export async function reconcileSignIn(tx, provider, only) {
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
  // A changed installation or a missing key must not restore a link on rollback.
  const pair = pairedHomeAssistant()
  const { rows: stale } = await tx.execute({
    sql: `SELECT DISTINCT a.id, a.handle FROM local_accounts a JOIN local_identities i ON i.account_id = a.id
      WHERE i.suspended = 0 AND i.issuer GLOB 'ha+*' AND (i.issuer != ? OR i.epoch != ?)`,
    args: [pair?.issuer ?? "", pair?.epoch ?? ""],
  })
  for (const row of stale) {
    await revokeAccountAccess(tx, String(row.id))
    await tx.execute({
      sql: "UPDATE local_identities SET suspended = 1 WHERE account_id = ? AND issuer GLOB 'ha+*'",
      args: [row.id],
    })
    await recordAccountEvent(tx, "provider_changed", null, String(row.handle))
  }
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
      "DELETE FROM local_sessions", "DELETE FROM local_codes",
      "UPDATE local_accounts SET auth_version = auth_version + 1",
      "UPDATE local_identities SET suspended = 1 WHERE issuer GLOB 'ha+*'",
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
  // An outstanding provider code must never cross registrations, even for
  // a new household or a recovery with no active subject left to revoke.
  if (wasOnly && only) await tx.execute("DELETE FROM local_codes")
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
}
