import { selectableCollectionId, readCalDAVProfile } from "./caldav-collections"
import { CALDAV_RULE_WARNING } from "./calendar-sync-result"
import { serializeCalendarDelivery } from "./calendar-delivery"
import { CALENDAR_ENTITY_SETTINGS, configuredCalendarEntityIds } from "./resolve-calendar-entities"
import { calendarModeForEntity, decodeCalendarSetting, hasCalendarSyncOptOut, ticketDetailsEnabled } from "./calendar-policy"
import { calendarExportWindow } from "./calendar-event-dates"
import { createHash } from "node:crypto"
import { homeAssistantWorkLink } from "@lib/ha-app-link"
import {
  isMeithealOriginatedEvent,
  normalizeCalendarDescription,
} from "./calendar-event-identity"
import {
  guardWorkPersistence,
  resolveIntegrationScope,
  validateIntegrationScope,
  validateTaskOperation,
  TaskRepository,
  canReadBoardAggregate,
  readWorkDestinations,
  validateBoardScope,
  BoardOperationError,
  type BoardScope,
  type WorkOperation,
  type IntegrationScope,
  type WorkBinding,
} from "@domains/tasks"
/**
 * Calendar Bridge — Multi-Calendar Bi-Directional Sync
 *
 * Syncs Meitheal tasks with multiple HA calendar entities simultaneously:
 *   - HA calendar → Meitheal: entity state changes trigger event fetch
 *   - Meitheal → HA: task due dates can create a single unmanaged event
 *
 * Supports:
 *   - Multiple calendar entities syncing concurrently
 *   - Configurable sync interval per entity (or global)
 *   - CalDAV external calendars (caldav-client.ts)
 *   - Write-back deduplication and all-day event handling
 *
 * @domain calendar
 * @bounded-context integration
 */
import {
  onEntityChange,
  listCalendarEvents, calendarSnapshot,
  dispatchCalendarEvent,
  calendarCreationAvailable,
  emitCalendarSynced,
  type CalendarEvent
} from "../ha"
import { createLogger, defaultRedactionPatterns } from "@meitheal/domain-observability"
import { acceptsCalendarDate, calendarDecisions, type CalendarDecision, type SyncTaskMutation } from "@domains/tasks"
import { haEventOperationAllowed } from "../../lib/webhook-dispatcher"
import { isClosedStatus, isDoneStatus, STATUS } from "../../lib/status-config"
import {
  calendarDayFromInput,
  calendarToday,
  calendarEventDay,
  compareCalendarStarts, calendarOccurrenceStartKey,
  formatTimeInZone,
  normalizeCalendarEventSummary
} from "../../lib/date"
import { expandRRuleOccurrences, inferRRuleFromDates, normalizeRRule } from "./recurrence"

const logger = createLogger({
  service: "meitheal-web",
  env: process.env.NODE_ENV ?? "development",
  minLevel: "info",
  enabledCategories: ["ha", "calendar"],
  redactPatterns: defaultRedactionPatterns,
  auditEnabled: false
})
const SYS_REQ = "ha-system"

/**
 * Strip outbound enriched description metadata so it doesn't loop back on inbound sync.
 * Removes: "Added from Meitheal" attribution, 📋/Status/Priority line, 🏷️ labels,
 * 📝 Checklist header + ✅/☐ items — everything buildCalendarDescription appends.
 */
function stripMeithealAttribution(desc: string | null | undefined): string | null {
  const normalized = normalizeCalendarDescription(desc)
  if (!normalized) return null
  const lines = normalized.split("\n").filter((line) => {
    const t = line.trim()
    if (!t) return true // preserve blank lines in user content
    if (/^Added from Meitheal$/i.test(t)) return false
    if (/^Open\s+(?:(?:[A-Z0-9]{2,10}-[1-9]\d*|Task)\s+)?in\s+Meitheal:/i.test(t)) return false
    if (/^📋\s/.test(t)) return false // ticket key + status + priority line
    if (/^🏷️\s/.test(t)) return false // labels line
    if (/^📝\s*Checklist\b/.test(t)) return false // checklist header
    if (/^\s*(✅|☐)\s/.test(t)) return false // checklist items
    if (/^Status:\s/.test(t)) return false // bare status line
    return true
  })
  return lines.join("\n").trim() || null
}

/** Sync direction — matches Grocy bridge pattern */
export type CalendarSyncMode = "import" | "export" | "bidirectional"
export interface CalendarSyncCounts {
  created: number
  updated: number
  total: number
  skipped?: string
  failed?: string
  unsupportedRule?: boolean
}

export interface CalendarSyncConfig {
  bindingId: string
  generation: number
  entityId: string
  syncEnabled: boolean
  syncMode: CalendarSyncMode // per-entity direction control
  writeBack: boolean // legacy compat — derived from syncMode at runtime
  writeTicketDetails?: boolean // include blank line + MTH key + link (default true on bidirectional/export)
  syncIntervalMs: number
}

export interface CalendarSyncStatusEntity {
  bindingId: string
  generation: number
  entityId: string
  source: "ha" | "caldav"
  syncMode: CalendarSyncMode
  writeBack: boolean
  writeTicketDetails?: boolean
  syncIntervalMs: number
  committed: number | null
  lastSuccessAt: number | null
  lastSyncAt: number | null
  lastSyncEventCount: number | null
  lastSyncError: string | null
  unsupportedRule?: boolean
}

/** Per-entity sync state — tracks timer, unsubscribers, and metadata */
interface EntitySyncState {
  config: CalendarSyncConfig
  timer: ReturnType<typeof setInterval> | null
  unsubscribers: (() => void)[]
  abortController: AbortController
  committed: number | null
  lastSuccessAt: number | null
  lastSyncAt: number | null
  lastSyncEventCount: number | null
  lastSyncError: string | null
  consecutiveFailures: number
}

/** Hard cap: prevent runaway entity registration (memory safety) */
export const MAX_HA_CALENDAR_BINDINGS = 10
const CALENDAR_MAX_CONCURRENCY = 2

async function runWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, maxConcurrency), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++
        try {
          results[idx] = { status: "fulfilled", value: await worker(items[idx]!) }
        } catch (reason) {
          results[idx] = { status: "rejected", reason }
        }
      }
    })
  )
  return results
}

/** Sync timeout per entity — prevents hung syncs from blocking forever */
const SYNC_TIMEOUT_MS = 30_000

/** Map of entityId → sync state for multi-calendar support */
const activeSyncs = new Map<string, EntitySyncState>()
// Retain only the binding and generation of approved jobs that did not fit.
const waitingForCapacity = new Map<string, number>()

// Cached persistence refs — avoids repeated dynamic imports in hot sync path
let _storeModule: typeof import("@domains/tasks") | null = null
async function getStoreModule() {
  if (!_storeModule) _storeModule = await import("@domains/tasks")
  return _storeModule
}

/** Ensure schema via store's per-client singleton bootstrap */
async function ensureSchemaOnce() {
  const mod = await getStoreModule()
  await mod.ensureSchema()
}

/** Manual requests and timer ticks skip a busy source. A new registration can
 * wait for its predecessor to release the binding without polling the provider. */
const syncingEntities = new Map<string, Promise<void>>()

function beginImport(running: Map<string, Promise<void>>, id: string) {
  let finish!: () => void
  running.set(id, new Promise<void>(resolve => { finish = resolve }))
  return () => {
    running.delete(id)
    finish()
  }
}

/** Debounce timers — stored separately so stopSingleEntitySync can cancel them */
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Simple trailing debounce with cancellation — returns [debouncedFn, cancelFn] */
function debounceWithCancel<T extends (...args: unknown[]) => unknown>(
  fn: T,
  delayMs: number,
  key: string
): [(...args: Parameters<T>) => void, () => void] {
  const debouncedFn = (...args: Parameters<T>) => {
    const existing = debounceTimers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      debounceTimers.delete(key)
      fn(...args)
    }, delayMs)
    debounceTimers.set(key, timer)
  }
  const cancelFn = () => {
    const timer = debounceTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      debounceTimers.delete(key)
    }
  }
  return [debouncedFn, cancelFn]
}

async function calendarContext(
  config: Pick<CalendarSyncConfig, "bindingId" | "generation" | "entityId">,
  originatingActor?: BoardScope,
  originatingOperation?: WorkOperation
): Promise<IntegrationScope> {
  const mod = await getStoreModule()
  const result = await resolveIntegrationScope(
    mod.getPersistenceClient(),
    config.bindingId,
    config.generation,
    { resource: "task", action: "read" },
    originatingActor,
    originatingOperation
  )
  if (
    !result.ok ||
    result.value.binding.purpose !== "calendar.sync" ||
    result.value.binding.integration !== "calendar" ||
    result.value.binding.sourceId !== config.entityId
  )
    throw new Error("Calendar binding is unavailable")
  return result.value
}

/**
 * Start simultaneous sync for multiple HA calendar entities.
 * Replaces any previously active syncs.
 */
export async function startMultiCalendarSync(configs: CalendarSyncConfig[], options: { background?: boolean } = {}): Promise<void> {
  await ensureSchemaOnce()
  const enabled: CalendarSyncConfig[] = []
  for (const config of configs) {
    if (!config.syncEnabled) continue
    try {
      await calendarContext(config)
      enabled.push(config)
    } catch {
      /* unavailable bindings remain inactive */
    }
  }

  // Memory safety: cap entity count to prevent runaway resource usage
  if (enabled.length > MAX_HA_CALENDAR_BINDINGS) {
    logger.log("warn", {
      event: "calendar.sync.entity_cap",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `Too many calendar entities (${enabled.length}). Capping at ${MAX_HA_CALENDAR_BINDINGS} to prevent memory issues.`,
      metadata: { requested: enabled.length, cap: MAX_HA_CALENDAR_BINDINGS }
    })
  }

  waitingForCapacity.clear()
  for (const config of enabled.slice(MAX_HA_CALENDAR_BINDINGS))
    waitingForCapacity.set(config.bindingId, config.generation)
  const capped = enabled.slice(0, MAX_HA_CALENDAR_BINDINGS)
  for (const id of activeSyncs.keys()) {
    if (!capped.some(config => config.bindingId === id)) stopSingleEntitySync(id)
  }
  const changed: EntitySyncState[] = []
  for (const config of capped) {
    const current = activeSyncs.get(config.bindingId)
    if (current && JSON.stringify(current.config) === JSON.stringify(config)) continue
    stopSingleEntitySync(config.bindingId)
    changed.push(startSingleEntitySync(config, true))
  }

  logger.log("info", {
    event: "calendar.sync.multi_started",
    domain: "calendar",
    component: "calendar-bridge",
    request_id: SYS_REQ,
    message: `Multi-calendar sync started for ${capped.length} entities`,
    metadata: { entities: capped.map((c) => c.entityId) }
  })

  const inbound = changed.filter(({ config }) => config.syncMode !== "export" && config.syncIntervalMs > 0)
  const firstPass = runWithConcurrency(inbound, CALENDAR_MAX_CONCURRENCY, async state => {
    try {
      await firstHAImport(state)
    } catch (err) {
      logger.log("error", {
        event: "calendar.sync.initial_failed",
        domain: "calendar",
        component: "calendar-bridge",
        request_id: SYS_REQ,
        message: "Calendar operation failed; check binding, provider access and database health"
      })
    }
  }).then(() => {})
  if (!options.background) await firstPass
}

/**
 * Legacy single-entity start — wraps into multi-calendar API.
 * Kept for backward compatibility with existing API routes.
 */
export async function startCalendarSync(
  config: CalendarSyncConfig,
  approvedContext?: IntegrationScope
): Promise<void> {
  await ensureSchemaOnce()
  if (config.syncEnabled) await calendarContext(config)
  if (
    approvedContext &&
    (approvedContext.binding.id !== config.bindingId ||
      approvedContext.binding.generation !== config.generation ||
      !(
        await validateIntegrationScope(
          approvedContext,
          (await getStoreModule()).getPersistenceClient(),
          { resource: "task", action: "read" }
        )
      ).ok)
  )
    throw new Error("Calendar approval is unavailable")
  const existing = activeSyncs.get(config.bindingId)
  if (config.syncEnabled && !existing && activeSyncs.size >= MAX_HA_CALENDAR_BINDINGS)
    throw new Error("Home Assistant calendar capacity reached")
  waitingForCapacity.delete(config.bindingId)
  if (existing) stopSingleEntitySync(config.bindingId)
  if (!config.syncEnabled) return
  startSingleEntitySync(config, false)
}

/** Arm periodic full-sync intervals for registered inbound entities (wrapped in error boundary). */
function armPendingEntityIntervals(): void {
  for (const [entityId, state] of activeSyncs) {
    if (
      state.config.syncMode === "export" ||
      state.config.syncIntervalMs <= 0 ||
      state.timer !== null
    ) {
      continue
    }
    state.timer = setInterval(() => {
      if (activeSyncs.get(entityId) !== state) return
      syncEntityFromHA(entityId).catch((err) => {
        logger.log("error", {
          event: "calendar.sync.interval_error",
          domain: "calendar",
          component: "calendar-bridge",
          request_id: SYS_REQ,
          message: "Calendar operation failed; check binding, provider access and database health"
        })
      })
    }, state.config.syncIntervalMs)
  }
}

async function firstHAImport(state: EntitySyncState) {
  const { bindingId } = state.config
  const previous = syncingEntities.get(bindingId)
  if (previous) await previous
  if (activeSyncs.get(bindingId) !== state || state.config.syncIntervalMs <= 0) return
  await syncEntityFromHA(bindingId)
}

/** Internal: start sync for a single entity */
function startSingleEntitySync(config: CalendarSyncConfig, deferInitialSync = false): EntitySyncState {
  const state: EntitySyncState = {
    config,
    timer: null,
    unsubscribers: [],
    abortController: new AbortController(),
    committed: null,
    lastSuccessAt: null,
    lastSyncAt: null,
    lastSyncEventCount: null,
    lastSyncError: null,
    consecutiveFailures: 0
  }

  // Export-only entities don't need inbound machinery — they push on task save only
  if (config.syncMode !== "export" && config.syncIntervalMs > 0) {
    // Subscribe to state changes — debounced to avoid sync churn from frequent entity updates
    const [debouncedSync, cancelDebounce] = debounceWithCancel(
      async () => {
        if (activeSyncs.get(config.bindingId) !== state) return
        logger.log("info", {
          event: "calendar.sync.entity_changed",
          domain: "calendar",
          component: "calendar-bridge",
          request_id: SYS_REQ,
          message: `Calendar entity ${config.entityId} changed — syncing (debounced)`
        })
        try {
          await syncEntityFromHA(config.bindingId)
        } catch (err) {
          logger.log("error", {
            event: "calendar.sync.entity_change_failed",
            domain: "calendar",
            component: "calendar-bridge",
            request_id: SYS_REQ,
            message: "Calendar operation failed; check binding, provider access and database health"
          })
        }
      },
      10_000,
      `entity-change-${config.bindingId}`
    )
    const unsub = onEntityChange(config.entityId, debouncedSync)
    // Store cancel function so stopSingleEntitySync can clean up the pending timer
    state.unsubscribers.push(unsub, cancelDebounce)
  }

  activeSyncs.set(config.bindingId, state)
  armPendingEntityIntervals()

  // Initial inbound sync (skipped for export-only via mode guard in syncEntityFromHA)
  if (!deferInitialSync && config.syncMode !== "export" && config.syncIntervalMs > 0) {
    firstHAImport(state).catch((err) => {
      logger.log("error", {
        event: "calendar.sync.initial_failed",
        domain: "calendar",
        component: "calendar-bridge",
        request_id: SYS_REQ,
        message: "Calendar operation failed; check binding, provider access and database health"
      })
    })
  }

  logger.log("info", {
    event: "calendar.sync.entity_started",
    domain: "calendar",
    component: "calendar-bridge",
    request_id: SYS_REQ,
    message: `Calendar sync started for ${config.entityId} (mode: ${config.syncMode}, interval: ${config.syncIntervalMs}ms, writeBack: ${config.writeBack})`,
    metadata: {
      entity_id: config.entityId,
      sync_mode: config.syncMode,
      write_back: config.writeBack,
      interval_ms: config.syncIntervalMs
    }
  })
  return state
}

/**
 * Sync events FROM all configured HA calendars TO Meitheal.
 * Manual retry resets failure backoff; background triggers retain it.
 * Returns aggregated results across all entities, including committed partial work.
 */
export async function syncFromHA(
  overrideBindingId?: string,
  originatingActor?: BoardScope,
  originatingOperation: WorkOperation = { resource: "task", action: "edit" }
): Promise<CalendarSyncCounts> {
  if (originatingActor && !overrideBindingId)
    return { created: 0, updated: 0, total: 0, skipped: "Select a Calendar binding" }
  // If a specific entity is requested, sync just that one
  if (overrideBindingId) {
    return syncEntityFromHA(overrideBindingId, true, originatingActor, originatingOperation)
  }

  // If no entities configured, return empty
  if (activeSyncs.size === 0) {
    logger.log("warn", {
      event: "calendar.sync.no_entities",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: "syncFromHA called with no entities configured"
    })
    throw new Error("No active calendar sync is configured")
  }

  // Sync configured entities with bounded concurrency (max 2 concurrent workers)
  const results = await runWithConcurrency(
    Array.from(activeSyncs.keys()),
    CALENDAR_MAX_CONCURRENCY,
    (bindingId) => syncEntityFromHA(bindingId, true, originatingActor, originatingOperation)
  )

  const aggregated: CalendarSyncCounts = { created: 0, updated: 0, total: 0 }
  let failures = 0
  for (const result of results) {
    if (result.status === "fulfilled") {
      aggregated.created += result.value.created
      aggregated.updated += result.value.updated
      aggregated.total += result.value.total
      if (result.value.failed || result.value.skipped) failures++
    } else {
      failures++
    }
  }
  if (failures > 0) aggregated.failed = `${failures} calendar(s) failed or skipped`

  logger.log(failures > 0 ? "warn" : "info", {
    event: failures > 0 ? "calendar.sync.multi_incomplete" : "calendar.sync.multi_complete",
    domain: "calendar",
    component: "calendar-bridge",
    request_id: SYS_REQ,
    message: `Multi-calendar sync: ${aggregated.created} created, ${aggregated.updated} updated from ${aggregated.total} events across ${activeSyncs.size} calendars; ${failures} failed or skipped`
  })

  return aggregated
}

/**
 * Sync events FROM a single HA calendar entity TO Meitheal.
 * Merges calendar events into the tasks table with deduplication
 * via the calendar_confirmations table (keyed by provider_event_id).
 */
async function syncEntityFromHA(
  bindingId: string,
  manualRetry = false,
  originatingActor?: BoardScope,
  originatingOperation?: WorkOperation
): Promise<CalendarSyncCounts> {
  // Mode guard — export-only calendars skip inbound sync
  const state = activeSyncs.get(bindingId)
  if (!state)
    return { created: 0, updated: 0, total: 0, skipped: "Calendar binding is unavailable" }
  const entityId = state.config.entityId
  if (state?.config.syncMode === "export") {
    logger.log("debug", {
      event: "calendar.sync.skipped_export_only",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `Inbound sync skipped for ${entityId} — export-only mode`,
      metadata: { sync_mode: "export" }
    })
    return { created: 0, updated: 0, total: 0, skipped: "export-only calendar" }
  }

  // Concurrency guard — skip if already syncing this entity
  if (syncingEntities.has(bindingId)) {
    logger.log("debug", {
      event: "calendar.sync.skipped_concurrent",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `Sync already in progress for ${entityId} — skipping`
    })
    return { created: 0, updated: 0, total: 0, skipped: "sync already running" }
  }
  if (state && manualRetry) state.consecutiveFailures = 0
  const finish = beginImport(syncingEntities, bindingId)
  let timeout: ReturnType<typeof setTimeout> | undefined

  try {
    // Wrap in timeout to prevent hung syncs from blocking indefinitely
    const result = await Promise.race([
      _syncEntityFromHAInner(state, originatingActor, originatingOperation),
      new Promise<CalendarSyncCounts>(
        (_, reject) =>
          (timeout = setTimeout(
            () => reject(new Error(`Sync timeout after ${SYNC_TIMEOUT_MS}ms`)),
            SYNC_TIMEOUT_MS
          ))
      )
    ])
    // This wrapper is the single owner of failure accounting, including partial merges.
    if (state && !result.skipped) {
      state.lastSyncAt = Date.now()
      state.committed = result.created + result.updated
      if (!result.failed) state.lastSuccessAt = state.lastSyncAt
      state.lastSyncEventCount = result.total
      state.lastSyncError = result.failed
        ? "Calendar sync incomplete; check binding, provider access and database health"
        : null
      state.consecutiveFailures = result.failed ? state.consecutiveFailures + 1 : 0
    }
    return result
  } catch (err) {
    // Timeout or unexpected error — still update state
    if (state) {
      state.lastSyncError =
        "Calendar sync failed; check binding, provider access and database health"
      state.lastSyncAt = Date.now()
      state.committed = null
      state.consecutiveFailures++
    }
    logger.log("error", {
      event: "calendar.sync.timeout_or_error",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: "Calendar operation failed; check binding, provider access and database health"
    })
    throw err
  } finally {
    clearTimeout(timeout)
    finish()
  }
}

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

interface SyncedTaskFields {
  title: unknown
  due_date: unknown
  start_date: unknown
  end_date: unknown
  status: unknown
  task_kind: unknown
  recurrence_rule: unknown
  idempotency_key: unknown
  source?: unknown
  created_by?: unknown
}

function importedCalendarFields(task: SyncedTaskFields | undefined, bindingId?: string): boolean {
  if (!task) return false
  // Recorded creator provenance identifies new common-engine imports; legacy keys
  // remain a compatibility input only after an exact binding-owned link was proven.
  return (
    Boolean(bindingId && task.source === "automation" && task.created_by === bindingId) ||
    /^(cal-sync-|caldav-sync-)/.test(String(task.idempotency_key ?? ""))
  )
}

async function readSyncedTaskFields(
  context: IntegrationScope,
  taskIds: string[]
): Promise<Map<string, SyncedTaskFields>> {
  const mod = await getStoreModule(),
    client = mod.getPersistenceClient(),
    repo = new TaskRepository(client, context.scope),
    rows = new Map<string, SyncedTaskFields>()
  for (const id of new Set(taskIds)) {
    const task = await repo.findById(id)
    if (
      task &&
      (!context.originatingActor ||
        (await validateTaskOperation(
          client,
          context.originatingActor,
          id,
          context.originatingOperation?.resource === "task"
            ? context.originatingOperation
            : { resource: "task", action: "read" }
        )))
    )
      rows.set(id, task as unknown as SyncedTaskFields)
  }
  if (!(await validateIntegrationScope(context, client, { resource: "task", action: "read" })).ok)
    throw new Error("Calendar binding changed")
  return rows
}

interface PreviousSyncedFields {
  title?: string | undefined
  start?: string | undefined
  end?: string | null | undefined
  rrule?: string | null | undefined
  location?: string | null | undefined
  inferredRrule?: string | undefined
  series?: boolean | undefined
}

function readPreviousSyncedFields(payload: string | null): PreviousSyncedFields | null {
  if (!payload) return null
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>
    const text = (value: unknown) => (typeof value === "string" ? value : undefined)
    return {
      title: text(parsed.summary),
      location: text(parsed.location) ?? null,
      start: text(parsed.start) ?? text(parsed.dtstart),
      end: text(parsed.effective_end) ?? text(parsed.end) ?? text(parsed.dtend) ?? null,
      rrule: "rrule" in parsed ? (text(parsed.rrule) ?? null) : undefined,
      inferredRrule: text(parsed.inferred_rrule),
      series: parsed.series === true
    }
  } catch {
    return null
  }
}

/**
 * The payload a closed task's confirmation keeps. A completed or archived task is frozen, so a
 * calendar rename or edit is not applied to it. The confirmation must then keep the baseline
 * the task was last updated from; advancing it would make the unchanged task look edited by
 * hand, and it would stop following the calendar when the series reopens. Payloads saved
 * before sync recorded the rule (no "rrule" key) adopt the first payload this release writes.
 * The occurrence list is the exception: it always follows the latest calendar response.
 */
function baselinePayload(
  current: SyncedTaskFields | undefined,
  plan: { status?: string | undefined },
  previousPayload: string | null,
  nextPayload: string
): string {
  if (!current || !previousPayload) return nextPayload
  const frozen = isClosedStatus(String(current.status ?? "")) && plan.status === undefined
  const previous = readPreviousSyncedFields(previousPayload)
  if (!frozen || previous === null || previous.rrule === undefined) return nextPayload
  // The task fields stay at their baseline, but the calendar's occurrence list is display data
  // for the month grid, so it follows the latest response.
  try {
    const kept = JSON.parse(previousPayload) as Record<string, unknown>
    const latest = JSON.parse(nextPayload) as Record<string, unknown>
    if ("occurrences" in latest) kept.occurrences = latest.occurrences
    else delete kept.occurrences
    for (const key of ["entity_id", "calendar_href", "calendar", "series"]) {
      if (key in latest) kept[key] = latest[key]
    }
    return JSON.stringify(kept)
  } catch {
    return nextPayload
  }
}

/**
 * Decide which task fields an inbound calendar change may update, so sync does not
 * overwrite a title, date or rule edited in Meitheal. A field follows the calendar
 * while it still equals what the calendar sent last time. A completed repeating
 * calendar event reopens when the calendar's next occurrence comes up, so the
 * calendar stays the one source of repeats.
 */
export function planInboundCalendarUpdate(
  current: SyncedTaskFields | undefined,
  previousPayload: string | null,
  incoming: {
    title: string
    start: string
    end: string | null
    location?: string | undefined
    recurrenceRule: string | null
    repeats: boolean
    /** Starts of every occurrence of the series in the sync window. */
    occurrenceStarts?: readonly string[] | undefined
  },
  opts: { timezone: string; bindingId?: string }
): Partial<Extract<SyncTaskMutation, { kind: "update" }>> {
  if (!current) return {}
  const previous = readPreviousSyncedFields(previousPayload)
  const unchanged = (value: unknown, synced: string | null | undefined) =>
    previous !== null && synced !== undefined && String(value ?? "") === String(synced ?? "")
  // Releases before series grouping saved one payload per occurrence (no "rrule" key) and
  // moved due_date to whichever occurrence synced last, often four weeks out. Such a due
  // date still follows the calendar when it is one of the series' occurrences, and start
  // and end dates that release never wrote are filled in.
  const legacyPayload = previous !== null && previous.rrule === undefined
  const legacyDueFollows =
    legacyPayload &&
    current.due_date != null &&
    (incoming.occurrenceStarts ?? []).includes(String(current.due_date))

  const kind = String(current.task_kind ?? "standard_action")
  // Only a task that sync itself imported becomes a calendar event. A household task
  // that was pushed to a calendar, or matched by title, keeps its kind.
  const importedBySync = importedCalendarFields(current, opts.bindingId)
  const nextKind = importedBySync && kind === "standard_action" ? "calendar_event" : kind
  const calendarOwned = nextKind === "calendar_event"
  const plan: Partial<Extract<SyncTaskMutation, { kind: "update" }>> = {}

  if (calendarOwned && unchanged(current.title, previous?.title)) plan.title = incoming.title
  if (unchanged(current.due_date, previous?.start) || legacyDueFollows) {
    plan.dueDate = incoming.start
    plan.updateDueDate = true
  }
  if ((unchanged(current.start_date, previous?.start) || (legacyPayload && current.start_date == null)) &&
      (unchanged(current.end_date, previous?.end) || (legacyPayload && current.end_date == null))) {
    plan.startDate = incoming.start
    plan.endDate = incoming.end
  }
  if (nextKind !== kind) plan.taskKind = nextKind
  // Before sync recorded the rule it applied, an empty rule may adopt the calendar's.
  const ruleFollows =
    previous?.rrule === undefined
      ? current.recurrence_rule == null
      : unchanged(current.recurrence_rule, previous.rrule)
  if (calendarOwned && ruleFollows) {
    plan.recurrenceRule = incoming.recurrenceRule
    plan.replaceRecurrenceRule = true
  }
  const previousDay = previous?.start ? calendarDayFromInput(previous.start, opts.timezone) : null
  const incomingDay = calendarDayFromInput(incoming.start, opts.timezone)
  // Older rows can hold alias statuses ("done"); archived and cancelled tasks are closed too.
  const completed = isDoneStatus(String(current.status ?? ""))
  const closed = isClosedStatus(String(current.status ?? ""))
  // A completion made under the previous release's rules is not undone on upgrade: the
  // first payload this release writes becomes the baseline, and the task reopens at the
  // occurrence after that.
  if (
    importedBySync &&
    calendarOwned &&
    incoming.repeats &&
    completed &&
    !legacyPayload &&
    previousDay &&
    incomingDay &&
    incomingDay > previousDay
  ) {
    plan.status = STATUS.PENDING
  }
  if (closed && plan.status === undefined) {
    // Changing fields on a task that remains closed would return it to the Done lane.
    delete plan.title
    delete plan.dueDate
    delete plan.updateDueDate
    delete plan.startDate
    delete plan.endDate
    delete plan.recurrenceRule
    delete plan.replaceRecurrenceRule
    delete plan.taskKind
  }
  if (importedBySync && calendarOwned && (!closed || plan.status) && previous &&
      previous.location !== (incoming.location ?? null)) {
    plan.eventLocation = { previous: previous.location ?? null, next: incoming.location ?? null }
  }
  // The commit writes each planned field only while it still holds the value read here.
  const snapshot = (value: unknown) =>
    value === undefined ? null : (value as string | number | bigint | null)
  plan.expected = {
    title: snapshot(current.title),
    status: snapshot(current.status),
    dueDate: snapshot(current.due_date),
    startDate: snapshot(current.start_date),
    endDate: snapshot(current.end_date),
    recurrenceRule: snapshot(current.recurrence_rule),
    taskKind: snapshot(current.task_kind)
  }
  return plan
}

async function readSourceTimezone(
  client: ReturnType<Awaited<ReturnType<typeof getStoreModule>>["getPersistenceClient"]>
): Promise<string> {
  try {
    const res = await client.execute({
      sql: "SELECT value FROM settings WHERE key = 'timezone' LIMIT 1",
      args: []
    })
    if (res.rows.length > 0) {
      let raw: unknown = res.rows[0]?.value
      if (typeof raw === "string") {
        try {
          raw = JSON.parse(raw)
        } catch {
          /* legacy plain string */
        }
        if (typeof raw === "string" && raw.trim()) {
          new Intl.DateTimeFormat("en", { timeZone: raw.trim() })
          return raw.trim()
        }
      }
    }
  } catch {
    /* ignore invalid/missing timezone setting */
  }
  return "Europe/Dublin"
}

/** Imported ticket dates include their last day. A timed event can have no end. */
function ticketEnd(start: string, end: string | undefined, lastDay: string): string | null {
  return DATE_ONLY_PATTERN.test(start.trim()) ? lastDay : end || null
}

export interface SeriesOccurrenceEntry {
  originalStart?: string | undefined
  start: string
  end?: string | undefined
  effectiveEndDay: string
}

export interface GroupedCalendarSeries<T> {
  seriesUid: string
  separated?: boolean
  legacyCandidateUids: string[]
  /**
   * Keys an earlier release used for this series. They are tried only after every current
   * key has been matched, and never take a task another present series already owns.
   */
  aliasCandidateUids: string[]
  representative: T
  representativeStartDay: string
  representativeEndDate: string | null
  /** RRULE the provider sent. Only this rule is written to the task. */
  recurrenceRule: string | null
  /** Pattern guessed from the visible occurrences, kept in the sync payload for display only. */
  inferredRecurrenceRule: string | null
  occurrences: SeriesOccurrenceEntry[]
}

/**
 * Select the single active representative occurrence for a series in priority order:
 * 1. Ongoing or starting today (startDay <= todayStr && effectiveEndDay >= todayStr)
 * 2. Earliest upcoming occurrence (startDay > todayStr)
 * 3. Most recent past occurrence
 */
export function selectRepresentativeOccurrence<
  T extends { start: string; end?: string | undefined; originalStart?: string | undefined }
>(
  items: T[],
  todayStr: string,
  timezone: string
): {
  representative: T
  startDay: string
  effectiveEndDay: string
  occurrences: SeriesOccurrenceEntry[]
} {
  const enriched = items.map((item) => {
    const startDay = calendarEventDay(item.start, timezone) ?? item.start.slice(0, 10)
    const last = item.end && calendarEventDay(item.end, timezone, "exclusive-end")
    const effectiveEndDay = last && last > startDay ? last : startDay
    return { item, startDay, effectiveEndDay }
  })

  const activeToday = enriched
    .filter((e) => e.startDay <= todayStr && e.effectiveEndDay >= todayStr)
    .sort((a, b) => {
      const aStartsToday = a.startDay === todayStr ? 0 : 1
      const bStartsToday = b.startDay === todayStr ? 0 : 1
      if (aStartsToday !== bStartsToday) return aStartsToday - bStartsToday
      return compareCalendarStarts(a.item.start, b.item.start, timezone)
    })

  const upcoming = enriched
    .filter((e) => e.startDay > todayStr)
    .sort((a, b) => compareCalendarStarts(a.item.start, b.item.start, timezone))

  const past = enriched
    .filter((e) => e.effectiveEndDay < todayStr)
    .sort((a, b) => compareCalendarStarts(b.item.start, a.item.start, timezone))

  const chosen = activeToday[0] ?? upcoming[0] ?? past[0] ?? enriched[0]!

  const dedupedOccurrences = new Map<string, SeriesOccurrenceEntry>()
  for (const entry of enriched.sort((a, b) => compareCalendarStarts(a.item.start, b.item.start, timezone))) {
    const { originalStart, start, end } = entry.item
    const key = originalStart ?? `${start}::${end ?? ""}`
    if (!dedupedOccurrences.has(key)) {
      dedupedOccurrences.set(key, {
        ...(originalStart && originalStart !== start ? { originalStart } : {}),
        start,
        end,
        effectiveEndDay: entry.effectiveEndDay
      })
    }
  }

  return {
    representative: chosen.item,
    startDay: chosen.startDay,
    effectiveEndDay: chosen.effectiveEndDay,
    occurrences: Array.from(dedupedOccurrences.values())
  }
}

/**
 * Time-of-day key for an ID-less HA event series. Home Assistant sends local times
 * with its own UTC offset (18:00-05:00, then 18:00-04:00 after DST), so the written
 * wall-clock time stays the same across DST. Converting to the household timezone
 * instead would split one series in two whenever HA and the household follow
 * different DST rules, creating a duplicate task. UTC ("Z") values have no local
 * wall clock and fall back to the household timezone.
 */
export function seriesWallClockKey(start: string, timezone: string): string {
  const trimmed = start.trim()
  const written =
    /^\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?([+-]\d{2}:?\d{2})?$/.exec(trimmed)
  if (written) return written[1]!
  return formatTimeInZone(trimmed, timezone) ?? trimmed
}

/** Series key (title and wall-clock time) of an HA event without an ID. */
function haSeriesKey(evt: CalendarEvent, timezone: string): string {
  const normSummary = normalizeCalendarEventSummary(evt.summary ?? "")
  const isAllDay = DATE_ONLY_PATTERN.test(evt.start.trim())
  const timeKey = isAllDay ? "all-day" : seriesWallClockKey(evt.start, timezone)
  return `${normSummary}::${timeKey}`
}

function householdSeriesKey(evt: CalendarEvent, timezone: string): string {
  const start = evt.start.trim()
  const time = DATE_ONLY_PATTERN.test(start) ? "all-day" : (formatTimeInZone(start, timezone) ?? start)
  return `${normalizeCalendarEventSummary(evt.summary ?? "")}::${time}`
}

/** Series-key confirmation IDs the ID-less events of this sync could use. */
export function haSeriesKeyUids(
  entityId: string,
  events: CalendarEvent[],
  timezone: string
): string[] {
  return [
    ...new Set(
      events
        .filter((evt) => !evt.uid?.trim())
        .flatMap(evt => {
          const key = `ha-cal-series-${entityId}-${haSeriesKey(evt, timezone)}`
          return [key, key + "::source", `ha-cal-series-${entityId}-${householdSeriesKey(evt, timezone)}`]
        })
    )
  ]
}

/**
 * Whether ID-less events with one title and time of day are one repeating series.
 * Home Assistant sends no event IDs, so two separate appointments ("Vet" at 09:00 on
 * two dates) look exactly like a series. Three or more dates that all fit a regular
 * rule are treated as a series; fewer, or irregular dates, stay separate events.
 */
export function isRegularHASeries(starts: string[], timezone: string): boolean {
  const days = [
    ...new Set(
      starts
        .map((start) => calendarDayFromInput(start, timezone))
        .filter((d): d is string => d !== null)
    )
  ].sort()
  if (days.length < 3) return false
  const rule = inferRRuleFromDates(starts, timezone)
  if (!rule) return false
  const first = days[0]!
  const last = days[days.length - 1]!
  const expanded = expandRRuleOccurrences({
    dtstart: first,
    rrule: rule,
    windowStart: new Date(`${first}T00:00:00Z`),
    windowEnd: new Date(`${last}T23:59:59Z`),
    timezone: "UTC",
    maxOccurrences: 1000
  })
  const ruleDays = new Set(expanded.map((occurrence) => occurrence.start.slice(0, 10)))
  if (!days.every((day) => ruleDays.has(day))) return false
  // The rule must also not predict dates between the first and last that did not happen:
  // Monday, Thursday and the next Tuesday fit "weekly on Mon, Tue, Thu" but are three
  // separate appointments. One missing date per four seen (a cancelled week) is allowed.
  const observed = new Set(days)
  const missing = [...ruleDays].filter((day) => !observed.has(day)).length
  return missing <= Math.floor(days.length / 4)
}

// Only timestamps with an explicit zone identify an instant independently
// of the server clock. Never infer one for a floating or all-day event.
function haOccurrenceKey(summary: string, start: string): string | null {
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(start.trim())) return null
  const instant = Date.parse(start)
  return Number.isFinite(instant) ? `${normalizeCalendarEventSummary(summary)}::${instant}` : null
}

// IDs synthesized by older HA installations contain the original spelling
// of the timestamp. Resolve an alias only from a unique confirmed instant.
function reviewedHAKeys(entity: string, review: Awaited<ReturnType<typeof calendarDecisions>>) {
  const aliases = new Map<string, string | null>()
  for (const [uid, payload] of review.receipts) {
    if (!uid.startsWith("ha-cal-")) continue
    const saved = JSON.parse(payload)
    const add = (start: string, id: string) => {
      if (!start || !saved.summary) return
      const key = haOccurrenceKey(saved.summary, start)
      if (key) aliases.set(key, aliases.has(key) && aliases.get(key) !== id ? null : id)
    }
    const decision = review.decisions.get(uid)
    if (decision?.separate && decision.first) {
      add(decision.first, uid)
      for (const sibling of decision.siblings ?? []) add(sibling.start, sibling.key)
    } else {
      add(saved.start, uid)
      for (const occurrence of saved.occurrences ?? []) add(occurrence.start, uid)
    }
  }
  return (event: CalendarEvent) => {
    const key = !event.uid && haOccurrenceKey(event.summary, event.start)
    return key ? aliases.get(key) : undefined
  }
}

// A nonempty read still supersedes the last date list when all returned dates
// were hidden on this Board. Leave the task and its comparison baseline alone.
function refreshHiddenDates(
  changes: SyncTaskMutation[], source: "ha.calendar_sync" | "caldav", entityId: string, externalId: string,
  link: { taskId: string, confirmationId: string, payload?: string | null, suppressed?: boolean } | undefined,
  dates: Array<{ start: string, end?: string | undefined, originalStart?: string | undefined }>, today: string, timezone: string
) {
  if (!link?.payload || link.suppressed || !dates.length) return
  const { occurrences } = selectRepresentativeOccurrence(dates, today, timezone)
  const payload = JSON.stringify({ ...JSON.parse(link.payload), occurrences: occurrences.map(o => ({
    original_start: o.originalStart, start: o.start, end: o.end, effective_end: o.effectiveEndDay
  })) })
  if (payload !== link.payload) changes.push({
    kind: "update", taskId: link.taskId, updatedAt: Date.now(),
    confirmation: { source: "calendar", entityId, externalId, confirmationSource: source, confirmationId: link.confirmationId, payload }
  })
}

function groupHAEventsIntoSeries(
  entityId: string,
  events: CalendarEvent[],
  todayStr: string,
  timezone: string,
  /** Series keys that already have a task: such a series stays grouped while fewer dates are visible. */
  knownSeriesKeys: ReadonlyMap<string, { payload?: string | null | undefined; suppressed?: boolean }>,
  decisions: Map<string, CalendarDecision>,
  hidden: Map<string, CalendarEvent[]>,
  reviewedKey: ReturnType<typeof reviewedHAKeys>
): GroupedCalendarSeries<CalendarEvent>[] {
  const withUid = new Map<string, CalendarEvent[]>()
  const withoutUid = new Map<string, CalendarEvent[]>()
  const incomingKeys = new Map<string, string | null>()
  const savedKeys = new Map<string, string>()
  // Earlier releases keyed ID-less series by household-time wall clock. Keep those
  // keys as lookup candidates so existing tasks (completed or renamed) are adopted.
  const priorHouseholdKeys = new Map<string, Set<string>>()

  for (const evt of events) {
    const explicitUid = evt.uid?.trim()
    if (explicitUid) {
      const group = withUid.get(explicitUid) ?? []
      group.push(evt)
      withUid.set(explicitUid, group)
      continue
    }

    const key = haSeriesKey(evt, timezone)
    const group = withoutUid.get(key) ?? []
    group.push(evt)
    withoutUid.set(key, group)
    const occurrence = haOccurrenceKey(evt.summary ?? "", evt.start)
    if (occurrence) {
      const earlier = incomingKeys.get(occurrence)
      incomingKeys.set(occurrence, earlier === undefined || earlier === key ? key : null)
    }
    const priorKey = householdSeriesKey(evt, timezone)
    if (priorKey !== key) {
      const alias = `ha-cal-series-${entityId}-${priorKey}`
      if (knownSeriesKeys.get(alias)?.suppressed) {
        const prior = priorHouseholdKeys.get(key) ?? new Set<string>()
        prior.add(alias)
        priorHouseholdKeys.set(key, prior)
      }
    }
  }

  // The household and source clocks may change on different dates. Resolve
  // a previous household key from its stored date, not the current offset.
  const prefix = `ha-cal-series-${entityId}-`
  for (const [alias, saved] of knownSeriesKeys) {
    if (!alias.startsWith(prefix) || saved.suppressed) continue
    const previous = readPreviousSyncedFields(saved.payload ?? null)
    if (!previous?.title || !previous.start) continue
    const original = { summary: previous.title, start: previous.start, end: "" }
    // A provider can switch between Z and a numeric offset. Prefer a
    // unique match on title and instant over the spelling of the hour.
    const occurrence = haOccurrenceKey(previous.title, previous.start)
    const matched = occurrence && incomingKeys.get(occurrence)
    const key = matched ?? haSeriesKey(original, timezone)
    savedKeys.set(alias, key)
    if (!withoutUid.has(key) || alias === prefix + key) continue
    if (!matched && alias !== prefix + householdSeriesKey(original, timezone)) continue
    const prior = priorHouseholdKeys.get(key) ?? new Set<string>()
    prior.add(alias)
    priorHouseholdKeys.set(key, prior)
  }

  const seriesList: GroupedCalendarSeries<CalendarEvent>[] = []

  const finalizeGroup = (
    seriesUid: string,
    legacyCandidateUids: string[],
    group: CalendarEvent[],
    aliasCandidateUids: string[] = []
  ) => {
    const decision = decisions.get(seriesUid) ?? aliasCandidateUids.map(uid => decisions.get(uid)).find(Boolean)
    const visible = group.filter(evt => acceptsCalendarDate(decision, evt.recurrence_id || evt.start, timezone))
    if (!visible.length) {
      const key = [seriesUid, ...aliasCandidateUids].find(uid => decisions.has(uid))
      if (key) hidden.set(key, group)
      return
    }
    const selected = selectRepresentativeOccurrence(visible, todayStr, timezone)
    const explicitRRule =
      group.map((evt) => normalizeRRule(evt.rrule)).find((r): r is string => r !== null) ?? null
    const inferredRecurrenceRule =
      explicitRRule === null && selected.occurrences.length >= 2
        ? inferRRuleFromDates(
            selected.occurrences.map((o) => o.start),
            timezone
          )
        : null
    const repEnd = ticketEnd(selected.representative.start, selected.representative.end, selected.effectiveEndDay)

    seriesList.push({
      seriesUid,
      legacyCandidateUids,
      aliasCandidateUids,
      representative: selected.representative,
      representativeStartDay: selected.startDay,
      representativeEndDate: repEnd,
      recurrenceRule: explicitRRule,
      inferredRecurrenceRule,
      occurrences: visible.length === group.length ? selected.occurrences : selectRepresentativeOccurrence(group, todayStr, timezone).occurrences
    })
  }

  for (const [uid, group] of withUid) {
    finalizeGroup(uid, [uid], group)
  }

  for (const [key, group] of withoutUid) {
    const legacyPerOcc = group.map(evt => {
      const prior = reviewedKey(evt)
      return prior && !prior.startsWith(prefix) ? prior : `ha-cal-${entityId}-${evt.summary}-${evt.start}`
    })
    const keyUid = `ha-cal-series-${entityId}-${key}`
    // An older installation can already hold the same key for another
    // source hour. Keep the two identities separate even after that link moves.
    const collision = savedKeys.has(keyUid) && savedKeys.get(keyUid) !== key
    const sourceUid = keyUid + "::source"
    const seriesKeyUid = collision || knownSeriesKeys.has(sourceUid) ? sourceUid : keyUid
    const priorKeys = knownSeriesKeys.has(seriesKeyUid) ? [] : [...(priorHouseholdKeys.get(key) ?? [])]
    const matching = new Set([...priorKeys, ...group.map(reviewedKey)].filter((id): id is string =>
      !!id && id.startsWith(prefix) && !!decisions.get(id)?.separate))
    const splitKey = !knownSeriesKeys.has(seriesKeyUid) && matching.size === 1 ? [...matching][0]! : seriesKeyUid
    const decision = decisions.get(splitKey)
    if (decision?.separate || legacyPerOcc.some(uid => decisions.has(uid))) {
      const handled = new Set<string>()
      for (const [i, evt] of group.entries()) {
        const id = decision?.first && calendarOccurrenceStartKey(evt.start, timezone) === calendarOccurrenceStartKey(decision.first, timezone)
          ? splitKey : legacyPerOcc[i]!
        if (handled.has(id)) continue
        handled.add(id)
        const count = seriesList.length
        finalizeGroup(id, [id], [evt])
        if (seriesList.length > count) seriesList[count]!.separated = true
      }
      continue
    }
    // An unverified alias cannot group or suppress independently confirmed
    // appointments. Keep unknown dates withheld until the alias is resolved.
    if (priorKeys.some(alias => knownSeriesKeys.get(alias)?.suppressed)) {
      const handled = new Set<string>()
      group.forEach((evt, index) => {
        const id = legacyPerOcc[index]!
        if (handled.has(id)) return
        handled.add(id)
        finalizeGroup(id, [id], [evt], knownSeriesKeys.has(id) ? [] : priorKeys)
      })
      continue
    }
    // Keep the series key even when this response has only one date. Rewriting
    // it to that occurrence's key would lose the evidence needed on the next
    // sync, when two dates are not enough to infer a new series.
    const grouped =
      knownSeriesKeys.has(seriesKeyUid) || priorKeys.length > 0 ||
      isRegularHASeries(
        group.map((evt) => evt.start),
        timezone
      )
    if (grouped) {
      finalizeGroup(seriesKeyUid, [seriesKeyUid, ...legacyPerOcc], group, priorKeys)
    } else if (group.length > 1) {
      // Separate events that share a title and time each keep their own task.
      const byOccurrence = new Map<string, CalendarEvent[]>()
      group.forEach((evt, index) => {
        const occurrenceUid = legacyPerOcc[index]!
        byOccurrence.set(occurrenceUid, [...(byOccurrence.get(occurrenceUid) ?? []), evt])
      })
      for (const [occurrenceUid, occurrenceEvents] of byOccurrence) {
        finalizeGroup(occurrenceUid, [occurrenceUid], occurrenceEvents)
      }
    } else {
      const singleUid = legacyPerOcc[0]!
      finalizeGroup(singleUid, [singleUid, seriesKeyUid], group, priorKeys)
    }
  }

  return seriesList
}

/** Keep a live HA overlay from drawing dates the Board has retired.
 * Never match an identified event to another UID by title. */
export async function visibleCalendarDates(binding: WorkBinding, events: CalendarEvent[], timezone: string,
  start: string, end: string, allowed: () => Promise<boolean>) {
  const review = await calendarDecisions((await getStoreModule()).getPersistenceClient(), binding, binding.sourceId)
  const { decisions } = review
  const reviewedKey = reviewedHAKeys(binding.sourceId, review)
  if (!decisions.size) return events
  const entity = binding.sourceId
  let rows = events
  if (events.some(event => !event.uid) && [...decisions.keys()].some(uid => !uid.startsWith("ha-cal-"))) {
    const timestamp = (value: string) => value.length === 10 ? value + "T00:00:00Z" : value
    rows = await calendarSnapshot(entity, timestamp(start), timestamp(end), allowed)
  }
  return rows.filter(event => {
    const keys = event.uid ? [event.uid] : [`ha-cal-${entity}-${event.summary}-${event.start}`,
      ...haSeriesKeyUids(entity, [event], timezone)]
    const alias = reviewedKey(event)
    if (alias) keys.push(alias)
    return keys.every(key => {
      const decision = decisions.get(key)
      if (decision?.separate && decision.first &&
          calendarOccurrenceStartKey(event.start, timezone) !== calendarOccurrenceStartKey(decision.first, timezone)) return true
      return acceptsCalendarDate(decision, event.recurrence_id || event.start, timezone)
    })
  })
}

/** Inner sync logic — always called within concurrency guard */
async function _syncEntityFromHAInner(
  state: EntitySyncState,
  originatingActor?: BoardScope,
  originatingOperation?: WorkOperation
): Promise<CalendarSyncCounts> {
  await ensureSchemaOnce()
  const entityId = state.config.entityId
  const context = await calendarContext(state.config, originatingActor, originatingOperation)
  const mod = await getStoreModule(),
    client = guardWorkPersistence(mod.getPersistenceClient())
  const operationAllowed = async () =>
    !state.abortController.signal.aborted &&
    (await validateIntegrationScope(context, client, { resource: "task", action: "read" })).ok
  if (!(await operationAllowed()))
    return { created: 0, updated: 0, total: 0, skipped: "Calendar binding is unavailable" }

  // Backoff: skip sync after 5 consecutive failures (reset via stopSingleEntitySync or manual)
  if (state && state.consecutiveFailures >= 5) {
    logger.log("warn", {
      event: "calendar.sync.backoff",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `Sync backoff for ${entityId} — ${state.consecutiveFailures} consecutive failures (last: ${state.lastSyncError})`
    })
    return { created: 0, updated: 0, total: 0, skipped: "calendar sync is in failure backoff" }
  }

  const now = new Date()
  const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const end = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()

  const events = await listCalendarEvents(entityId, start, end, { operationAllowed })

  if (events.length === 0) {
    logger.log("debug", {
      event: "calendar.sync.from_ha",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `No events to sync from ${entityId}`
    })
    return { created: 0, updated: 0, total: 0 }
  }

  try {
    await ensureSchemaOnce()
    if (!(await operationAllowed())) throw new Error("Calendar binding is unavailable")
    const timezone = await readSourceTimezone(client)
    const todayStr = calendarToday(timezone, now)

    let created = 0
    let updated = 0
    let skipped = 0

    // ── Loop prevention: skip events that Meitheal pushed outbound or reminded ──
    const repository = new TaskRepository(client, context.scope)
    const references = await repository.listCalendarSyncReferences(context, entityId)
    const review = await calendarDecisions(mod.getPersistenceClient(), context.binding, entityId)
    const { decisions } = review
    // The service can omit identity. Prefer the UID-bearing subscription for
    // new calendars. Do not silently re-key legacy imports or their tombstones.
    let source = events
    if (events.some(event => !event.uid) && !references.some(ref => ref.externalId.startsWith("ha-cal-"))) {
      const snapshot = await calendarSnapshot(entityId, start, end, operationAllowed).catch(() => null)
      if (snapshot?.length && snapshot.every(row => row.uid?.trim())) source = snapshot
      else if (references.some(ref => ref.source === "ha.calendar_sync"))
        throw new Error("Unable to confirm calendar identities")
    }
    const inboundEvents: CalendarEvent[] = []
    for (const evt of source) {
      if (isMeithealOriginatedEvent(evt.summary, evt.description)) {
        skipped++
      } else {
        inboundEvents.push(evt.recurrence_id ? { ...evt, originalStart: evt.recurrence_id } as CalendarEvent : evt)
      }
    }

    // Resolve occurrence and series keys in one scoped lookup before
    // grouping. Only keys used by the final groups can claim a task.
    const reviewedKey = reviewedHAKeys(entityId, review)
    const candidates = new Set(haSeriesKeyUids(entityId, inboundEvents, timezone))
    for (const ref of references) {
      if (ref.source === "ha.calendar_sync" && !ref.suppressed && ref.externalId.startsWith(`ha-cal-series-${entityId}-`))
        candidates.add(ref.externalId)
    }
    for (const evt of inboundEvents) {
      const alias = reviewedKey(evt)
      if (alias) candidates.add(alias)
      candidates.add(evt.uid?.trim() || `ha-cal-${entityId}-${evt.summary}-${evt.start}`)
    }
    const existingLookup = await mod.findTasksByExternalSyncIds(
      { source: "calendar", entityId, externalIds: [...candidates] },
      context
    )
    const hidden = new Map<string, CalendarEvent[]>()
    const seriesList = groupHAEventsIntoSeries(
      entityId,
      inboundEvents,
      todayStr,
      timezone,
      existingLookup,
      decisions,
      hidden,
      reviewedKey
    )
    const used = new Set(seriesList.flatMap(series => [...series.legacyCandidateUids, ...series.aliasCandidateUids]))
    for (const key of existingLookup.keys()) if (!used.has(key)) existingLookup.delete(key)
    const existingMap = new Map<string, string>()
    const suppressedUids = new Set<string>()
    for (const [uid, match] of existingLookup.entries()) {
      if (match.suppressed) {
        suppressedUids.add(uid)
        continue
      }
      existingMap.set(uid, match.taskId)
    }
    // Confirmations outlive tasks that were deleted or purged. A deleted task stays deleted:
    // its link is kept as a tombstone, and the event is not imported again. A repeating
    // series gets a new task once an occurrence later than the deleted one comes up.
    const linkedTaskIds = [...new Set(existingMap.values())]
    const linkedCurrentTasks = await readSyncedTaskFields(context, linkedTaskIds)
    const presentTaskIds = new Set(linkedCurrentTasks.keys())
    /** Deleted-task links: confirmation id → last calendar day that task stood for. */
    const tombstones = new Map<
      string,
      { taskId: string; confirmationId: string; day: string; repeats: boolean }
    >()
    for (const [uid, taskId] of [...existingMap.entries()]) {
      if (!presentTaskIds.has(taskId)) {
        const previous = readPreviousSyncedFields(existingLookup.get(uid)?.payload ?? null)
        const start = previous?.start
        const day = (start ? calendarDayFromInput(start, timezone) : null) ?? "9999-12-31"
        tombstones.set(uid, {
          taskId,
          confirmationId: existingLookup.get(uid)!.confirmationId,
          day,
          repeats: Boolean(previous?.series || previous?.rrule || previous?.inferredRrule)
        })
        existingMap.delete(uid)
        existingLookup.delete(uid)
      }
    }

    // Exact current keys own their tasks first. A series with no exact match may then adopt a
    // task saved under an earlier release's key, unless a present series already owns that task.
    const keyOwnedTaskIds = new Set<string>()
    for (const series of seriesList) {
      const exact = series.legacyCandidateUids.find((candidate) => existingMap.has(candidate))
      if (exact) keyOwnedTaskIds.add(existingMap.get(exact)!)
    }
    for (const series of seriesList) {
      if (series.legacyCandidateUids.some((candidate) => existingMap.has(candidate))) continue
      const deletedAlias = series.aliasCandidateUids.find(candidate => tombstones.has(candidate))
      if (deletedAlias) {
        series.legacyCandidateUids.push(deletedAlias)
        continue
      }
      const alias = series.aliasCandidateUids.find((candidate) => {
        const taskId = existingMap.get(candidate)
        return taskId !== undefined && !keyOwnedTaskIds.has(taskId)
      })
      if (alias) {
        series.legacyCandidateUids.push(alias)
        keyOwnedTaskIds.add(existingMap.get(alias)!)
      }
    }

    // A rescheduled live task retains its opaque operation history. If its old
    // external key returns as a separate event, use the current proven reference
    // incarnation rather than replaying that original creation onto the moved task.
    // Binding-scoped external UID deduplication in the common writer remains final.
    const creationIncarnation = createHash("sha256")
      .update(
        JSON.stringify(
          references
            .filter((reference) => !reference.suppressed && !reference.taskDeleted)
            .map((reference) => [reference.confirmationId, reference.externalId, reference.taskId])
            .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
        )
      )
      .digest("hex")
    const referencedTasks = await readSyncedTaskFields(
      context,
      references
        .filter((reference) => !reference.taskDeleted && !reference.suppressed)
        .map((reference) => reference.taskId)
    )
    const seriesKeys = new Set(
      seriesList.flatMap((series) => [series.seriesUid, ...series.legacyCandidateUids])
    )
    // A title is only a compatibility hint for an ID-less move. Require a
    // unique unmatched appointment, one old link and the original title.
    // Known deletions and suppressed entries already have their own identity.
    type Reference = (typeof references)[number]
    type Series = (typeof seriesList)[number]
    const unmatched = new Map<string, Series | null>()
    for (const series of seriesList) {
      const { summary, uid } = series.representative
      if (series.separated || !summary || uid?.trim() ||
          series.recurrenceRule || series.occurrences.length !== 1 || series.representative.recurrence_id ||
          series.seriesUid.startsWith(`ha-cal-series-${entityId}-`) ||
          series.legacyCandidateUids.some(key => existingMap.has(key) || tombstones.has(key) || suppressedUids.has(key)) ||
          series.aliasCandidateUids.some(key => suppressedUids.has(key) || tombstones.has(key))) continue
      unmatched.set(summary, unmatched.has(summary) ? null : series)
    }
    const byTask = new Map<string, Reference | null>()
    for (const ref of references) {
      if (ref.source !== "ha.calendar_sync" || ref.taskDeleted || ref.suppressed) continue
      byTask.set(ref.taskId, byTask.has(ref.taskId) ? null : ref)
    }
    const moves = new Map<Series, Reference | null>()
    for (const [id, ref] of byTask) {
      if (!ref || seriesKeys.has(ref.externalId) || decisions.has(ref.externalId)) continue
      const prior = readPreviousSyncedFields(ref.payload)
      if (prior?.title && prior.start && decisions.get(`ha-cal-series-${entityId}-${haSeriesKey({ summary: prior.title, start: prior.start, end: "" }, timezone)}`)?.separate) continue
      const task = referencedTasks.get(id)
      if (!task || typeof task.title !== "string" || isClosedStatus(String(task.status ?? "")) ||
          !importedCalendarFields(task, context.binding.id)) continue
      const series = unmatched.get(task.title)
      if (!series) continue
      const previous = readPreviousSyncedFields(ref.payload)
      if (previous?.title !== task.title || !previous.start ||
          previous.series || previous.rrule || previous.inferredRrule) continue
      if (ref.externalId !== `ha-cal-${entityId}-${task.title}-${previous.start}`) continue
      moves.set(series, moves.has(series) ? null : ref)
    }
    const currentTasks = new Map([...linkedCurrentTasks, ...referencedTasks])
    const touchedTaskIds = new Set<string>()

    // The release before series grouping linked every same-title event to one task. When
    // two present series still point at that task, the series whose occurrences include
    // the task's due date keeps it and the other series gets a task of its own.
    // That release also skipped completed tasks when matching by title, so after a user
    // completed a repeating task, later occurrences created a second task. One series can
    // therefore point at several tasks: it keeps the open task that holds one of its
    // occurrences, and its links to the others are released.
    // A household task that an earlier release linked by title is let go: the event gets a
    // task of its own and the household task keeps its own repeats.
    const syncMayKeep = (taskId: string) =>
      importedCalendarFields(currentTasks.get(taskId), context.binding.id)

    type SyncSeries = (typeof seriesList)[number]
    const preferredSeriesTask = new Map<SyncSeries, string>()
    for (const series of seriesList) {
      const taskIds = [
        ...new Set(
          series.legacyCandidateUids
            .filter((candidate) => existingMap.has(candidate))
            .map((candidate) => existingMap.get(candidate)!)
        )
      ].filter(syncMayKeep)
      if (taskIds.length === 0) continue
      const starts = new Set(series.occurrences.map((o) => o.start))
      const rank = (taskId: string) => {
        const task = currentTasks.get(taskId)
        const due = String(task?.due_date ?? "")
        const open = isClosedStatus(String(task?.status ?? "")) ? 0 : 4
        const holdsOccurrence = starts.has(due) ? 1 : 0
        const holdsRepresentative = due === series.representative.start ? 2 : 0
        return open + holdsRepresentative + holdsOccurrence
      }
      preferredSeriesTask.set(
        series,
        taskIds.reduce((best, taskId) => (rank(taskId) > rank(best) ? taskId : best))
      )
    }
    const seriesTaskOwner = new Map<string, SyncSeries>()
    for (const series of seriesList) {
      const taskId = preferredSeriesTask.get(series)
      if (!taskId) continue
      const owner = seriesTaskOwner.get(taskId)
      if (!owner) {
        seriesTaskOwner.set(taskId, series)
        continue
      }
      const due = String(currentTasks.get(taskId)?.due_date ?? "")
      const holdsDue = (candidateSeries: SyncSeries) =>
        candidateSeries.occurrences.some((o) => o.start === due)
      if (!holdsDue(owner) && holdsDue(series)) seriesTaskOwner.set(taskId, series)
    }
    let errors = 0
    const mutations: SyncTaskMutation[] = []
    for (const [uid, dates] of hidden) {
      const link = references.find(row => row.externalId === uid && !row.taskDeleted)
      refreshHiddenDates(mutations, "ha.calendar_sync", entityId, uid, link, dates, todayStr, timezone)
    }
    const mutationSummaries: string[] = []
    const nowMs = Date.now()

    for (const series of seriesList) {
      const evt = series.representative
      const uid = series.seriesUid
      if (
        series.legacyCandidateUids.some((candidate) => suppressedUids.has(candidate)) ||
        series.aliasCandidateUids.some((candidate) => suppressedUids.has(candidate))
      ) {
        skipped++
        continue
      }
      const isIdlessSeries = !evt.uid?.trim() && uid.startsWith(`ha-cal-series-${entityId}-`)
      const preferredTaskId = preferredSeriesTask.get(series)
      let matchedCandidateUid = preferredTaskId
        ? series.legacyCandidateUids.find(
            (candidate) => existingMap.get(candidate) === preferredTaskId
          )
        : undefined
      let existingTaskId = preferredTaskId
      const replacedCalendarLinks: NonNullable<SyncTaskMutation["replacedCalendarLinks"]> = []
      function releaseCalendarLink(externalId: string, taskId: string, confirmationId: string) {
        replacedCalendarLinks.push({ externalId, taskId, confirmationId })
      }
      // Release old links in the same savepoint that stores the replacement.
      // When grouping old occurrence links, only the matching key is
      // rewritten. Release the other proven dates in this group as well.
      for (const candidate of new Set(series.legacyCandidateUids)) {
        const old = existingLookup.get(candidate)
        if (!old || !existingMap.has(candidate) || candidate === matchedCandidateUid) continue
        if (old.taskId !== preferredTaskId || isIdlessSeries)
          releaseCalendarLink(candidate, old.taskId, old.confirmationId)
      }
      // A closed task an earlier release shared between same-title events (for example one
      // monthly "Rent" task completed for December while it already showed January) stays
      // shared: splitting it off would bring the completed occurrence back as a new task.
      const sharedClosedLegacy =
        existingTaskId !== undefined &&
        isClosedStatus(String(currentTasks.get(existingTaskId)?.status ?? "")) &&
        readPreviousSyncedFields(
          matchedCandidateUid ? (existingLookup.get(matchedCandidateUid)?.payload ?? null) : null
        )?.rrule === undefined
      if (existingTaskId && seriesTaskOwner.get(existingTaskId) !== series && !sharedClosedLegacy) {
        const sharedTaskId = existingTaskId
        for (const candidate of series.legacyCandidateUids) {
          const old = existingLookup.get(candidate)
          if (old?.taskId === sharedTaskId)
            releaseCalendarLink(candidate, sharedTaskId, old.confirmationId)
        }
        existingTaskId = undefined
        matchedCandidateUid = undefined
      }
      // Rescheduling a standalone event must not revive a deleted task. A repeating
      // event can import again once there is a later occurrence to work on.
      const seriesTombstones = series.legacyCandidateUids.filter((candidate) =>
        tombstones.has(candidate)
      )
      if (!existingTaskId && seriesTombstones.length > 0) {
        const hasRecurrence =
          isIdlessSeries ||
          evt.recurrence_id !== undefined ||
          series.recurrenceRule !== null ||
          series.inferredRecurrenceRule !== null ||
          seriesTombstones.some((candidate) => tombstones.get(candidate)?.repeats)
        const deletedThrough = seriesTombstones
          .map((candidate) => tombstones.get(candidate)!.day)
          .sort()
          .at(-1)!
        if (!hasRecurrence || series.representativeStartDay <= deletedThrough) {
          skipped++
          continue
        }
        for (const candidate of seriesTombstones) {
          const tombstone = tombstones.get(candidate)!
          releaseCalendarLink(candidate, tombstone.taskId, tombstone.confirmationId)
        }
      }
      const previousSeries = readPreviousSyncedFields(
        matchedCandidateUid ? (existingLookup.get(matchedCandidateUid)?.payload ?? null) : null
      )
      const repeats =
        isIdlessSeries ||
        series.recurrenceRule !== null ||
        series.inferredRecurrenceRule !== null ||
        evt.recurrence_id !== undefined ||
        Boolean(previousSeries?.series || previousSeries?.rrule || previousSeries?.inferredRrule)
      const confirmationPayload = JSON.stringify({
        summary: evt.summary,
        location: evt.location ?? null,
        start: evt.start,
        end: evt.end,
        effective_end: series.representativeEndDate,
        entity_id: entityId,
        idless: !evt.uid?.trim(),
        rrule: series.recurrenceRule,
        inferred_rrule: series.inferredRecurrenceRule,
        series: repeats,
        occurrences: series.occurrences.map((o) => ({
          original_start: o.originalStart,
          start: o.start,
          end: o.end,
          effective_end: o.effectiveEndDay
        }))
      })

      const moved = existingTaskId ? null : moves.get(series)
      if (moved) existingTaskId = moved.taskId
      if (existingTaskId) {
        touchedTaskIds.add(existingTaskId)
        const currentTask = currentTasks.get(existingTaskId)
        const previousPayload = matchedCandidateUid
          ? (existingLookup.get(matchedCandidateUid)?.payload ?? null)
          : (moved?.payload ?? null)
        const plan = planInboundCalendarUpdate(
          currentTask,
          previousPayload,
          {
            title: evt.summary,
            location: evt.location,
            start: evt.start,
            end: series.representativeEndDate,
            recurrenceRule: series.recurrenceRule,
            repeats,
            occurrenceStarts: series.occurrences.map((o) => o.start)
          },
          { timezone, bindingId: context.binding.id }
        )
        // A closed task that is not being reopened keeps its description and labels too,
        // so a calendar edit does not bump its updated_at.
        const keepClosed =
          isClosedStatus(String(currentTask?.status ?? "")) && plan.status === undefined
        mutations.push({
          kind: "update",
          taskId: existingTaskId,
          replacedCalendarLinks,
          ...plan,
          ...(keepClosed ? {} : { ensureCalendarSyncLabel: true }),
          updatedAt: nowMs,
          confirmation: {
            source: "calendar",
            entityId,
            externalId: uid,
            previousExternalId: matchedCandidateUid ?? moved?.externalId ?? uid,
            confirmationSource: "ha.calendar_sync",
            payload: baselinePayload(currentTask, plan, previousPayload, confirmationPayload)
          }
        })
        mutationSummaries.push(evt.summary)
      } else {
        // Each new event gets its own task. Two events that share a title in one sync
        // (two dentist appointments) are not merged into one task.
        const taskId = crypto.randomUUID()
        const newDesc = stripMeithealAttribution(evt.description) ?? ""

        mutations.push({
          kind: "create",
          taskId,
          replacedCalendarLinks,
          idempotencyKey: `cal-sync-${entityId}:${uid}:incarnation:${creationIncarnation}`,
          title: evt.summary,
          description: newDesc,
          eventLocation: evt.location,
          status: "pending",
          priority: 3,
          dueDate: evt.start,
          startDate: evt.start,
          endDate: series.representativeEndDate,
          recurrenceRule: series.recurrenceRule,
          labels: ["calendar-sync"],
          areaId: context.binding.destination.areaId,
          taskType: "task",
          taskKind: "calendar_event",
          createdAt: nowMs,
          confirmation: {
            source: "calendar",
            entityId,
            externalId: uid,
            confirmationSource: "ha.calendar_sync",
            payload: confirmationPayload
          }
        })
        mutationSummaries.push(evt.summary)
      }
    }

    // Complete only an open sync-owned duplicate that no present series keeps. The
    // repository checks that the released link was the last one in the same savepoint.
    const keptTaskIds = new Set<string>([...touchedTaskIds, ...seriesTaskOwner.keys()])
    for (const mutation of mutations) {
      for (const link of mutation.replacedCalendarLinks ?? []) {
        const task = currentTasks.get(link.taskId)
        if (
          task &&
          !keptTaskIds.has(link.taskId) &&
          syncMayKeep(link.taskId) &&
          !isClosedStatus(String(task.status ?? ""))
        ) {
          link.completeIfStatus = String(task.status ?? "")
        }
      }
    }

    if (mutations.length > 0) {
      const commitRes = await mod.commitSyncMutationChunks(mutations, context, {
        review, signal: state.abortController.signal
      })
      created += commitRes.created
      updated += commitRes.updated
      errors += commitRes.errors.length
      for (const itemErr of commitRes.errors) {
        const summary = mutationSummaries[itemErr.index] ?? `index ${itemErr.index}`
        logger.log("error", {
          event: "calendar.sync.event_error",
          domain: "calendar",
          component: "calendar-bridge",
          request_id: SYS_REQ,
          message: "Calendar merge operation failed; check current binding and work permissions"
        })
      }
    }

    // The rolling HA window proves presence only. Missing dates can reflect
    // a move, a partial response or an event outside the window. Keep the
    // last confirmed import, including its occurrences and completion state.
    if (errors === 0 && state.config.syncMode !== "export") {
      try {
        // Only release legacy links to household work that the calendar
        // never owned. Replaced aliases are handled in the mutation. The repository
        // rechecks the exact reference and binding under the write lock.
        const obsolete = references.filter(row =>
          row.source === "ha.calendar_sync" && !row.taskDeleted && !row.suppressed &&
          !seriesKeys.has(row.externalId) && referencedTasks.has(row.taskId) &&
          !syncMayKeep(row.taskId)
        )
        if (obsolete.length) await repository.releaseSyncCalendarReferences(context, obsolete)
      } catch {
        errors++
        logger.log("warn", {
          event: "calendar.sync.stale_check_failed",
          domain: "calendar",
          component: "calendar-bridge",
          request_id: SYS_REQ,
          message: "Calendar operation failed; check binding, provider access and database health"
        })
      }
    }

    const totalSeries = seriesList.length + skipped
    if (errors > 0) {
      return {
        created,
        updated,
        total: totalSeries,
        failed: `${errors} calendar merge or reconciliation operation(s) failed`
      }
    }

    logger.log("info", {
      event: "calendar.sync.from_ha",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `Calendar sync complete for ${entityId}: ${created} created, ${updated} updated, ${skipped} skipped from ${totalSeries} series (${events.length} instances)`,
      metadata: {
        entity_id: entityId,
        sync_mode: state?.config.syncMode ?? "bidirectional",
        event_count: totalSeries,
        instance_count: events.length,
        created,
        updated,
        skipped
      }
    })

    // Emit HA event for Node-RED/n8n automation
    const syncMode = state?.config.syncMode ?? "bidirectional"
    const directionMap = {
      import: "inbound",
      export: "outbound",
      bidirectional: "bidirectional"
    } as const
    emitCalendarSynced(
      {
        entity_id: entityId,
        sync_direction: directionMap[syncMode] ?? "bidirectional",
        events_created: created,
        events_updated: updated,
        total_events: totalSeries
      },
      {
        operationAllowed: async () =>
          (await operationAllowed()) &&
          (await haEventOperationAllowed(context.scope, { resource: "task", action: "read" }))
      }
    ).catch(() => {
      /* fire-and-forget */
    })

    return { created, updated, total: totalSeries }
  } catch (err) {
    logger.log("error", {
      event: "calendar.sync.merge_failed",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: "Calendar operation failed; check binding, provider access and database health"
    })
    throw err
  }
}

/** Task metadata for rich calendar event descriptions */
export interface TaskCalendarMeta {
  status?: string | undefined
  priority?: number | undefined
  labels?: string[] | undefined
  checklists?: Array<{ text: string; done: boolean }> | undefined
  ticketKey?: string | undefined // e.g. "MTH-42" or custom board key
  ticketUrl?: string | undefined // e.g. "https://ha.local/meitheal_canary?meitheal=..."
}

const PRIORITY_LABELS = ["", "🔴 Critical", "🟠 High", "🟡 Medium", "🔵 Low", "⚪ Lowest"] as const

/** Build a rich, human-readable description for a calendar event from task data */
export function buildCalendarDescription(
  description: string | undefined,
  meta?: TaskCalendarMeta,
  options?: { writeTicketDetails?: boolean | undefined }
): string {
  const includeDetails = options?.writeTicketDetails !== false
  const bodyParts: string[] = []

  // Task description
  if (includeDetails && description?.trim()) {
    bodyParts.push(description.trim())
  }

  const detailParts: string[] = []
  if (includeDetails) {
    // Status + Priority line
    const statusParts: string[] = []
    if (meta?.ticketKey) statusParts.push(`📋 ${meta.ticketKey}`)
    if (meta?.status) statusParts.push(`Status: ${meta.status}`)
    if (meta?.priority && meta.priority >= 1 && meta.priority <= 5) {
      statusParts.push(PRIORITY_LABELS[meta.priority]!)
    }
    if (statusParts.length > 0) detailParts.push(statusParts.join(" · "))

    // Pretty direct ticket link (plain-text safe for CalDAV, auto-linked in Google Calendar)
    if (meta?.ticketUrl) {
      const linkLabel = meta.ticketKey ? `Open ${meta.ticketKey} in Meitheal` : "Open in Meitheal"
      detailParts.push(`${linkLabel}: ${meta.ticketUrl}`)
    }

    // Labels (exclude internal ones)
    const displayLabels = (meta?.labels ?? []).filter(
      (l) => l !== "calendar-sync" && l !== "no-sync" && !l.startsWith("synced from ")
    )
    if (displayLabels.length > 0) {
      detailParts.push(`🏷️ ${displayLabels.join(", ")}`)
    }

    // Checklists
    if (meta?.checklists && meta.checklists.length > 0) {
      const done = meta.checklists.filter((c) => c.done).length
      detailParts.push(`📝 Checklist (${done}/${meta.checklists.length})`)
      for (const item of meta.checklists) {
        detailParts.push(`  ${item.done ? "✅" : "☐"} ${item.text}`)
      }
    }
  }

  // Attribution (always included for loop prevention)
  detailParts.push("Added from Meitheal")

  if (bodyParts.length > 0) {
    return `${bodyParts.join("\n")}\n\n${detailParts.join("\n")}`
  }
  return detailParts.join("\n")
}

/** An import from any calendar prevents an export, even after a binding change. */
export async function isImportedCalendarTask(
  taskId: string,
  context: IntegrationScope
): Promise<boolean> {
  const mod = await getStoreModule()
  const db = mod.getPersistenceClient()
  const repo = new TaskRepository(db, context.scope)
  const task = await repo.findById(taskId).catch(() => null)
  if (!task) return false
  if (/^(cal-sync-|caldav-sync-)/.test(task.idempotency_key)) return true
  // Imported tasks are never eligible, even if an old write-back receipt also exists.
  const imported = await db.execute({
    sql: "SELECT 1 FROM calendar_confirmations WHERE task_id = ? AND source IN ('ha.calendar_sync','caldav') LIMIT 1",
    args: [taskId],
  })
  return imported.rows.length > 0
}

/** Publish only the current authorized task to its exact approved Calendar binding. */
export async function pushTaskToCalendar(
  context: IntegrationScope,
  taskId: string,
  _title: string,
  _dueDate: string,
  _description?: string,
  _meta?: TaskCalendarMeta,
  manual = false
): Promise<boolean> {
  return await deliverTaskToCalendar(context, taskId, manual) === "created"
}

export const exportKeys = [...CALENDAR_ENTITY_SETTINGS, "timezone", "calendar_sync_enabled", "calendar_sync_mode", "calendar_sync_modes",
  "calendar_manual_push_enabled", "calendar_sync_interval_ms", "calendar_write_back", "calendar_write_ticket_details"]

function exportPolicy(settings: Record<string, string>, entity: string, manual: boolean, config?: CalendarSyncConfig) {
  const decoded = Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, decodeCalendarSetting(value)]))
  const mode = calendarModeForEntity(decoded, entity)
  const enabled = (key: string) => decoded[key] === undefined || decoded[key] === true || decoded[key] === "true"
  if (!mode || mode === "import" || config?.syncMode === "import" || !enabled("calendar_sync_enabled") ||
      (CALENDAR_ENTITY_SETTINGS.some(key => Object.hasOwn(settings, key)) && !configuredCalendarEntityIds(decoded).includes(entity)) ||
      (manual ? !enabled("calendar_manual_push_enabled") :
        !enabled("calendar_write_back") || !(Number(decoded.calendar_sync_interval_ms ?? config?.syncIntervalMs) > 0))) return null
  return config?.writeTicketDetails !== false && ticketDetailsEnabled(settings.calendar_write_ticket_details) ? "details" : "minimal"
}

/** Count only selected outbound bindings. A selected provider that cannot
 * create events still counts, so the caller can report a partial delivery. */
export async function manualCalendarTargets(scope: BoardScope, entity?: string, configured?: readonly WorkBinding[]) {
  const db = (await getStoreModule()).getPersistenceClient()
  const bindings = (configured ?? (await readWorkDestinations(db))?.bindings)?.filter(binding => binding.enabled && !binding.retired &&
    binding.destination.boardId === scope.boardId && binding.integration === "calendar" &&
    (!entity || binding.sourceId === entity) && binding.purpose === "calendar.sync" &&
    binding.allowedOperations.some(op => op.resource === "task" && op.action === "read"))
  if (!bindings?.length) return null
  const settings = await new TaskRepository(db, scope).getSettings(exportKeys)
  return bindings.flatMap(binding => {
    const config = activeSyncs.get(binding.id)?.config
    if (config && (config.generation !== binding.generation || config.entityId !== binding.sourceId)) return []
    const policy = exportPolicy(settings, binding.sourceId, true, config)
    return policy ? [{ binding, policy }] : []
  })
}

/** Return only the outbound fields. Never expose a calendar name or read a provider to draw a task. */
export async function calendarPushPreview(scope: BoardScope, taskId: string, receipt?: string | null) {
  const db = (await getStoreModule()).getPersistenceClient()
  const configured = (await readWorkDestinations(db))?.bindings ?? []
  const reminders = configured.filter(binding => binding.enabled && !binding.retired &&
    binding.destination.boardId === scope.boardId && binding.integration === "calendar_reminder" &&
    binding.purpose === "calendar.reminder")
  const targets = receipt ? [] : await manualCalendarTargets(scope, undefined, configured) ?? []
  if ((!targets.length && !reminders.length) ||
      !await validateTaskOperation(db, scope, taskId, { resource: "task", action: "edit" })) return null
  let preview: "details" | "minimal" | null = null
  const allowed = async (binding: WorkBinding) => {
    const read = { resource: "task", action: "read" } as const
    const resolved = await resolveIntegrationScope(db, binding.id, binding.generation, read,
      scope, { resource: "task", action: "edit" })
    return resolved.ok && await validateTaskOperation(db, resolved.value.scope, taskId, read)
  }
  const manual = new Set<string>()
  for (const { binding, policy } of targets) {
    if (!await allowed(binding)) continue
    manual.add(binding.sourceId)
    if (calendarCreationAvailable(binding.sourceId)) {
      if (policy === "details") preview = "details"
      else preview ??= "minimal"
    }
  }
  const entities = new Set(manual)
  for (const binding of reminders) {
    if (!entities.has(binding.sourceId) && await allowed(binding)) entities.add(binding.sourceId)
  }
  const coverage = await new TaskRepository(db, scope).calendarReminderCoverage(taskId, [...entities], [...manual])
  if (coverage === "uncertain") return coverage
  return receipt ? null : coverage ?? preview
}

type Delivery = "invalid_dates" | "created" | "existing" | "reminder" | "uncertain" | "blocked" | "unavailable"

export async function deliverTaskToCalendar(context: IntegrationScope, taskId: string, manual: boolean, includeDetails = true, coverage: "single" | "multiple" = "single", requestedVersion?: number): Promise<Delivery> {
  return serializeCalendarDelivery(taskId, context.binding.sourceId, () =>
    pushCurrentTaskToCalendar(context, taskId, manual, includeDetails, coverage === "multiple", requestedVersion))
}

async function pushCurrentTaskToCalendar(context: IntegrationScope, taskId: string, manual: boolean, includeDetails: boolean, multiple: boolean, requestedVersion?: number): Promise<Delivery> {
  await ensureSchemaOnce()
  const mod = await getStoreModule(),
    client = guardWorkPersistence(mod.getPersistenceClient()),
    repo = new TaskRepository(client, context.scope)
  const { binding } = context
  const config = activeSyncs.get(binding.id)?.config
  const entity = binding.sourceId
  if (binding.integration !== "calendar" || binding.purpose !== "calendar.sync" ||
      !/^calendar\.[a-z0-9_]+$/.test(entity) ||
      (config && (config.generation !== binding.generation || config.entityId !== entity || config.syncMode === "import")) ||
      (!manual && (!config?.writeBack || config.syncIntervalMs <= 0))) return "blocked"
  const operationAllowed = async () => {
    if (!(await validateIntegrationScope(context, client, { resource: "task", action: "read" })).ok)
      return false
    if (
      !(await validateTaskOperation(client, context.scope, taskId, {
        resource: "task",
        action: "read"
      }))
    )
      return false
    return (
      !context.originatingActor ||
      (await validateTaskOperation(
        client,
        context.originatingActor,
        taskId,
        context.originatingOperation?.resource === "task"
          ? context.originatingOperation
          : { resource: "task", action: "read" }
      ))
    )
  }
  if (!(await operationAllowed()) || (await isImportedCalendarTask(taskId, context))) return "blocked"
  const task = await repo.findById(taskId)
  if (!task || hasCalendarSyncOptOut(task.labels)) return "blocked"
  if (requestedVersion !== undefined && requestedVersion !== Number(task.task_version)) return "blocked"
  const scheduledStart = task.task_kind === "calendar_event" ? task.start_date?.trim() || task.due_date : task.due_date
  if (typeof scheduledStart !== "string" || !scheduledStart.trim()) return "blocked"
  if (
    isMeithealOriginatedEvent(
      task.title,
      typeof task.description === "string" ? task.description : null
    )
  ) {
    return "blocked"
  }
  const title = task.title
  const settings = await repo.getSettings(exportKeys)
  const policy = exportPolicy(settings, entity, manual, config)
  if (!policy) return "blocked"
  const timezone = decodeCalendarSetting(settings.timezone) ?? "Europe/Dublin"
  const window = calendarExportWindow(scheduledStart, task.task_kind === "calendar_event" ? task.end_date : null,
    typeof timezone === "string" ? timezone.trim() : "")
  if (!window) return "invalid_dates"
  const { start, end } = window
  const array = (value: unknown): unknown[] => {
    try {
      const parsed = typeof value === "string" ? JSON.parse(value) : value
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  const writeTicketDetails = policy === "details" && includeDetails
  let ticketUrl: string | undefined
  if (writeTicketDetails) {
    const workPath = await homeAssistantWorkLink(context.scope.boardId, taskId).catch(() => null)
    if (workPath) {
      let baseUrl: string | null = null
      try {
        const { getHABaseUrl } = await import("../ha/ha-connection")
        baseUrl = await getHABaseUrl()
      } catch { /* standalone or unavailable */ }
      ticketUrl = baseUrl ? `${baseUrl.replace(/\/$/, "")}${workPath}` : workPath
    }
  }
  const meta: TaskCalendarMeta = {
    ticketKey: task.ticket_key ?? undefined,
    ticketUrl,
    status: task.status,
    priority: task.priority ?? undefined,
    labels: array(task.labels).filter((item): item is string => typeof item === "string"),
    checklists: array(task.checklists).filter((item): item is { text: string; done: boolean } =>
      Boolean(
        item &&
          typeof item === "object" &&
          typeof (item as { text?: unknown }).text === "string" &&
          typeof (item as { done?: unknown }).done === "boolean"
      )
    )
  }
  const description = buildCalendarDescription(
    typeof task.description === "string" ? task.description : undefined,
    meta,
    { writeTicketDetails }
  )
  const expectedTaskVersion = Number(task.task_version)
  if (!Number.isSafeInteger(expectedTaskVersion) || !(await operationAllowed())) return "blocked"
  const receiptId = crypto.randomUUID()
  let outcome: Delivery = "unavailable"
  let location: string | undefined
  if (writeTicketDetails && task.task_kind === "calendar_event" && settings.calendar_write_ticket_details !== undefined) {
    try {
      const field = JSON.parse(String(task.custom_fields || "{}"))?.location
      if (typeof field === "string" && field.trim()) location = field.trim()
    } catch { /* Older tasks may have no structured fields. */ }
  }
  let reserved = false
  const dispatch = await dispatchCalendarEvent(entity, { summary: title, start, end, description, location }, {
    operationAllowed: async () => {
      if (activeSyncs.get(binding.id)?.config !== config || !calendarCreationAvailable(entity)) return false
      const result = await repo.recordCalendarExport(context, taskId, expectedTaskVersion, receiptId,
        { kind: "reserve", start, end, settings, keys: exportKeys, multiple })
      reserved = result === "reserved"
      if (result !== "reserved") outcome = result
      return reserved
    },
  })
  if (!reserved) return outcome
  if (dispatch === "uncertain") return "uncertain"
  // Keep the reservation unless we can confirm the result with current authority.
  const recorded = await repo.recordCalendarExport(context, taskId, expectedTaskVersion, receiptId,
    { kind: dispatch === "created" ? "acknowledge" : "not_sent" }).catch(() => "uncertain")
  if (recorded === "unavailable") return "unavailable"
  if (recorded !== "created") return "uncertain"
  await mod.getPersistenceClient().execute({
    sql: `INSERT INTO task_activity_log
            (task_id, field, old_value, new_value, actor, actor_type, event_type, summary, correlation_id, created_at)
          VALUES (?, 'calendar_sync', NULL, 'created', 'calendar-sync', 'calendar_sync', 'calendar_sync', ?, ?, ?)`,
    args: [taskId, `Created event on ${entity}. Manage changes in Home Assistant.`, receiptId, Date.now()],
  }).catch(() => {})
  return "created"
}

/** Stop sync for a single entity */
function stopSingleEntitySync(entityId: string): void {
  const state = activeSyncs.get(entityId)
  if (!state) return

  // Clear periodic interval
  if (state.timer) {
    clearInterval(state.timer)
    state.timer = null
  }

  // Abort any in-flight fetch/sync operations
  state.abortController.abort()

  // Call all unsubscribers (entity change listeners + debounce cancel fns)
  state.unsubscribers.forEach((u) => u())

  // Cleanup any orphaned debounce timers for this entity
  const debounceKey = `entity-change-${entityId}`
  const orphanedTimer = debounceTimers.get(debounceKey)
  if (orphanedTimer) {
    clearTimeout(orphanedTimer)
    debounceTimers.delete(debounceKey)
  }

  activeSyncs.delete(entityId)
}

/**
 * Stop all calendar syncs and clean up.
 */
export function stopCalendarSync(bindingId?: string, generation?: number): void {
  if (!bindingId) waitingForCapacity.clear()
  else if (generation === undefined || waitingForCapacity.get(bindingId) === generation)
    waitingForCapacity.delete(bindingId)
  // Copy keys to array first — stopSingleEntitySync deletes from the map,
  // so iterating the map directly risks ConcurrentModificationError
  const entityIds = Array.from(activeSyncs.keys())
  for (const entityId of entityIds) {
    if (bindingId && entityId !== bindingId) continue
    if (generation !== undefined && activeSyncs.get(entityId)?.config.generation !== generation)
      continue
    stopSingleEntitySync(entityId)
  }
}

/**
 * Get current sync status — returns per-entity statuses for multi-calendar support.
 */
export async function getCalendarSyncStatus(scope?: BoardScope) {
  const mod = await getStoreModule(),
    client = mod.getPersistenceClient()
  if (scope) {
    const current = await validateBoardScope(scope, client, { resource: "task", action: "read" })
    if (!current.ok) throw new BoardOperationError(current.errorCode)
  }
  const configuration = await readWorkDestinations(client)
  const aggregate = scope ? await canReadBoardAggregate(client, scope) : false
  const relevant = (id: string) => configuration?.bindings.find((binding) => binding.id === id)
  const count = (id: string, generation: number, value: number | null) => {
    const binding = relevant(id)
    return aggregate &&
      scope &&
      binding?.enabled &&
      binding.generation === generation &&
      binding.destination.boardId === scope.boardId
      ? value
      : null
  }
  const haActive = activeSyncs.size > 0

  const entities: CalendarSyncStatusEntity[] = Array.from(activeSyncs.entries()).map(
    ([entityId, state]) => ({
      bindingId: state.config.bindingId,
      generation: state.config.generation,
      entityId: state.config.entityId,
      source: "ha" as const,
      syncMode: state.config.syncMode ?? "bidirectional",
      writeBack: state.config.writeBack,
      writeTicketDetails: state.config.writeTicketDetails !== false,
      syncIntervalMs: state.config.syncIntervalMs,
      committed: count(state.config.bindingId, state.config.generation, state.committed),
      lastSuccessAt: state.lastSuccessAt,
      lastSyncAt: state.lastSyncAt,
      lastSyncEventCount: count(
        state.config.bindingId,
        state.config.generation,
        state.lastSyncEventCount
      ),
      lastSyncError: state.lastSyncError
    })
  )

  // Include CalDAV sync status
  for (const caldavSyncState of caldavSyncStates.values()) {
    entities.push({
      bindingId: caldavSyncState.bindingId,
      generation: caldavSyncState.generation,
      entityId: "caldav",
      source: "caldav" as const,
      syncMode: caldavSyncState.syncMode,
      writeBack: false,
      syncIntervalMs: caldavSyncState.intervalMs,
      committed: count(caldavSyncState.bindingId, caldavSyncState.generation, caldavSyncState.committed),
      lastSuccessAt: caldavSyncState.lastSuccessAt,
      lastSyncAt: caldavSyncState.lastSyncAt,
      lastSyncEventCount: count(
        caldavSyncState.bindingId,
        caldavSyncState.generation,
        caldavSyncState.lastSyncEventCount
      ),
      lastSyncError: caldavSyncState.lastSyncError,
      ...(caldavSyncState.unsupportedRule && { unsupportedRule: true })
    })
  }

  if (scope) {
    for (let index = entities.length - 1; index >= 0; index--) {
      const entity = entities[index]!
      const binding = relevant(entity.bindingId)
      if (!binding?.enabled || binding.generation !== entity.generation || binding.destination.boardId !== scope.boardId)
        entities.splice(index, 1)
    }
    if (!(await canReadBoardAggregate(client, scope)))
      for (const entity of entities) entity.lastSyncEventCount = entity.committed = null
  }
  if (scope) {
    const current = await validateBoardScope(scope, client, { resource: "task", action: "read" })
    if (!current.ok) throw new BoardOperationError(current.errorCode)
  }
  // Existing top-level metadata follows this explicit context.
  const first = entities[0]

  return {
    active: scope ? entities.length > 0 : haActive || caldavSyncStates.size > 0,
    capacityReached: configuration?.bindings.some(binding => binding.enabled &&
      (!scope || binding.destination.boardId === scope.boardId) &&
      waitingForCapacity.get(binding.id) === binding.generation) ?? false,
    entities,
    entityCount: entities.length,
    entityId: first?.entityId ?? null,
    writeBack: entities.some((e) => e.writeBack),
    lastSyncAt: first?.lastSyncAt ?? null,
    lastSyncEventCount:
      aggregate && entities.every((entity) => entity.lastSyncEventCount !== null)
        ? entities.reduce((sum, e) => sum + (e.lastSyncEventCount ?? 0), 0)
        : null,
    lastSyncError: entities.find((e) => e.lastSyncError)?.lastSyncError ?? null,
    caldavActive: scope
      ? entities.some((entity) => entity.source === "caldav")
      : caldavSyncStates.size > 0
  }
}

/**
 * Get current sync config for all entities (for introspection by API routes).
 */
export function getCalendarSyncConfigs(): CalendarSyncConfig[] {
  return Array.from(activeSyncs.values()).map((s) => s.config)
}

/**
 * Get current sync config (legacy single-entity — returns first).
 */
export function getCalendarSyncConfig(): CalendarSyncConfig | null {
  const first = activeSyncs.values().next()
  return first.done ? null : first.value.config
}

// ─── CalDAV Sync ────────────────────────────────────────────────────

interface CalDAVSyncState {
  collections: ReadonlySet<string>
  bindingId: string
  generation: number
  url: string
  timer: ReturnType<typeof setInterval> | null
  intervalMs: number
  syncMode: CalendarSyncMode
  committed: number | null
  lastSuccessAt: number | null
  lastSyncAt: number | null
  lastSyncEventCount: number | null
  lastSyncError: string | null
  unsupportedRule: boolean
  consecutiveFailures: number
}

const caldavSyncStates = new Map<string, CalDAVSyncState>()
const syncingCalDAVBindings = new Map<string, Promise<void>>()

/**
 * Start periodic CalDAV sync. Independent error boundary — CalDAV
 * failure never impacts HA calendar sync.
 */
export async function startCalDAVSync(
  url: string,
  intervalMs: number,
  binding: { bindingId: string; generation: number },
  collections: readonly string[]
): Promise<void> {
  if (!collections.length) throw new Error("Choose a CalDAV collection.")
  await ensureSchemaOnce()
  await caldavContext(binding)
  const current = caldavSyncStates.get(binding.bindingId)
  if (current?.generation === binding.generation && current.intervalMs === intervalMs && current.url === url &&
    current.collections.size === collections.length && collections.every(id => current.collections.has(id))) return
  stopCalDAVSync(binding.bindingId)

  const state: CalDAVSyncState = {
    ...binding,
    collections: new Set(collections),
    url,
    timer: null,
    intervalMs,
    syncMode: "import",
    committed: null,
    lastSuccessAt: null,
    lastSyncAt: null,
    lastSyncEventCount: null,
    lastSyncError: null,
    unsupportedRule: false,
    consecutiveFailures: 0
  }

  caldavSyncStates.set(binding.bindingId, state)
  // Zero registers the source for explicit manual requests only.
  if (intervalMs > 0) {
    const run = () => {
      if (caldavSyncStates.get(state.bindingId) !== state || state.intervalMs <= 0) return
      void syncCalDAVFromServer(state.bindingId).catch(() => {})
    }
    const previous = syncingCalDAVBindings.get(state.bindingId)
    if (previous) void previous.then(run)
    else run()
    state.timer = setInterval(run, intervalMs)
  }

  logger.log("info", {
    event: "calendar.caldav.started",
    domain: "calendar",
    component: "calendar-bridge",
    request_id: SYS_REQ,
    message: `CalDAV sync started (interval: ${intervalMs}ms)`
  })
}

export function stopRemovedCalDAVSyncs(current: ReadonlyMap<string, number>): void {
  for (const [id, state] of caldavSyncStates) {
    if (current.get(id) !== state.generation) stopCalDAVSync(id)
  }
}

/** Stop CalDAV sync */
export function stopCalDAVSync(bindingId?: string, generation?: number): void {
  for (const [id, state] of caldavSyncStates) {
    if (bindingId && bindingId !== id) continue
    if (generation !== undefined && state.generation !== generation) continue
    if (state.timer) clearInterval(state.timer)
    caldavSyncStates.delete(id)
  }
}
export async function syncCalDAVEvents(
  bindingId: string,
  originatingActor?: BoardScope,
  originatingOperation: WorkOperation = { resource: "task", action: "edit" }
): Promise<CalendarSyncCounts> {
  return syncCalDAVFromServer(bindingId, true, originatingActor, originatingOperation)
}
async function caldavContext(
  config: { bindingId: string; generation: number },
  originatingActor?: BoardScope,
  originatingOperation?: WorkOperation
): Promise<IntegrationScope> {
  const mod = await getStoreModule()
  const resolved = await resolveIntegrationScope(
    mod.getPersistenceClient(),
    config.bindingId,
    config.generation,
    { resource: "task", action: "read" },
    originatingActor,
    originatingOperation
  )
  if (!resolved.ok && (resolved.errorCode === "continuity_locked" || resolved.errorCode === "stale"))
    throw new BoardOperationError(resolved.errorCode)
  if (
    !resolved.ok ||
    resolved.value.binding.purpose !== "calendar.sync" ||
    resolved.value.binding.integration !== "caldav" ||
    resolved.value.binding.sourceId !== "configured-caldav"
  )
    throw new BoardOperationError("unavailable", "CalDAV binding is unavailable")
  return resolved.value
}
async function syncCalDAVFromServer(
  bindingId: string,
  manualRetry = false,
  originatingActor?: BoardScope,
  originatingOperation?: WorkOperation
): Promise<CalendarSyncCounts> {
  const state = caldavSyncStates.get(bindingId)
  if (!state) return { created: 0, updated: 0, total: 0, skipped: "CalDAV binding is unavailable" }
  if (syncingCalDAVBindings.has(bindingId))
    return { created: 0, updated: 0, total: 0, skipped: "CalDAV sync already running" }
  if (manualRetry) state.consecutiveFailures = 0
  if (state.consecutiveFailures >= 5)
    return { created: 0, updated: 0, total: 0, skipped: "CalDAV sync is in failure backoff" }
  const finish = beginImport(syncingCalDAVBindings, bindingId)
  try {
    const context = await caldavContext(state, originatingActor, originatingOperation)
    const result = await importCalDAVEvents(state, context)
    if (result.skipped) return result
    state.lastSyncAt = Date.now()
    state.unsupportedRule = Boolean(result.unsupportedRule)
    if (!result.failed && !state.unsupportedRule) state.lastSuccessAt = state.lastSyncAt
    state.committed = result.created + result.updated
    state.lastSyncEventCount = result.total
    state.lastSyncError = result.failed
      ? "CalDAV sync incomplete; check binding, provider access and database health"
      : state.unsupportedRule ? CALDAV_RULE_WARNING : null
    // An unsupported repeat rule must not pause imports from working collections.
    state.consecutiveFailures = result.failed ? state.consecutiveFailures + 1 : 0
    return result
  } catch {
    state.lastSyncAt = Date.now()
    state.committed = null
    state.unsupportedRule = false
    state.lastSyncError = "CalDAV sync unavailable. Check your Board destination."
    state.consecutiveFailures++
    return { created: 0, updated: 0, total: 0, failed: state.lastSyncError }
  } finally {
    finish()
  }
}

function normalizeCalDAVCalendarKey(baseUrl: string, calendarHref: string): string {
  try {
    const pathname = new URL(calendarHref, baseUrl).pathname.replace(/\/+$/, "")
    return pathname || "/"
  } catch {
    return calendarHref.trim().replace(/\/+$/, "") || "/"
  }
}

async function importCalDAVEvents(
  state: CalDAVSyncState,
  context: IntegrationScope
): Promise<CalendarSyncCounts> {
  await ensureSchemaOnce()
  let totalCreated = 0
  let totalUpdated = 0
  let totalEvents = 0
  try {
    // Dynamic import to avoid loading crypto at module level
    const { decryptCalDAVPassword } = await import(
      "../../pages/api/integrations/calendar/caldav-credentials"
    )
    const { listCalDAVEvents, discoverCalendars } = await import("./caldav-client")
    const mod = await getStoreModule()

    await ensureSchemaOnce()
    const client = guardWorkPersistence(mod.getPersistenceClient())
    const operationAllowed = async () =>
      caldavSyncStates.get(state.bindingId) === state &&
      (await validateIntegrationScope(context, client, { resource: "task", action: "read" })).ok
    if (!(await operationAllowed()))
      return { created: 0, updated: 0, total: 0, skipped: "CalDAV binding is unavailable" }

    const profile = await readCalDAVProfile()
    if (!profile) return { created: 0, updated: 0, total: 0, failed: "CalDAV credentials not configured" }
    if (profile.url !== state.url)
      return { created: 0, updated: 0, total: 0, failed: "CalDAV configuration changed; restart this binding" }
    const config = {
      url: profile.url, username: profile.username, password: decryptCalDAVPassword(profile.encrypted)
    }
    const providerAllowed = async () =>
      await operationAllowed() && JSON.stringify(await readCalDAVProfile()) === JSON.stringify(profile)
    // Discovery and each selected collection stay on the approved current profile.
    const calendars = await discoverCalendars(config, { operationAllowed: providerAllowed })
    if (calendars.length === 0) {
      return { created: 0, updated: 0, total: 0, failed: "No CalDAV calendars found on server" }
    }

    // Discovery alone cannot extend this Board’s approved collection list.
    const now = new Date()
    const start = new Date(now.getTime() - 7 * 86400000) // -7 days
    const end = new Date(now.getTime() + 30 * 86400000) // +30 days
    const timezone = await readSourceTimezone(client)
    const todayStr = calendarToday(timezone, now)

    let failures = 0
    let unsupportedRule = false
    const calendarNames = new Map<string, number>()
    for (const calendar of calendars) {
      calendarNames.set(calendar.displayName, (calendarNames.get(calendar.displayName) ?? 0) + 1)
    }

    const remaining = new Set(state.collections)
    for (const cal of calendars) {
      const id = selectableCollectionId(config.url, cal.href)
      if (!id || !remaining.delete(id)) continue
      try {
        const calendarKey = normalizeCalDAVCalendarKey(config.url, cal.href)
        const legacyCalendarName = calendarNames.get(cal.displayName) === 1 ? cal.displayName : null
        const { events: listed, skippedSeries, unsupportedRules } = await listCalDAVEvents(
          config,
          cal.href,
          start,
          end,
          { operationAllowed: providerAllowed }
        )
        unsupportedRule ||= unsupportedRules > 0
        // Events Meitheal itself wrote or reminded to a calendar are never imported back as new tasks.
        const events = listed.filter(
          (evt) => !isMeithealOriginatedEvent(evt.summary, evt.description)
        )
        const groupedByUid = new Map<string, typeof events>()
        for (const evt of events) {
          const group = groupedByUid.get(evt.uid) ?? []
          group.push(evt)
          groupedByUid.set(evt.uid, group)
        }
        totalEvents += groupedByUid.size

        // Batch dedup: pre-fetch existing UIDs scoped to this calendar in <= 200-param chunks
        const calUids = Array.from(groupedByUid.keys())
        if (!(await providerAllowed())) throw new Error("CalDAV binding changed")
        const discovered = new URL(cal.href, config.url),
          profile = new URL(config.url)
        if (
          discovered.origin !== profile.origin ||
          !calendars.some((selected) => selected.href === cal.href)
        )
          throw new Error("CalDAV selection is unavailable")
        const existingCalLinks = await mod.findTasksByExternalSyncIds(
          { source: "calendar", entityId: calendarKey, externalIds: calUids },
          context
        )
        // Older bound receipts used a collection's display name. Only a unique
        // name in this exact current profile may migrate to its discovered path.
        if (legacyCalendarName && legacyCalendarName !== calendarKey) {
          const legacyLinks = await mod.findTasksByExternalSyncIds(
            { source: "calendar", entityId: legacyCalendarName, externalIds: calUids },
            context
          )
          for (const [uid, link] of legacyLinks)
            if (!existingCalLinks.has(uid)) existingCalLinks.set(uid, link)
        }
        const currentCalTasks = await readSyncedTaskFields(
          context,
          Array.from(existingCalLinks.values())
            .filter((link) => !link.suppressed)
            .map((link) => link.taskId)
        )

        const nowMs = Date.now()
        const calMutations: SyncTaskMutation[] = []
        const review = await calendarDecisions(mod.getPersistenceClient(), context.binding, calendarKey)
        const { decisions } = review
        for (const [uid, allDates] of groupedByUid) {
          const group = allDates.filter(evt => acceptsCalendarDate(decisions.get(uid), evt.recurrenceId ?? evt.dtstart, timezone))
          if (!group.length) {
            const link = existingCalLinks.get(uid)
            if (link && currentCalTasks.has(link.taskId)) refreshHiddenDates(calMutations, "caldav", calendarKey, uid, link,
              allDates.map(evt => ({ start: evt.dtstart, end: evt.dtend, originalStart: evt.recurrenceId })), todayStr, timezone)
            continue
          }
          const replacedCalendarLinks: NonNullable<SyncTaskMutation["replacedCalendarLinks"]> = []
          const wrapped = group.map((evt) => ({
            evt,
            originalStart: evt.recurrenceId,
            start: evt.dtstart,
            end: evt.dtend
          }))
          const selected = selectRepresentativeOccurrence(wrapped, todayStr, timezone)
          const repEvt = selected.representative.evt
          const explicitRRule =
            group.map((evt) => normalizeRRule(evt.rrule)).find((r): r is string => r !== null) ??
            null
          const recurrenceRule = explicitRRule
          // Explicit dates are not evidence of a replacement pattern for an unsupported rule.
          const unsupportedSeries = group.some(event => event.unsupportedRule)
          const inferredRecurrenceRule =
            explicitRRule === null && !unsupportedSeries && selected.occurrences.length >= 2
              ? inferRRuleFromDates(
                  selected.occurrences.map((o) => o.start),
                  timezone
                )
              : null
          const repEnd = ticketEnd(repEvt.dtstart, repEvt.dtend, selected.effectiveEndDay)

          const inboundCalDesc = stripMeithealAttribution(repEvt.description)

          const existingLink = existingCalLinks.get(uid)
          if (existingLink?.suppressed) continue
          const calPreviousPayload = existingLink?.payload ?? null
          const previousCalSeries = readPreviousSyncedFields(calPreviousPayload)
          const repeats =
            unsupportedSeries ||
            recurrenceRule !== null ||
            inferredRecurrenceRule !== null ||
            group.some((event) => event.recurrenceId !== undefined) ||
            Boolean(
              previousCalSeries?.series ||
                previousCalSeries?.rrule ||
                previousCalSeries?.inferredRrule
            )
          const payload = JSON.stringify({
            summary: repEvt.summary,
            location: repEvt.location ?? null,
            dtstart: repEvt.dtstart,
            dtend: repEvt.dtend,
            effective_end: repEnd,
            calendar: cal.displayName,
            calendar_href: calendarKey,
            entity_id: calendarKey,
            rrule: recurrenceRule,
            inferred_rrule: inferredRecurrenceRule,
            series: repeats,
            occurrences: (group.length === allDates.length ? selected : selectRepresentativeOccurrence(
              allDates.map(evt => ({ originalStart: evt.recurrenceId, start: evt.dtstart, end: evt.dtend })), todayStr, timezone
            )).occurrences.map((o) => ({
              original_start: o.originalStart,
              start: o.start,
              end: o.end,
              effective_end: o.effectiveEndDay
            }))
          })

          let existingTaskId = existingLink?.taskId
          if (existingLink && !currentCalTasks.has(existingLink.taskId)) {
            // A deleted CalDAV task stays deleted. A repeating event gets a new task once an
            // occurrence later than the deleted one comes up, as with Home Assistant.
            if (!repeats) continue
            const deletedStart = previousCalSeries?.start
            const deletedDay =
              (deletedStart ? calendarDayFromInput(deletedStart, timezone) : null) ?? "9999-12-31"
            if (selected.startDay <= deletedDay) continue
            replacedCalendarLinks.push({
              externalId: uid,
              taskId: existingLink.taskId,
              confirmationId: existingLink.confirmationId
            })
            existingTaskId = undefined
          }
          if (existingTaskId && existingLink) {
            const currentCalTask = currentCalTasks.get(existingTaskId)
            const calPlan = planInboundCalendarUpdate(
              currentCalTask,
              calPreviousPayload,
              {
                title: repEvt.summary,
                location: repEvt.location,
                start: repEvt.dtstart,
                end: repEnd,
                recurrenceRule,
                repeats
              },
              { timezone, bindingId: context.binding.id }
            )
            calMutations.push({
              kind: "update",
              taskId: existingTaskId,
              ...calPlan,
              // The description is written once, on import. Notes added in Meitheal are
              // kept; CalDAV re-syncs update the title, dates and rule only.
              updatedAt: nowMs,
              confirmation: {
                source: "calendar",
                entityId: calendarKey,
                externalId: uid,
                confirmationSource: "caldav",
                confirmationId: existingLink.confirmationId,
                payload: baselinePayload(currentCalTask, calPlan, calPreviousPayload, payload)
              }
            })
          } else {
            calMutations.push({
              kind: "create",
              taskId: crypto.randomUUID(),
              replacedCalendarLinks,
              idempotencyKey: `caldav-sync-${calendarKey}:${uid}`,
              title: repEvt.summary,
              description: inboundCalDesc ?? `📡 CalDAV event from ${cal.displayName}`,
              eventLocation: repEvt.location,
              status: "backlog",
              priority: 3,
              dueDate: repEvt.dtstart,
              startDate: repEvt.dtstart,
              endDate: repEnd,
              recurrenceRule,
              labels: ["calendar-sync"],
              areaId: context.binding.destination.areaId,
              taskType: "task",
              taskKind: "calendar_event",
              createdAt: nowMs,
              confirmation: {
                source: "calendar",
                entityId: calendarKey,
                externalId: uid,
                confirmationSource: "caldav",
                payload
              }
            })
          }
        }

        let importFailed = skippedSeries > 0
        if (importFailed) {
          logger.log("warn", {
            event: "calendar.caldav.recurrence_limit",
            domain: "calendar",
            component: "calendar-bridge",
            request_id: SYS_REQ,
            message: "Some CalDAV series contain unsupported dates or exceed the scan limit",
            metadata: { skipped_series: skippedSeries }
          })
        }
        if (calMutations.length > 0) {
          const commitRes = await mod.commitSyncMutationChunks(calMutations, context, { review })
          totalCreated += commitRes.created
          totalUpdated += commitRes.updated
          if (commitRes.errors.length > 0) {
            importFailed = true
            logger.log("warn", {
              event: "calendar.caldav.calendar_error",
              domain: "calendar",
              component: "calendar-bridge",
              request_id: SYS_REQ,
              message:
                "Failed to fetch or import a CalDAV calendar; check server access and database health"
            })
          }
        }
        if (importFailed) failures++
      } catch {
        failures++
        logger.log("warn", {
          event: "calendar.caldav.calendar_error",
          domain: "calendar",
          component: "calendar-bridge",
          request_id: SYS_REQ,
          message:
            "Failed to fetch or import a CalDAV calendar; check server access and database health"
        })
      }
    }

    failures += remaining.size
    if (failures > 0 || unsupportedRule) {
      return {
        created: totalCreated,
        updated: totalUpdated,
        total: totalEvents,
        ...(unsupportedRule && { unsupportedRule: true }),
        ...(failures > 0 && { failed: `${failures} CalDAV calendar(s) failed to fetch or import` })
      }
    }

    logger.log("info", {
      event: "calendar.caldav.synced",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `CalDAV sync complete: ${totalCreated} created, ${totalUpdated} already synced, ${totalEvents} total events`
    })

    return { created: totalCreated, updated: totalUpdated, total: totalEvents }
  } catch {
    const message = "CalDAV sync failed; check credentials, server access and database health"

    logger.log("error", {
      event: "calendar.caldav.error",
      domain: "calendar",
      component: "calendar-bridge",
      request_id: SYS_REQ,
      message: `CalDAV sync error: ${message}`
    })

    return { created: totalCreated, updated: totalUpdated, total: totalEvents, failed: message }
  }
}
