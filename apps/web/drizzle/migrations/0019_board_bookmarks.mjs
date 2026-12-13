import { matchesSql } from "./board-storage-schema.mjs"

export const BOARD_BOOKMARKS_SCHEMA_VERSION = 29
export const BOARD_BOOKMARKS_MIGRATION = "0019_board_bookmarks.mjs"

// Deliberately keep only identifiers. Removing a task must not free its old address.
const history = {
  board_key_history: `CREATE TABLE board_key_history (
    prefix TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL REFERENCES task_boards(id) ON DELETE RESTRICT
  ) WITHOUT ROWID`,
  ticket_key_history: `CREATE TABLE ticket_key_history (
    ticket_key TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL REFERENCES task_boards(id) ON DELETE RESTRICT,
    task_id TEXT NOT NULL
  ) WITHOUT ROWID`,
}

const reserved = `EXISTS (SELECT 1 FROM board_key_history
  WHERE prefix = NEW.ticket_prefix AND board_id <> NEW.id)
  OR EXISTS (SELECT 1 FROM task_boards WHERE upper(id) = NEW.ticket_prefix AND id <> NEW.id)`

export const bookmarkTriggers = {
  board_key_reserved_insert: `CREATE TRIGGER board_key_reserved_insert BEFORE INSERT ON task_boards
    WHEN ${reserved}
    BEGIN SELECT RAISE(ABORT, 'Board key is reserved'); END`,
  board_key_history_update: `CREATE TRIGGER board_key_history_update BEFORE UPDATE OF ticket_prefix ON task_boards
    WHEN NEW.ticket_prefix <> OLD.ticket_prefix BEGIN
      SELECT CASE WHEN ${reserved} THEN RAISE(ABORT, 'Board key is reserved') END;
      INSERT INTO board_key_history(prefix, board_id) VALUES (OLD.ticket_prefix, OLD.id)
        ON CONFLICT(prefix) DO NOTHING;
      INSERT INTO ticket_key_history(ticket_key, board_id, task_id)
        SELECT COALESCE(ticket_ref, OLD.ticket_prefix || '-' || ticket_number), OLD.id, id
        FROM tasks WHERE task_board_id = OLD.id OR
          (OLD.storage_encoding = 'legacy_null_v1' AND task_board_id IS NULL AND ticket_number IS NOT NULL)
        ON CONFLICT(ticket_key) DO UPDATE SET task_id = CASE
          WHEN task_id = excluded.task_id AND board_id = excluded.board_id THEN task_id
          ELSE RAISE(ABORT, 'Ticket key is reserved') END;
    END`,
}

export async function readBoardBookmarksMigrationState(db) {
  const { rows: [version] } = await db.execute("SELECT value FROM main.app_settings WHERE key = 'schema_version'")
  const current = Number(version?.value) >= BOARD_BOOKMARKS_SCHEMA_VERSION
  const { rows: ledger } = await db.execute({
    sql: "SELECT name FROM main.__meitheal_migrations WHERE name = ? COLLATE NOCASE",
    args: [BOARD_BOOKMARKS_MIGRATION],
  })
  if (ledger.length !== (current ? 1 : 0) || (current && ledger[0]?.name !== BOARD_BOOKMARKS_MIGRATION)) {
    throw new Error("Board bookmark schema markers disagree")
  }
  for (const [name, definition] of Object.entries({ ...history, ...bookmarkTriggers })) {
    const { rows: [object] } = await db.execute({
      sql: "SELECT sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE", args: [name],
    })
    if (current ? !matchesSql(object?.sql, definition) : object !== undefined) {
      throw new Error(`Unexpected Board bookmark object: ${name}`)
    }
  }
  return current
}

export async function applyBoardBookmarksMigration(tx) {
  if (await readBoardBookmarksMigrationState(tx)) return false
  const { rows: [version] } = await tx.execute("SELECT value FROM main.app_settings WHERE key = 'schema_version'")
  if (Number(version?.value) !== 28) throw new Error("Board bookmarks require schema 28")
  const now = Date.now()
  await tx.batch([
    ...Object.values(history),
    ...Object.values(bookmarkTriggers),
    { sql: "INSERT INTO __meitheal_migrations(name, applied_at) VALUES (?, ?)", args: [BOARD_BOOKMARKS_MIGRATION, now] },
    { sql: "UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'schema_version'", args: [String(BOARD_BOOKMARKS_SCHEMA_VERSION), now] },
  ])
  return readBoardBookmarksMigrationState(tx)
}
