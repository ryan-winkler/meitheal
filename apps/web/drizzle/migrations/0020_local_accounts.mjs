import { matchesSql } from "./board-storage-schema.mjs"

export const LOCAL_ACCOUNTS_SCHEMA_VERSION = 30
export const LOCAL_ACCOUNTS_MIGRATION = "0020_local_accounts.mjs"

const schema = {
  auth_installation: `CREATE TABLE auth_installation (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    installation_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('ha','local','standalone')),
    authority TEXT NOT NULL
  ) STRICT`,
  local_accounts: `CREATE TABLE local_accounts (
    id TEXT PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    is_admin INTEGER NOT NULL CHECK(is_admin IN (0, 1)),
    password_hash TEXT,
    auth_version INTEGER NOT NULL DEFAULT 1,
    disabled_at INTEGER
  ) STRICT`,
  local_identity_provider: `CREATE TABLE local_identity_provider (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    issuer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    epoch TEXT NOT NULL
  ) STRICT`,
  local_identities: `CREATE TABLE local_identities (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    account_id TEXT REFERENCES local_accounts(id),
    epoch TEXT NOT NULL,
    suspended INTEGER NOT NULL CHECK(suspended IN (0, 1)),
    CHECK(account_id IS NOT NULL OR suspended = 1),
    PRIMARY KEY (issuer, subject),
    UNIQUE (account_id, issuer)
  ) STRICT`,
  local_assignees: `CREATE TABLE local_assignees (
    account_id TEXT PRIMARY KEY REFERENCES local_accounts(id),
    assignee_id TEXT NOT NULL UNIQUE REFERENCES custom_users(id) ON DELETE CASCADE
  ) STRICT`,
  local_sessions: `CREATE TABLE local_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL REFERENCES local_accounts(id) ON DELETE CASCADE,
    duration TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    renewed_at INTEGER NOT NULL
  ) STRICT`,
  local_sessions_by_account: "CREATE INDEX local_sessions_by_account ON local_sessions(account_id)",
  local_codes: `CREATE TABLE local_codes (
    code_hash TEXT PRIMARY KEY,
    purpose TEXT NOT NULL CHECK(purpose IN ('setup', 'invite', 'recover', 'reset')),
    handle TEXT NOT NULL UNIQUE,
    issuer_id TEXT REFERENCES local_accounts(id),
    expires_at INTEGER NOT NULL
  ) STRICT`,
  local_account_events: `CREATE TABLE local_account_events (
    action TEXT NOT NULL,
    actor_id TEXT,
    handle TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`,
}

export async function readLocalAccountsMigrationState(db) {
  const { rows: [version] } = await db.execute("SELECT value FROM main.app_settings WHERE key = 'schema_version'")
  const current = Number(version?.value) >= LOCAL_ACCOUNTS_SCHEMA_VERSION
  const { rows: ledger } = await db.execute({
    sql: "SELECT name FROM main.__meitheal_migrations WHERE name = ? COLLATE NOCASE",
    args: [LOCAL_ACCOUNTS_MIGRATION],
  })
  if (ledger.length !== (current ? 1 : 0) || (current && ledger[0]?.name !== LOCAL_ACCOUNTS_MIGRATION)) {
    throw new Error("Local account schema markers disagree")
  }
  for (const [name, definition] of Object.entries(schema)) {
    const { rows: [object] } = await db.execute({
      sql: "SELECT sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE", args: [name],
    })
    if (current ? !matchesSql(object?.sql, definition) : object !== undefined) {
      throw new Error(`Unexpected local account object: ${name}`)
    }
  }
  return current
}

export async function applyLocalAccountsMigration(tx) {
  if (await readLocalAccountsMigrationState(tx)) return false
  const { rows: [version] } = await tx.execute("SELECT value FROM main.app_settings WHERE key = 'schema_version'")
  if (Number(version?.value) !== 29) throw new Error("Local accounts require schema 29")
  const now = Date.now()
  await tx.batch([
    ...Object.values(schema),
    { sql: "INSERT INTO __meitheal_migrations(name, applied_at) VALUES (?, ?)", args: [LOCAL_ACCOUNTS_MIGRATION, now] },
    { sql: "UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'schema_version'", args: [String(LOCAL_ACCOUNTS_SCHEMA_VERSION), now] },
  ])
  return readLocalAccountsMigrationState(tx)
}
