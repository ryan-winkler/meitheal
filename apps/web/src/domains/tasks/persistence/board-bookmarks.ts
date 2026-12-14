import type { Client, Transaction } from "@libsql/client"

type Reader = Pick<Client, "execute">

/** Keep the reservation check on the writer that will allocate the key. */
export async function boardKeyTaken(tx: Transaction, key: string, boardId: string): Promise<boolean> {
  const { rows } = await tx.execute({
    sql: `SELECT 1 FROM task_boards WHERE id <> ? AND (ticket_prefix = ? OR upper(id) = ?)
      UNION ALL SELECT 1 FROM board_key_history WHERE prefix = ? AND board_id <> ? LIMIT 1`,
    args: [boardId, key, key, key, boardId],
  })
  return rows.length !== 0
}

/** Resolve addresses only. The caller must authorize the returned identity before use. */
export async function boardBookmarkId(db: Reader, value: string): Promise<string | null> {
  // UUID paths are already unambiguous. Older generated keys can start with a digit.
  if (!/^[a-z0-9]{2,10}$/i.test(value)) return value
  const key = value.toUpperCase()
  const { rows } = await db.execute({
    sql: `SELECT id FROM task_boards WHERE id = ? OR ticket_prefix = ?
      UNION SELECT board_id AS id FROM board_key_history WHERE prefix = ? LIMIT 2`,
    args: [value, key, key],
  })
  const row = rows[0]
  return rows.length === 1 && typeof row?.id === "string" ? row.id : null
}

/** Include old claims even after deletion. A missing target must never fall through to a namesake. */
export async function ticketBookmark(db: Reader, raw: string, key: string) {
  const [prefix, number] = key.split("-")
  if (!prefix || !number) return null
  const { rows } = await db.execute({
    sql: `WITH candidates(task_id, board_id) AS (
        SELECT t.id, COALESCE(t.task_board_id, legacy.id) FROM tasks t
          LEFT JOIN task_boards legacy ON legacy.storage_encoding = 'legacy_null_v1'
          WHERE t.id = ? OR t.ticket_ref = ?
        UNION SELECT t.id, legacy.id FROM tasks t JOIN task_boards legacy
          ON legacy.storage_encoding = 'legacy_null_v1' AND legacy.ticket_prefix = ?
          WHERE t.task_board_id IS NULL AND t.ticket_number = ?
        UNION SELECT task_id, board_id FROM ticket_key_history WHERE ticket_key = ?
      )
      SELECT c.board_id, t.id, COALESCE(t.ticket_ref, b.ticket_prefix || '-' || t.ticket_number) AS current_key
        FROM candidates c LEFT JOIN task_boards b ON b.id = c.board_id
        LEFT JOIN tasks t ON t.id = c.task_id AND (t.task_board_id = b.id OR
          (t.task_board_id IS NULL AND b.storage_encoding = 'legacy_null_v1')) LIMIT 2`,
    args: [raw, key, prefix, Number(number), key],
  })
  const row = rows[0]
  return rows.length === 1 && typeof row?.id === "string" && typeof row.board_id === "string"
    ? { id: row.id, boardId: row.board_id, currentKey: typeof row.current_key === "string" ? row.current_key : null }
    : null
}
