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

/** Include retired Boards so a future restore still has a working owner. */
export async function canDisableBoardOwner(tx, accountId) {
  const { rows } = await tx.execute({
    sql: `SELECT 1 FROM board_access_grants mine
      WHERE mine.principal_type = 'local_operator' AND mine.principal_id = ? AND mine.role = 'owner'
      AND NOT EXISTS (
        SELECT 1 FROM board_access_grants other
        JOIN local_accounts account ON account.id = other.principal_id AND account.disabled_at IS NULL
        WHERE other.board_id = mine.board_id AND other.principal_type = 'local_operator'
          AND other.role = 'owner' AND other.principal_id <> mine.principal_id
      ) LIMIT 1`,
    args: [accountId]
  })
  return rows.length === 0
}

// Only after the verified operator redeems the setup code, in the same writer.
export async function adoptOperatorReactions(tx, owner) {
  try {
    const { rows } = await tx.execute("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='task_reactions'")
    if (rows.length) await tx.execute({
      sql: "UPDATE task_reactions SET owner_key=? WHERE owner_key='local:standalone'",
      args: [owner],
    })
  } catch (cause) {
    throw new Error("Cannot transfer operator reactions. Check the original database before retrying setup.", { cause })
  }
}
