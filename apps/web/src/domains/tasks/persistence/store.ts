import type { BoardScope, WorkAction } from "../board-scope"
import type { IntegrationScope } from "../board-automation"
import { taskReactionStorageSql } from "../../../../drizzle/migrations/task-reaction-schema.mjs"
import { mkdirSync } from "node:fs"
import path from "node:path";
import type { Client, Transaction } from "@libsql/client"
import type { CalendarSyncState, IntegrationOutcome } from "@meitheal/domain-tasks";
import {
  DATABASE_SCHEMA_VERSION, enableStartupWal, openDatabaseForStartup, withStartupWriteTransaction,
  type DatabaseStartupOptions,
} from "../../../../scripts/database-client.mjs"
import { boardGrantPath, finalizeStartupBoardGrant } from "../../../../scripts/board-grant-journal.mjs"
import { checkInstallation, launchAuthority } from "../../../../scripts/installation.mjs"
import { autoBackupDb } from "../../../../scripts/startup-backup.mjs"
import { applyStartupBoardSchema } from "../../../../scripts/task-schema-startup.mjs"
import { taskTemplateTableSql } from "../../../../drizzle/migrations/task-template-schema.mjs"
import { taskWriteTriggerMetadata, validateExistingTaskWriteTriggers, validateTaskActivityTriggers } from "../../../../drizzle/migrations/task-activity-schema.mjs"
import { nextHouseholdTicketNumberSql } from "../../../../drizzle/migrations/task-board-tickets.mjs"
import { STATUS } from "../../../lib/status-config"
import { guardClientContinuity } from "./continuity-client"
import {
  TaskRepository,
  type ExternalSyncLookup,
  type ExternalSyncMatch,
  type SyncChunkCommitResult,
  type SyncChunkItemError,
  type SyncConfirmationTarget,
  type SyncTaskMutation,
} from "./task-repository"

export type {
  ExternalSyncLookup,
  ExternalSyncMatch,
  SyncChunkCommitResult,
  SyncChunkItemError,
  SyncConfirmationTarget,
  SyncTaskMutation,
}

export interface PersistedTask {
  id: string;
  title: string;
  status: string;
  frameworkPayload: Record<string, unknown>;
  calendarSyncState: CalendarSyncState;
  idempotencyKey: string;
  requestId: string;
  assignedTo: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PersistedTaskResponse {
  task: PersistedTask;
  integration: IntegrationOutcome;
}

let clientSingleton: Client | null = null
let schemaInitialization: Promise<void> | undefined
let initializingDbUrl: string | null = null
let initializingMarkerPath: string | null = null
let startupBackupState = { attempted: false }

/** Latest DB integrity check result — exposed via /api/health */
let dbIntegrityOk = true
/** Current schema version after ensureSchema() completes */
let currentSchemaVersion = 0

/** Get the latest integrity check result */
export function getDbIntegrityStatus(): boolean { return dbIntegrityOk }
/** Get the current schema version */
export function getSchemaVersion(): number { return currentSchemaVersion }

function resolveDbUrl(): string {
  return process.env.MEITHEAL_DB_URL ?? "file:./.data/meitheal.db"
}

function resolveDbPath(dbUrl: string): string | null {
  if (!/^file:/i.test(dbUrl)) return null
  const withoutScheme = dbUrl.slice("file:".length)
  const hashIdx = withoutScheme.indexOf("#")
  const rawRest = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme
  const qIdx = rawRest.indexOf("?")
  const rawPath = qIdx >= 0 ? rawRest.slice(0, qIdx) : rawRest
  const query = qIdx >= 0 ? rawRest.slice(qIdx + 1) : ""
  if (/(?:^|&)mode=memory(?:&|$)/i.test(query)) return null
  let dbPath = rawPath
  if (/^\/\/localhost\//i.test(dbPath)) {
    dbPath = dbPath.slice("//localhost".length)
  } else if (dbPath.startsWith("///")) {
    dbPath = dbPath.slice(2)
  } else if (dbPath.startsWith("//")) {
    return null
  }
  try {
    dbPath = decodeURIComponent(dbPath)
  } catch {
    return null
  }
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith(":memory:")) return null
  return path.isAbsolute(dbPath) ? dbPath : path.join(process.cwd(), dbPath)
}

/**
 * Directory that holds the local SQLite file, for state that belongs beside
 * the database (and inside its backups). Null when the database is remote or in-memory.
 */
export function getLocalDataDirectory(): string | null {
  const dbPath = resolveDbPath(resolveDbUrl())
  return dbPath ? path.dirname(dbPath) : null
}

function ensureFileDbDirectory(dbUrl: string): void {
  const absolutePath = resolveDbPath(dbUrl)
  if (absolutePath) {
    mkdirSync(path.dirname(absolutePath), { recursive: true })
  }
}

function getClient(): Client {
  if (!clientSingleton || initializingDbUrl !== resolveDbUrl()) {
    throw new Error("Meitheal database startup has not completed")
  }
  return clientSingleton
}

/** Governed application SQLite client; continuity is checked at reads and commits. */
export function getPersistenceClient(): Client {
  return guardClientContinuity(getClient())
}

/** Fixed content-free health probe. Never exposes the startup client or accepts SQL. */
export async function probeDatabaseConnectivity(): Promise<void> {
  await getClient().execute("SELECT 1")
}

function toTask(row: Record<string, unknown>): PersistedTask {
  return {
    id: String(row.id),
    title: String(row.title),
    status: String(row.status),
    frameworkPayload:
      typeof row.framework_payload === "string"
        ? (JSON.parse(row.framework_payload) as Record<string, unknown>)
        : (row.framework_payload as Record<string, unknown>) ?? {},
    calendarSyncState: String(row.calendar_sync_state) as CalendarSyncState,
    idempotencyKey: String(row.idempotency_key),
    requestId: String(row.request_id),
    assignedTo: typeof row.assigned_to === "string" ? row.assigned_to : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

const SAFE_SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

async function hasColumn(client: Pick<Client, "execute">, tableName: string, columnName: string): Promise<boolean> {
  if (!SAFE_SQL_IDENTIFIER_RE.test(tableName)) {
    throw new Error(`Invalid SQLite table identifier: ${tableName}`);
  }
  const result = await client.execute(`PRAGMA table_info(${tableName})`);
  return result.rows.some((row) => String((row as Record<string, unknown>).name) === columnName);
}

/**
 * Idempotent schema bootstrap — creates all tables, indexes, and default data.
 * Concurrent requests share one initialization and later calls reuse its result.
 */
export function ensureSchema(options: Omit<DatabaseStartupOptions, "readOnly"> = {}): Promise<void> {
  const url = resolveDbUrl()
  const markerPath = options.markerPath ?? (initializingDbUrl === url ? initializingMarkerPath : null) ?? process.env.MEITHEAL_BOARD_GRANT_PATH ?? boardGrantPath
  if (initializingDbUrl === url && initializingMarkerPath !== markerPath) return Promise.reject(new Error("Meitheal startup marker context changed for the same database"))
  if (initializingDbUrl === url && schemaInitialization) return schemaInitialization
  if (initializingDbUrl !== url) {
    clientSingleton?.close()
    clientSingleton = null
    currentSchemaVersion = 0
    startupBackupState = { attempted: false }
    initializingDbUrl = url
    initializingMarkerPath = markerPath
  }
  const pending = initializeSchema(url, startupBackupState, options).then(({ client, integrityOk, schemaVersion }) => {
    if (schemaInitialization !== pending || resolveDbUrl() !== url) {
      client.close()
      throw new Error("Meitheal database changed during startup")
    }
    clientSingleton = client
    dbIntegrityOk = integrityOk
    currentSchemaVersion = schemaVersion
  }).catch(error => {
    if (schemaInitialization === pending) schemaInitialization = undefined
    throw error
  })
  schemaInitialization = pending
  return pending
}

async function initializeSchema(url: string, backupState: { attempted: boolean }, options: Omit<DatabaseStartupOptions, "readOnly">): Promise<{ client: Client; integrityOk: boolean; schemaVersion: number }> {
  const launch = await launchAuthority()
  ensureFileDbDirectory(url)
  const client = await openDatabaseForStartup(url, { ...options, markerPath: options.markerPath ?? process.env.MEITHEAL_BOARD_GRANT_PATH })
  try {
    await checkInstallation(client, launch)
    if (!backupState.attempted && process.env.MEITHEAL_STARTUP_BACKUP_HANDLED !== "1") {
      backupState.attempted = true
      await autoBackupDb(client)
    }

    let initialRevision: string | null = null
    await withStartupWriteTransaction(client, async tx => {
      await checkInstallation(tx, launch)
      const result = await applyStartupBoardSchema(client, tx, initializeRuntimeTables)
      if (!result.pending.length) await checkInstallation(tx, launch, { enroll: true })
      initialRevision = result.revision
    })
    await finalizeStartupBoardGrant(client, initialRevision)
    // Change SQLite's journal mode after the schema transaction commits.
    await enableStartupWal(client)

    let integrityOk = false
    try {
      const result = await client.execute("PRAGMA integrity_check(1)")
      integrityOk = result.rows[0]?.integrity_check === "ok"
      if (!integrityOk) console.error(`[meitheal] DB INTEGRITY CHECK FAILED: ${result.rows[0]?.integrity_check}`)
    } catch {
      console.error("[meitheal] DB integrity check threw")
    }
    const { rows: [schema] } = await client.execute("SELECT value FROM app_settings WHERE key = 'schema_version'")
    return { client, integrityOk, schemaVersion: Number(schema?.value) }
  } catch (error) {
    client.close()
    throw error
  }
}

async function initializeRuntimeTables(client: Transaction): Promise<void> {
  // Keep the original table names so existing labels and references retain their IDs.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS vikunja_labels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL UNIQUE,
      hex_color TEXT NOT NULL DEFAULT '3f51b5'
    )
  `)
  await client.execute(`
    CREATE TABLE IF NOT EXISTS vikunja_task_labels (
      task_id TEXT NOT NULL,
      label_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, label_id)
    )
  `)

  await client.execute(`
    CREATE TABLE IF NOT EXISTS ha_user_cache (
      user_id TEXT PRIMARY KEY,
      display_name TEXT,
      username TEXT,
      role TEXT NOT NULL DEFAULT 'member',
      is_owner INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      source_fingerprint TEXT NOT NULL,
      verified_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  await client.execute(`
    CREATE INDEX IF NOT EXISTS idx_ha_user_cache_fp ON ha_user_cache(source_fingerprint)
  `)

  await client.execute(`
    CREATE TABLE IF NOT EXISTS domain_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      task_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS integration_attempts (
      attempt_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      integration TEXT NOT NULL,
      request_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL,
      error_code TEXT,
      retry_after_seconds INTEGER,
      response_payload TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(idempotency_key, integration)
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS task_repeat_skips (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      skip_day TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
    )
  `)

  await client.execute(`
    CREATE TABLE IF NOT EXISTS calendar_review (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      binding_id TEXT NOT NULL, destination TEXT NOT NULL,
      generation INTEGER NOT NULL, revision TEXT NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(task_id, binding_id, destination)
    )
  `)

  await client.execute(`
    CREATE TABLE IF NOT EXISTS calendar_reminder_deliveries (
      request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, entity_id TEXT NOT NULL,
      due_ms INTEGER NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
      acknowledged INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0,
      logged INTEGER NOT NULL DEFAULT 0, UNIQUE(task_id, entity_id, due_ms)
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS calendar_confirmations (
      confirmation_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      provider_event_id TEXT,
      source TEXT NOT NULL DEFAULT 'ha.create_event',
      payload TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(task_id, request_id)
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS audit_trail (
      audit_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      event_id TEXT,
      task_id TEXT,
      integration TEXT,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      metadata TEXT,
      created_at INTEGER NOT NULL
    )
  `);

  await client.execute("CREATE INDEX IF NOT EXISTS tasks_request_idx ON tasks(request_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_calendar_sync_state_idx ON tasks(calendar_sync_state)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_created_idx ON tasks(created_at)");
  await client.execute("CREATE INDEX IF NOT EXISTS domain_events_task_idx ON domain_events(task_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS domain_events_request_idx ON domain_events(request_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS domain_events_created_idx ON domain_events(created_at)");
  await client.execute("CREATE INDEX IF NOT EXISTS integration_attempts_task_idx ON integration_attempts(task_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS integration_attempts_request_idx ON integration_attempts(request_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS calendar_confirmations_task_idx ON calendar_confirmations(task_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS calendar_confirmations_request_idx ON calendar_confirmations(request_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS calendar_confirmations_provider_event_idx ON calendar_confirmations(provider_event_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS audit_trail_request_idx ON audit_trail(request_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS audit_trail_task_idx ON audit_trail(task_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS audit_trail_created_idx ON audit_trail(created_at)");

  if (!(await hasColumn(client, "integration_attempts", "updated_at"))) {
    await client.execute("ALTER TABLE integration_attempts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
    await client.execute("UPDATE integration_attempts SET updated_at = created_at WHERE updated_at = 0");
  }

  // Phase 6: UI columns
  if (!(await hasColumn(client, "tasks", "due_date"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN due_date TEXT");
  }
  if (!(await hasColumn(client, "tasks", "labels"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'");
  }

  // Phase 14: Subtasks + Time tracking
  if (!(await hasColumn(client, "tasks", "parent_id"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN parent_id TEXT");
  }
  if (!(await hasColumn(client, "tasks", "time_tracked"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN time_tracked INTEGER NOT NULL DEFAULT 0");
  }

  // Custom fields JSON storage per task
  if (!(await hasColumn(client, "tasks", "custom_fields"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'");
  }

  // Phase 18: Vikunja card parity — extended task fields
  if (!(await hasColumn(client, "tasks", "start_date"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN start_date TEXT");
  }
  if (!(await hasColumn(client, "tasks", "end_date"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN end_date TEXT");
  }
  if (!(await hasColumn(client, "tasks", "progress"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN progress INTEGER NOT NULL DEFAULT 0");
  }
  if (!(await hasColumn(client, "tasks", "color"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN color TEXT");
  }
  // Phase 20: Agile hierarchy — epic/story/task type
  if (!(await hasColumn(client, "tasks", "task_type"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN task_type TEXT NOT NULL DEFAULT 'task'");
  }
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_task_type_idx ON tasks(task_type)");

  // Phase 27: Summary field for card subtitles
  if (!(await hasColumn(client, "tasks", "summary"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN summary TEXT");
  }

  // Phase 29: Task activity log — audit trail (competitive parity: Jira/Asana/Linear)
  await client.execute(`
    CREATE TABLE IF NOT EXISTS task_activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      actor TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    )
  `);
  await client.execute("CREATE INDEX IF NOT EXISTS activity_log_task_id_idx ON task_activity_log(task_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS activity_log_created_at_idx ON task_activity_log(created_at)");

  // Immutable Audit Ledger columns (ADR-0014)
  if (!(await hasColumn(client, "task_activity_log", "actor_type"))) {
    await client.execute("ALTER TABLE task_activity_log ADD COLUMN actor_type TEXT NOT NULL DEFAULT 'user'")
  }
  if (!(await hasColumn(client, "task_activity_log", "event_type"))) {
    await client.execute("ALTER TABLE task_activity_log ADD COLUMN event_type TEXT NOT NULL DEFAULT 'field_change'")
  }
  if (!(await hasColumn(client, "task_activity_log", "summary"))) {
    await client.execute("ALTER TABLE task_activity_log ADD COLUMN summary TEXT")
  }
  if (!(await hasColumn(client, "task_activity_log", "correlation_id"))) {
    await client.execute("ALTER TABLE task_activity_log ADD COLUMN correlation_id TEXT")
  }
  if (!(await hasColumn(client, "task_activity_log", "feed_action"))) {
    await client.execute("ALTER TABLE task_activity_log ADD COLUMN feed_action TEXT")
  }
  if (!(await hasColumn(client, "task_activity_log", "feed_person_key"))) {
    await client.execute("ALTER TABLE task_activity_log ADD COLUMN feed_person_key TEXT")
  }
  await client.execute("CREATE INDEX IF NOT EXISTS activity_log_event_type_idx ON task_activity_log(event_type)")
  await client.execute("CREATE INDEX IF NOT EXISTS activity_log_actor_type_idx ON task_activity_log(actor_type)")

  // Reactions belong to either a task or a comment on that same task.
  await client.batch(taskReactionStorageSql)

  // Phase 31: Recurring tasks — iCal RRULE format (e.g. "FREQ=WEEKLY;BYDAY=MO")
  if (!(await hasColumn(client, "tasks", "recurrence_rule"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN recurrence_rule TEXT");
  }

  // Phase 6: Rolling recurrence anchor — 'due_date' (fixed) or 'completion_date' (rolling)
  if (!(await hasColumn(client, "tasks", "recurrence_anchor"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN recurrence_anchor TEXT NOT NULL DEFAULT 'due_date'");
  }

  // Phase 12: Assignee rotation mode for recurring tasks
  if (!(await hasColumn(client, "tasks", "rotation_mode"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN rotation_mode TEXT");
  }

  // Phase 7: NFC tag ID for physical tag-to-task completion
  if (!(await hasColumn(client, "tasks", "nfc_tag_id"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN nfc_tag_id TEXT");
  }

  // Phase 31: In-task checklists — JSON array of {text, done} items
  if (!(await hasColumn(client, "tasks", "checklists"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN checklists TEXT NOT NULL DEFAULT '[]'");
  }

  // Phase 31: Reminder scheduling — ISO datetime for next reminder
  if (!(await hasColumn(client, "tasks", "reminder_at"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN reminder_at TEXT");
  }

  // Phase 31: Saved filters — user-defined reusable filter combinations
  await client.execute(`
    CREATE TABLE IF NOT EXISTS saved_filters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      query_json TEXT NOT NULL DEFAULT '{}',
      icon TEXT NOT NULL DEFAULT '🔍',
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  await client.execute("CREATE INDEX IF NOT EXISTS saved_filters_position_idx ON saved_filters(position)");

  // Phase 31: Task templates — reusable task blueprints
  // is_habit: 1 = habit template (auto-creates daily recurring tasks)
  await client.execute(taskTemplateTableSql)
  await client.execute("CREATE INDEX IF NOT EXISTS task_templates_position_idx ON task_templates(position)");

  // Habits integration: is_habit column on task_templates (existing DBs)
  if (!(await hasColumn(client, "task_templates", "is_habit"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN is_habit INTEGER NOT NULL DEFAULT 0");
  }
  if (!(await hasColumn(client, "task_templates", "frequency"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN frequency TEXT NOT NULL DEFAULT 'daily'");
  }

  // Habits integration: link tasks back to their source template
  if (!(await hasColumn(client, "tasks", "source_template_id"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN source_template_id TEXT");
  }
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_source_template_id_idx ON tasks(source_template_id)");

  await client.execute("CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_priority_idx ON tasks(priority)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_parent_id_idx ON tasks(parent_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_task_type_idx ON tasks(task_type)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_created_at_idx ON tasks(created_at)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_due_date_idx ON tasks(due_date)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_updated_at_idx ON tasks(updated_at)");
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_reminder_at_idx ON tasks(reminder_at)");

  if (!(await hasColumn(client, "tasks", "source"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'user'");
  }
  if (!(await hasColumn(client, "tasks", "created_by"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN created_by TEXT");
  }

  // Custom (non-HA) users — for families sharing one HA instance
  await client.execute(`
    CREATE TABLE IF NOT EXISTS custom_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#6366f1',
      kind TEXT NOT NULL DEFAULT 'human',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  // An agent assignee is an AI agent that works its tasks through a linked token.
  if (!(await hasColumn(client, "custom_users", "kind"))) {
    await client.execute("ALTER TABLE custom_users ADD COLUMN kind TEXT NOT NULL DEFAULT 'human'");
  }


  // Jira-style task linking — relationship types beyond parent/children
  await client.execute(`
    CREATE TABLE IF NOT EXISTS task_links (
      id TEXT PRIMARY KEY,
      source_task_id TEXT NOT NULL,
      target_task_id TEXT NOT NULL,
      link_type TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (source_task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (target_task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      UNIQUE(source_task_id, target_task_id, link_type)
    )
  `);
  await client.execute("CREATE INDEX IF NOT EXISTS task_links_source_idx ON task_links(source_task_id)");
  await client.execute("CREATE INDEX IF NOT EXISTS task_links_target_idx ON task_links(target_task_id)");

  // Strategic Lenses pivot: Task Context Rules — per-type/per-tag guardrails
  await client.execute(`
    CREATE TABLE IF NOT EXISTS rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      rule_type TEXT NOT NULL DEFAULT 'strategic-lens',
      task_types TEXT NOT NULL DEFAULT '[]',
      tags TEXT NOT NULL DEFAULT '[]',
      lens_ids TEXT NOT NULL DEFAULT '[]',
      ai_scope TEXT NOT NULL DEFAULT '{}',
      constraints TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 100,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  await client.execute("CREATE INDEX IF NOT EXISTS rules_rule_type_idx ON rules(rule_type)")
  await client.execute("CREATE INDEX IF NOT EXISTS rules_priority_idx ON rules(priority)")

  // Strategic Lenses pivot: Framework config overrides (user edits stored as JSON)
  await client.execute(`
    CREATE TABLE IF NOT EXISTS framework_configs (
      id TEXT PRIMARY KEY,
      framework_id TEXT NOT NULL UNIQUE,
      overrides TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS framework_configs_fid_idx ON framework_configs(framework_id)")

  // Custom frameworks: user-created and imported full framework definitions
  await client.execute(`
    CREATE TABLE IF NOT EXISTS custom_frameworks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)

  // Task: task_kind — behavioral classification (replaces task_type hierarchy role)
  if (!(await hasColumn(client, "tasks", "task_kind"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'standard_action'")
    // Migrate existing task_type values → task_kind
    await client.execute("UPDATE tasks SET task_kind = 'standard_action' WHERE task_type IN ('task', 'epic', 'story')")
  }
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_task_kind_idx ON tasks(task_kind)")

  // Domain events: entity_type — discriminator for goal/project/task events
  if (!(await hasColumn(client, "domain_events", "entity_type"))) {
    await client.execute("ALTER TABLE domain_events ADD COLUMN entity_type TEXT NOT NULL DEFAULT 'task'")
  }
  await client.execute("CREATE INDEX IF NOT EXISTS domain_events_entity_type_idx ON domain_events(entity_type)")

  // Task templates: rename is_habit → is_routine, frequency → cadence
  if (!(await hasColumn(client, "task_templates", "is_routine"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN is_routine INTEGER NOT NULL DEFAULT 0")
    // Migrate existing habits
    if (await hasColumn(client, "task_templates", "is_habit")) {
      await client.execute("UPDATE task_templates SET is_routine = is_habit")
    }
  }
  if (!(await hasColumn(client, "task_templates", "cadence"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN cadence TEXT NOT NULL DEFAULT 'daily'")
    // Migrate existing frequency values
    if (await hasColumn(client, "task_templates", "frequency")) {
      await client.execute("UPDATE task_templates SET cadence = frequency")
    }
  }
  if (!(await hasColumn(client, "task_templates", "streak_current"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN streak_current INTEGER NOT NULL DEFAULT 0")
  }
  if (!(await hasColumn(client, "task_templates", "streak_best"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN streak_best INTEGER NOT NULL DEFAULT 0")
  }

  // ─── Phase 04.1b: Bot Orchestration Core — Task Columns ───

  // owner: 'human' (default) or 'bot:<agent_name>'
  if (!(await hasColumn(client, "tasks", "owner"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN owner TEXT NOT NULL DEFAULT 'human'")
  }
  // A task assigned to an agent assignee is owned by that agent ('bot:<name>');
  // every other task is 'human'. Triggers keep this true on every write path,
  // including Home Assistant, bulk edits and imports that never set the column.
  // Static SQL only: the owner expression is repeated so no statement is assembled at run time.
  await client.execute(`CREATE TRIGGER IF NOT EXISTS tasks_owner_on_insert AFTER INSERT ON tasks
    WHEN NEW.owner = 'human' AND NEW.assigned_to IS NOT NULL
      AND COALESCE((SELECT 'bot:' || name FROM custom_users WHERE id = NEW.assigned_to AND kind = 'agent'), 'human') IS NOT 'human'
    BEGIN UPDATE tasks SET owner = COALESCE((SELECT 'bot:' || name FROM custom_users WHERE id = NEW.assigned_to AND kind = 'agent'), 'human') WHERE id = NEW.id; END`)
  await client.execute(`CREATE TRIGGER IF NOT EXISTS tasks_owner_on_assign AFTER UPDATE OF assigned_to ON tasks
    WHEN NEW.assigned_to IS NOT OLD.assigned_to
      AND NEW.owner IS NOT COALESCE((SELECT 'bot:' || name FROM custom_users WHERE id = NEW.assigned_to AND kind = 'agent'), 'human')
    BEGIN UPDATE tasks SET owner = COALESCE((SELECT 'bot:' || name FROM custom_users WHERE id = NEW.assigned_to AND kind = 'agent'), 'human') WHERE id = NEW.id; END`)
  // Tasks assigned before these triggers existed, or with a mismatched bot owner.
  await client.execute(`UPDATE tasks
    SET owner = (SELECT 'bot:' || name FROM custom_users WHERE id = tasks.assigned_to AND kind = 'agent')
    WHERE assigned_to IS NOT NULL
      AND EXISTS (SELECT 1 FROM custom_users WHERE id = tasks.assigned_to AND kind = 'agent')
      AND owner IS NOT (SELECT 'bot:' || name FROM custom_users WHERE id = tasks.assigned_to AND kind = 'agent')`)
  // lock_holder: bot agent name holding the lock (null = unlocked)
  if (!(await hasColumn(client, "tasks", "lock_holder"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN lock_holder TEXT")
  }
  // lock_expires_at: Unix timestamp when the lock auto-expires
  if (!(await hasColumn(client, "tasks", "lock_expires_at"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN lock_expires_at INTEGER")
  }
  // handoff_state: bot orchestration lifecycle state machine
  if (!(await hasColumn(client, "tasks", "handoff_state"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN handoff_state TEXT NOT NULL DEFAULT 'idle'")
  }
  // proposal_json: structured bot proposal for human review
  if (!(await hasColumn(client, "tasks", "proposal_json"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN proposal_json TEXT")
  }
  // proposal_hash: SHA-256 of proposal content for TOCTOU prevention
  if (!(await hasColumn(client, "tasks", "proposal_hash"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN proposal_hash TEXT")
  }
  // agent_scratchpad: ephemeral bot working notes (NEVER returned in API responses)
  if (!(await hasColumn(client, "tasks", "agent_scratchpad"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN agent_scratchpad TEXT")
  }
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_handoff_state_idx ON tasks(handoff_state)")
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_lock_expires_idx ON tasks(lock_expires_at)")

  // ─── Phase 05.1: Schema & Architecture Hardening (PRA-23/24/25/27/30) ───

  // Streak freezes (PRA-30): forgivable missed routines
  if (!(await hasColumn(client, "task_templates", "streak_freezes_used"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN streak_freezes_used INTEGER NOT NULL DEFAULT 0")
  }
  if (!(await hasColumn(client, "task_templates", "streak_freeze_limit"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN streak_freeze_limit INTEGER NOT NULL DEFAULT 3")
  }

  // PRA-13: Time-blocking columns for calendar-driven focus sessions
  // time_block_start/end: ISO 8601 datetime for scheduled focus block
  if (!(await hasColumn(client, "tasks", "time_block_start"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN time_block_start TEXT")
  }
  if (!(await hasColumn(client, "tasks", "time_block_end"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN time_block_end TEXT")
  }

  // PRA-12: Completion history for habit/template tracking
  // JSON array of { date: ISO, completed: boolean } entries
  if (!(await hasColumn(client, "task_templates", "completion_history"))) {
    await client.execute("ALTER TABLE task_templates ADD COLUMN completion_history TEXT NOT NULL DEFAULT '[]'")
  }

  // ─── Phase 06: Eisenhower Matrix — First-class urgency/importance ───

  // urgency: 0-5 (0 = unclassified), indexed for Eisenhower matrix queries
  if (!(await hasColumn(client, "tasks", "urgency"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN urgency INTEGER NOT NULL DEFAULT 0")
    // Backfill: derive urgency from due_date proximity (overdue/due today → 4, has due date → 2, else 0)
    await client.execute(`UPDATE tasks SET urgency = CASE
      WHEN due_date IS NOT NULL AND date(due_date) <= date('now') THEN 4
      WHEN due_date IS NOT NULL AND date(due_date) <= date('now', '+3 days') THEN 3
      WHEN due_date IS NOT NULL THEN 2
      ELSE 0
    END WHERE urgency = 0`)
  }
  // importance: 0-5 (0 = unclassified), indexed for Eisenhower matrix queries
  if (!(await hasColumn(client, "tasks", "importance"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN importance INTEGER NOT NULL DEFAULT 0")
    // Backfill: derive importance from priority (P1=5, P2=4, P3=3, P4=2, P5=1)
    await client.execute(`UPDATE tasks SET importance = CASE
      WHEN priority = 1 THEN 5
      WHEN priority = 2 THEN 4
      WHEN priority = 3 THEN 3
      WHEN priority = 4 THEN 2
      WHEN priority = 5 THEN 1
      ELSE 0
    END WHERE importance = 0`)
  }
  // eisenhower_override: 1 = user manually placed via drag-and-drop, 0 = auto-derived
  if (!(await hasColumn(client, "tasks", "eisenhower_override"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN eisenhower_override INTEGER NOT NULL DEFAULT 0")
  }
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_urgency_idx ON tasks(urgency)")
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_importance_idx ON tasks(importance)")

  // ─── Phase 07: Extended planning features — effort, blocked_by ───

  // effort_minutes: NULL = unestimated, integer = estimated minutes (5/15/30/60/120/240)
  if (!(await hasColumn(client, "tasks", "effort_minutes"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN effort_minutes INTEGER DEFAULT NULL")
  }
  // effort_type: NULL = unclassified, "deep" | "shallow" | "admin"
  if (!(await hasColumn(client, "tasks", "effort_type"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN effort_type TEXT DEFAULT NULL")
  }
  // blocked_by: NULL = not blocked, free-text describing what's blocking
  if (!(await hasColumn(client, "tasks", "blocked_by"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN blocked_by TEXT DEFAULT NULL")
  }

  // Routine Templates: separate from task_templates — owns scheduling + streak logic
  await client.execute(`
    CREATE TABLE IF NOT EXISTS routine_templates (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      cadence TEXT NOT NULL DEFAULT 'daily',
      schedule_config TEXT NOT NULL DEFAULT '{}',
      last_spawned_at INTEGER,
      streak_current INTEGER NOT NULL DEFAULT 0,
      streak_best INTEGER NOT NULL DEFAULT 0,
      streak_freezes_used INTEGER NOT NULL DEFAULT 0,
      streak_freeze_limit INTEGER NOT NULL DEFAULT 3,
      is_active INTEGER NOT NULL DEFAULT 1,
      project_id TEXT,
      goal_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  await client.execute("CREATE INDEX IF NOT EXISTS routine_templates_active_idx ON routine_templates(is_active)")
  await client.execute("CREATE INDEX IF NOT EXISTS routine_templates_cadence_idx ON routine_templates(cadence)")

  // Routine Instances: link tasks to their source routine template with idempotent spawn
  if (!(await hasColumn(client, "tasks", "routine_template_id"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN routine_template_id TEXT")
  }
  if (!(await hasColumn(client, "tasks", "spawned_for_date"))) {
    await client.execute("ALTER TABLE tasks ADD COLUMN spawned_for_date TEXT")
  }
  await client.execute("CREATE INDEX IF NOT EXISTS tasks_routine_template_id_idx ON tasks(routine_template_id)")
  // Unique constraint prevents double-spawn: one instance per template per day
  await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS tasks_routine_spawn_unique_idx ON tasks(routine_template_id, spawned_for_date)")

  const { rows: [runtimeSchema] } = await client.execute("SELECT value FROM app_settings WHERE key = 'schema_version'")
  if (Number(runtimeSchema?.value) >= 28 && await hasColumn(client, "tasks", "task_board_id") && await hasColumn(client, "tasks", "parent_id")) {
    await client.execute("CREATE INDEX IF NOT EXISTS tasks_board_parent_id_idx ON tasks(task_board_id, parent_id)")
  }
  if (Number(runtimeSchema?.value) >= 26) await validateTaskActivityTriggers(client)
  else validateExistingTaskWriteTriggers(await client.execute(taskWriteTriggerMetadata))
  const household = await hasColumn(client, "tasks", "task_board_id") ? "task_board_id IS NULL AND " : ""
  await client.batch([
    `UPDATE tasks SET status = 'pending' WHERE ${household}status = 'todo'`,
    `UPDATE tasks SET status = 'active' WHERE ${household}status = 'in_progress'`,
    `UPDATE tasks SET status = 'complete' WHERE ${household}status = 'done'`,
  ])
}

/** Internal command lookup; the requested operation remains subject to current Board authority. */
export async function findTaskById(taskId: string, scope: BoardScope, operation: WorkAction = "read"): Promise<PersistedTask | null> {
  const repo = new TaskRepository(getClient(), scope)
  const task = operation === "read" ? await repo.findById(taskId) : await repo.findTaskForCommand(taskId, operation as "edit" | "delete" | "propose" | "assign" | "complete" | "move")
  return task ? toTask(task as unknown as Record<string, unknown>) : null
}

export function persistManualCalendarConfirmation(params: {
  taskId: string
  requestId: string
  confirmationId: string
  providerEventId?: string
  payload?: unknown
}, context: IntegrationScope): Promise<{ confirmationId: string, alreadyExisted: boolean }> {
  return new TaskRepository(getClient(), context.scope).persistManualCalendarConfirmation(params, context)
}

export function findTasksByExternalSyncIds(lookup: ExternalSyncLookup, context: IntegrationScope): Promise<Map<string, ExternalSyncMatch>> {
  return new TaskRepository(getClient(), context.scope).findTasksByExternalSyncIds(lookup, context)
}

export function commitSyncMutationChunks(mutations: SyncTaskMutation[], context: IntegrationScope,
  options?: { chunkSize?: number | undefined, signal?: AbortSignal | undefined, review?: { path: string, revision: string } },
): Promise<SyncChunkCommitResult> {
  return new TaskRepository(getClient(), context.scope).commitSyncMutationChunks(mutations, context, options)
}

export function resetPersistenceForTests(): void {
  clientSingleton?.close()
  clientSingleton = null;
  schemaInitialization = undefined
  initializingDbUrl = null
  initializingMarkerPath = null
  startupBackupState = { attempted: false }
  currentSchemaVersion = 0
  dbIntegrityOk = true
}
