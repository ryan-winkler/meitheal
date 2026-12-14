import { providerOnly } from "./installation-mode.mjs"

/**
 * Used only while redeeming a host-approved first administrator code.
 * Reuse the operator UUID so no Board grant, history row or journal changes.
 */
export async function enrollOperatorBoards(tx) {
  const { rows: [operator] } = await tx.execute(`
    SELECT value AS id FROM app_settings WHERE key = 'local_operator_identity'
      AND NOT EXISTS (SELECT 1 FROM local_accounts)
      AND EXISTS (SELECT 1 FROM board_access_grants WHERE principal_type = 'local_operator'
        AND principal_id = app_settings.value AND role = 'owner')
      AND NOT EXISTS (SELECT 1 FROM board_access_grants WHERE principal_type = 'local_operator'
        AND principal_id <> app_settings.value)
  `)
  if (typeof operator?.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operator.id)) {
    throw new Error("Cannot verify the original Board owner. Check the installation and its Board grants before setup.")
  }
  return operator.id
}

// Use the same writer as the grant change. A recovery lock or suspended
// provider may leave an enabled person without an independent sign-in.
export async function eligibleLocalBoardAccounts(tx) {
  const { rows } = await tx.execute({
    sql: `SELECT a.id FROM local_accounts a
      WHERE a.disabled_at IS NULL AND a.password_hash IS NOT NULL AND (
        (? = 0 AND a.password_hash != 'oidc-only') OR EXISTS (
          SELECT 1 FROM local_identities i JOIN local_identity_provider p
            ON p.issuer = i.issuer AND p.epoch = i.epoch
          WHERE i.account_id = a.id AND i.suspended = 0
        )
      )`,
    args: [Number(providerOnly())],
  })
  return rows.map(row => String(row.id))
}

/** Include retired Boards so a future restore still has a working owner. */
export async function canDisableBoardOwner(tx, accountId) {
  const eligible = await eligibleLocalBoardAccounts(tx)
  const { rows } = await tx.execute({
    sql: `SELECT 1 FROM board_access_grants mine
      WHERE mine.principal_type = 'local_operator' AND mine.principal_id = ? AND mine.role = 'owner'
      AND NOT EXISTS (
        SELECT 1 FROM board_access_grants other
        WHERE other.board_id = mine.board_id AND other.principal_type = 'local_operator'
          AND other.role = 'owner' AND other.principal_id <> mine.principal_id
          AND other.principal_id IN (SELECT value FROM json_each(?))
      ) LIMIT 1`,
    args: [accountId, JSON.stringify(eligible)],
  })
  return rows.length === 0
}

// Only after the verified operator redeems the setup code, in the same writer.
export async function adoptOperatorReactions(tx, owner) {
  const { rows } = await tx.execute("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='task_reactions'")
  if (!rows.length) return false
  const result = await tx.execute({
    sql: "UPDATE task_reactions SET owner_key=? WHERE owner_key='local:standalone'",
    args: [owner],
  })
  return result.rowsAffected > 0
}
