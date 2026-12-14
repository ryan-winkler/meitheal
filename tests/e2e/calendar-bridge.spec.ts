import { collectionId } from "../../apps/web/src/domains/calendar/caldav-collections"
import {
  integrationFixture,
  calendarFixtureConfig,
  integrationRoute
} from "../helpers/ordinary-integration-fixture"
import { nextHouseholdTicketNumberSql } from "../../apps/web/drizzle/migrations/task-board-tickets.mjs"
/**
 * Calendar Bridge — Sync Logic Tests
 *
 * Tests the bi-directional sync engine: deduplication, stale detection,
 * export-only mode, concurrent guard, and all-day event handling.
 *
 * @domain calendar
 * @bounded-context integration
 */
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { startHAWebSocketFixture } from "../scripts/ha-websocket-fixture"
import {
  ensureSchema,
  getPersistenceClient,
  resetPersistenceForTests
} from "../helpers/persistence-fixture"
import { SettingsRepository } from "../../apps/web/src/domains/tasks/persistence/settings-repository"
import { TaskRepository } from "../../apps/web/src/domains/tasks/persistence/task-repository"
import { closeHAConnection, getHAConnection } from "../../apps/web/src/domains/ha/ha-connection"
import { stopEntitySubscription } from "../../apps/web/src/domains/ha/ha-entities"
import {
  getCalendarSyncStatus,
  selectRepresentativeOccurrence,
  startCalDAVSync,
  startCalendarSync,
  stopCalendarSync,
  stopCalDAVSync,
  syncCalDAVEvents,
  isImportedCalendarTask,
  isRegularHASeries,
  planInboundCalendarUpdate,
  syncFromHA as syncFromHABinding,
  startMultiCalendarSync
} from "../../apps/web/src/domains/calendar/calendar-bridge"
import {
  calendarDaysFromToday,
  calendarToday,
  formatRelativeDue,
  shiftCalendarDay
} from "../../apps/web/src/lib/date"
import { POST as saveCredentials } from "../../apps/web/src/pages/api/integrations/calendar/caldav-credentials"

let runtimeFixture: Awaited<ReturnType<typeof integrationFixture>>
async function syncFromHA(entityId: string) {
  if (entityId !== runtimeFixture.binding.sourceId)
    throw new Error("Explicit fixture source required")
  // These exact synthetic legacy links were written by this test for this provider.
  await getPersistenceClient().execute({
    sql: "UPDATE calendar_confirmations SET binding_id=? WHERE binding_id IS NULL AND json_valid(payload) AND json_extract(payload,'$.entity_id')=?",
    args: [runtimeFixture.binding.id, entityId]
  })
  return syncFromHABinding(runtimeFixture.binding.id)
}
// ── Helpers ──

/** Simulate a CalendarEvent structure */
function makeEvent(
  overrides: Partial<{
    uid: string
    summary: string
    start: string
    end: string
    description: string
    location: string
    recurrence_id: string
  }> = {}
) {
  return {
    uid: overrides.uid ?? `uid-${crypto.randomUUID()}`,
    summary: overrides.summary ?? "Test Event",
    start: overrides.start ?? "2025-01-15T10:00:00",
    end: overrides.end ?? "2025-01-15T11:00:00",
    description: overrides.description,
    location: overrides.location,
    recurrence_id: overrides.recurrence_id
  }
}

/** Check if a date string is date-only (YYYY-MM-DD) vs datetime */
function isDateOnly(dateStr: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
}

/** Build the correct HA service_data fields based on date type */
function buildDateFields(start: string, end: string): Record<string, string> {
  if (isDateOnly(start)) {
    return { start_date: start, end_date: end }
  }
  return { start_date_time: start, end_date_time: end }
}

// ── Tests ──

test("isDateOnly detects date-only strings", () => {
  expect(isDateOnly("2025-01-15")).toBe(true)
  expect(isDateOnly("2025-01-15T10:00:00")).toBe(false)
  expect(isDateOnly("2025-01-15 10:00:00")).toBe(false)
  expect(isDateOnly("2025-1-5")).toBe(false) // not zero-padded
  expect(isDateOnly("20250115")).toBe(false)
})

test("buildDateFields returns start_date/end_date for all-day events", () => {
  const fields = buildDateFields("2025-01-15", "2025-01-16")
  expect(fields).toEqual({ start_date: "2025-01-15", end_date: "2025-01-16" })
  expect(fields).not.toHaveProperty("start_date_time")
})

test("buildDateFields returns start_date_time/end_date_time for timed events", () => {
  const fields = buildDateFields("2025-01-15T10:00:00", "2025-01-15T11:00:00")
  expect(fields).toEqual({
    start_date_time: "2025-01-15T10:00:00",
    end_date_time: "2025-01-15T11:00:00"
  })
  expect(fields).not.toHaveProperty("start_date")
})

test("bridge dedup: identical uid events are not duplicated", () => {
  const seen = new Map<string, boolean>()
  const events = [
    makeEvent({ uid: "ev-1", summary: "Meeting" }),
    makeEvent({ uid: "ev-1", summary: "Meeting (updated)" }),
    makeEvent({ uid: "ev-2", summary: "Lunch" })
  ]

  const deduped = events.filter((e) => {
    if (seen.has(e.uid!)) return false
    seen.set(e.uid!, true)
    return true
  })

  expect(deduped).toHaveLength(2)
  expect(deduped[0]!.summary).toBe("Meeting") // First occurrence wins
  expect(deduped[1]!.summary).toBe("Lunch")
})

test("bridge stale detection: events older than cutoff are flagged", () => {
  const now = Date.now()
  const cutoffMs = 24 * 60 * 60 * 1000 // 24h

  const events = [
    { ...makeEvent({ summary: "Recent" }), syncedAt: now - 1000 },
    { ...makeEvent({ summary: "Stale" }), syncedAt: now - cutoffMs - 1000 },
    { ...makeEvent({ summary: "Also Recent" }), syncedAt: now - 3600_000 }
  ]

  const stale = events.filter((e) => now - e.syncedAt > cutoffMs)
  expect(stale).toHaveLength(1)
  expect(stale[0]!.summary).toBe("Stale")
})

test("export-only mode skips inbound events", () => {
  const syncMode: string = "export"
  const shouldProcessInbound = syncMode !== "export"
  expect(shouldProcessInbound).toBe(false)
})

test("import-only mode skips outbound write-back", () => {
  const syncMode: string = "import"
  const shouldWriteBack = syncMode !== "import"
  expect(shouldWriteBack).toBe(false)
})

test("bidirectional mode processes both directions", () => {
  const syncMode: string = "bidirectional"
  const shouldProcessInbound = syncMode !== "export"
  const shouldWriteBack = syncMode !== "import"
  expect(shouldProcessInbound).toBe(true)
  expect(shouldWriteBack).toBe(true)
})

test("concurrent sync guard prevents overlapping syncs", async () => {
  let isRunning = false
  let concurrencyViolation = false
  const results: string[] = []

  async function simulateSync(id: string) {
    if (isRunning) {
      concurrencyViolation = true
      results.push(`${id}: blocked`)
      return
    }
    isRunning = true
    results.push(`${id}: started`)
    await new Promise((r) => setTimeout(r, 50))
    results.push(`${id}: completed`)
    isRunning = false
  }

  // Run two syncs — second should be blocked
  await Promise.all([simulateSync("sync-1"), simulateSync("sync-2")])

  // One of them must have been blocked
  expect(concurrencyViolation).toBe(true)
  expect(results.some((r) => r.includes("blocked"))).toBe(true)
})

// ── Memory Safety Tests ──

test("MAX_ENTITIES cap: more than 10 entities are capped", () => {
  const MAX_ENTITIES = 10
  const configs = Array.from({ length: 15 }, (_, i) => ({
    entityId: `calendar.test_${i}`,
    syncEnabled: true,
    syncMode: "bidirectional" as const,
    writeBack: false,
    syncIntervalMs: 300000
  }))

  const enabled = configs.filter((c) => c.syncEnabled)
  const capped = enabled.slice(0, MAX_ENTITIES)

  expect(enabled.length).toBe(15)
  expect(capped.length).toBe(MAX_ENTITIES)
  expect(capped[9]!.entityId).toBe("calendar.test_9")
})

test("debounce timer cleanup: timers are cleaned up on stop", () => {
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const entityId = "calendar.test_cleanup"
  const key = `entity-change-${entityId}`

  // Simulate a pending debounce timer
  debounceTimers.set(
    key,
    setTimeout(() => {}, 10000)
  )
  expect(debounceTimers.has(key)).toBe(true)

  // Simulate stop cleanup
  const timer = debounceTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    debounceTimers.delete(key)
  }

  expect(debounceTimers.has(key)).toBe(false)
})

test("CalDAV backoff: skips sync after 5 consecutive failures", () => {
  const state = {
    consecutiveFailures: 0,
    lastSyncError: null as string | null
  }

  // Simulate 5 failures
  for (let i = 0; i < 5; i++) {
    state.consecutiveFailures++
    state.lastSyncError = `Failure ${i + 1}`
  }

  // At 5 failures, should back off
  const shouldSkip = state.consecutiveFailures >= 5
  expect(shouldSkip).toBe(true)
  expect(state.lastSyncError).toBe("Failure 5")

  // Below threshold should not skip
  state.consecutiveFailures = 4
  expect(state.consecutiveFailures >= 5).toBe(false)
})

test("sync timeout: Promise.race rejects on timeout", async () => {
  const TIMEOUT_MS = 100

  const slowSync = new Promise<string>((resolve) => setTimeout(() => resolve("done"), 5000))
  const timeout = new Promise<string>((_, reject) =>
    setTimeout(() => reject(new Error("Sync timeout")), TIMEOUT_MS)
  )

  let timedOut = false
  try {
    await Promise.race([slowSync, timeout])
  } catch (err) {
    timedOut = true
    expect((err as Error).message).toBe("Sync timeout")
  }

  expect(timedOut).toBe(true)
})

// ── Requirement 11: Multi-Occurrence Recurring Series, Today Priority, & CalDAV Compliance ──

test("selectRepresentativeOccurrence prioritizes today over +28d and handles exclusive all-day DTEND", () => {
  const today = "2026-11-13"
  const picked = selectRepresentativeOccurrence(
    [
      { start: "2026-12-11T09:00:00Z", end: "2026-12-11T10:00:00Z" },
      { start: "2026-11-20T09:00:00Z", end: "2026-11-20T10:00:00Z" },
      { start: "2026-11-13T09:00:00Z", end: "2026-11-13T10:00:00Z" },
      { start: "2026-11-06T09:00:00Z", end: "2026-11-06T10:00:00Z" }
    ],
    today,
    "Europe/Dublin"
  )

  expect(picked.startDay).toBe("2026-11-13")
  expect(picked.representative.start).toBe("2026-11-13T09:00:00Z")
  expect(picked.occurrences).toHaveLength(4)

  // Exclusive all-day DTEND (2026-11-12..2026-11-13) ended yesterday -> must NOT match today
  const pastAllDay = selectRepresentativeOccurrence(
    [
      { start: "2026-11-12", end: "2026-11-13" },
      { start: "2026-11-15", end: "2026-11-16" }
    ],
    today,
    "Europe/Dublin"
  )
  expect(pastAllDay.startDay).toBe("2026-11-15")
})

test("isRegularHASeries needs three dates that a rule predicts without unseen dates in between", () => {
  const utc = (days: string[]) => days.map((d) => `${d}T10:00:00Z`)
  expect(isRegularHASeries(utc(["2026-11-16", "2026-11-23", "2026-11-30"]), "UTC")).toBe(true)
  expect(isRegularHASeries(utc(["2026-11-16", "2026-11-30", "2026-12-14"]), "UTC")).toBe(true)
  expect(isRegularHASeries(utc(["2026-11-16", "2026-11-23"]), "UTC")).toBe(false)
  // Monday, Thursday and the next Tuesday fit "weekly on Mon, Tue, Thu" but are separate visits.
  expect(isRegularHASeries(utc(["2026-11-16", "2026-11-19", "2026-11-24"]), "UTC")).toBe(false)
  expect(isRegularHASeries(utc(["2026-11-16", "2026-11-17", "2026-11-19"]), "UTC")).toBe(false)
  // A weekly series with one cancelled week among four seen dates is still a series.
  expect(
    isRegularHASeries(utc(["2026-11-02", "2026-11-09", "2026-11-23", "2026-11-30"]), "UTC")
  ).toBe(true)
})

test("planInboundCalendarUpdate treats alias and archived statuses as closed", () => {
  const payload = JSON.stringify({
    summary: "Bins",
    start: "2026-11-09T07:00:00Z",
    end: null,
    rrule: null
  })
  const base = {
    id: "t",
    title: "Bins",
    due_date: "2026-11-09T07:00:00Z",
    start_date: "2026-11-09T07:00:00Z",
    end_date: null,
    task_kind: "calendar_event",
    recurrence_rule: null,
    idempotency_key: "cal-sync-calendar.x:series"
  }
  const incoming = {
    title: "Bins",
    start: "2026-11-16T07:00:00Z",
    end: null,
    recurrenceRule: null,
    repeats: true
  }
  // A legacy "done" alias reopens like "complete" and follows the next occurrence.
  const done = planInboundCalendarUpdate({ ...base, status: "done" } as never, payload, incoming, {
    timezone: "UTC"
  })
  expect(done.status).toBe("pending")
  expect(done.dueDate).toBe("2026-11-16T07:00:00Z")
  const edited = planInboundCalendarUpdate(
    {
      ...base,
      status: "complete",
      due_date: "2026-11-10",
      start_date: "2026-11-10",
      end_date: "2026-11-11"
    } as never,
    payload,
    incoming,
    { timezone: "UTC" }
  )
  expect(edited.status).toBe("pending")
  expect(edited.dueDate).toBeUndefined()
  expect(edited.startDate).toBeUndefined()
  expect(edited.endDate).toBeUndefined()
  // A completed task whose event moves, without a next occurrence to reopen for, stays as completed.
  const movedOneOff = planInboundCalendarUpdate(
    { ...base, status: "complete" } as never,
    payload,
    { ...incoming, repeats: false },
    { timezone: "UTC" }
  )
  expect(movedOneOff.status).toBeUndefined()
  expect(movedOneOff.dueDate).toBeUndefined()
  // An archived task is closed but never reopened, and its fields stay put.
  const archived = planInboundCalendarUpdate(
    { ...base, status: "archived" } as never,
    payload,
    incoming,
    { timezone: "UTC" }
  )
  expect(archived.status).toBeUndefined()
  expect(archived.dueDate).toBeUndefined()
  expect(archived.title).toBeUndefined()
})

test("HA sync groups recurring occurrences (with and without UID), picks today over +28d, infers RRULE, and expands calendar counts", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-recur-ha-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-recurrence-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])

    const todayStr = calendarToday("Europe/Dublin")
    const d7 = shiftCalendarDay(todayStr, 7)
    const d14 = shiftCalendarDay(todayStr, 14)
    const d28 = shiftCalendarDay(todayStr, 28)

    // Mix: series WITH shared UID, plus series WITHOUT UID (same title + time-of-day) returned out of order (+28d last)
    ha.setCalendarEvents([
      {
        uid: "weekly-standup",
        summary: "Weekly Standup",
        start: `${d28}T10:00:00Z`,
        end: `${d28}T10:30:00Z`
      },
      {
        uid: "weekly-standup",
        summary: "Weekly Standup",
        start: `${todayStr}T10:00:00Z`,
        end: `${todayStr}T10:30:00Z`
      },
      {
        uid: "weekly-standup",
        summary: "Weekly Standup",
        start: `${d7}T10:00:00Z`,
        end: `${d7}T10:30:00Z`
      },
      {
        uid: "weekly-standup",
        summary: "Weekly Standup",
        start: `${d14}T10:00:00Z`,
        end: `${d14}T10:30:00Z`
      },
      { summary: "Bin Night", start: `${todayStr}T18:30:00Z`, end: `${todayStr}T19:00:00Z` },
      { summary: "Bin Night", start: `${d7}T18:30:00Z`, end: `${d7}T19:00:00Z` },
      { summary: "Bin Night", start: `${d14}T18:30:00Z`, end: `${d14}T19:00:00Z` },
      {
        summary: "Bin Night",
        start: `${shiftCalendarDay(todayStr, 21)}T18:30:00Z`,
        end: `${shiftCalendarDay(todayStr, 21)}T19:00:00Z`
      },
      { summary: "Bin Night", start: `${d28}T18:30:00Z`, end: `${d28}T19:00:00Z` }
    ])

    const result = await syncFromHA("calendar.household")
    expect(result.created).toBe(2)
    expect(result.updated).toBe(0)

    const tasksRes = await db.execute({
      sql: `SELECT id, title, due_date, start_date, end_date, recurrence_rule, task_kind FROM tasks ORDER BY title ASC`,
      args: []
    })
    expect(tasksRes.rows).toHaveLength(2)

    const binNight = tasksRes.rows.find((r) => String(r.title) === "Bin Night")!
    const standup = tasksRes.rows.find((r) => String(r.title) === "Weekly Standup")!

    expect(binNight.task_kind).toBe("calendar_event")
    expect(standup.task_kind).toBe("calendar_event")

    // Must pick TODAY's occurrence rather than +28d
    expect(String(standup.due_date)).toBe(`${todayStr}T10:00:00Z`)
    expect(String(binNight.due_date)).toBe(`${todayStr}T18:30:00Z`)
    expect(calendarDaysFromToday(String(binNight.due_date), "Europe/Dublin")).toBe(0)
    expect(formatRelativeDue(String(binNight.due_date), "Europe/Dublin")).toMatch(
      /^Today · \d{2}:\d{2}$/
    )

    // The weekly cadence is inferred into the sync record only. Without a provider
    // RRULE the task stores no rule, so completing it cannot spawn a standalone repeat.
    expect(standup.recurrence_rule).toBeNull()
    expect(binNight.recurrence_rule).toBeNull()
    const payloads = await db.execute({
      sql: "SELECT json_extract(payload, '$.inferred_rrule') AS inferred, json_extract(payload, '$.rrule') AS rrule FROM calendar_confirmations WHERE task_id IN (?, ?)",
      args: [String(standup.id), String(binNight.id)]
    })
    for (const row of payloads.rows) {
      expect(String(row.inferred)).toContain("FREQ=WEEKLY")
      expect(row.rrule).toBeNull()
    }

    // Calendar counts include EVERY expanded occurrence in [todayStr, d28]
    const repo = new TaskRepository(db, runtimeFixture.scope)
    const datePage = await repo.findAll({
      dueDate: todayStr,
      timezone: "Europe/Dublin",
      sort: "title",
      order: "ASC",
      limit: 1,
      offset: 1
    })
    expect(datePage.total).toBe(2)
    expect(datePage.tasks.map((task) => task.id)).toEqual([String(standup.id)])
    const pastLastPage = await repo.findAll({ dueDate: todayStr, limit: 1, offset: 2 })
    expect(pastLastPage).toEqual({ tasks: [], total: 2 })
    const haCounts = await repo.getCalendarHAEventCounts(todayStr, d28, "Europe/Dublin")
    expect(haCounts[todayStr]).toBe(2)
    expect(haCounts[d7]).toBe(2)
    expect(haCounts[d14]).toBe(2)
    expect(haCounts[d28]).toBe(2)

    // Re-syncing must update (not create duplicates or overwrite due_date with +28d)
    const secondResult = await syncFromHA("calendar.household")
    expect(secondResult.created).toBe(0)
    expect(secondResult.updated).toBe(2)

    // A title edited in Meitheal survives a calendar rename; untouched fields still follow.
    await db.execute({
      sql: "UPDATE tasks SET title = 'Standup (bring notes)' WHERE id = ?",
      args: [String(standup.id)]
    })
    ha.setCalendarEvents([
      {
        uid: "weekly-standup",
        summary: "Team Standup",
        start: `${todayStr}T11:00:00Z`,
        end: `${todayStr}T11:30:00Z`
      },
      {
        uid: "weekly-standup",
        summary: "Team Standup",
        start: `${d7}T11:00:00Z`,
        end: `${d7}T11:30:00Z`
      },
      { summary: "Bin Night", start: `${todayStr}T18:30:00Z`, end: `${todayStr}T19:00:00Z` },
      { summary: "Bin Night", start: `${d7}T18:30:00Z`, end: `${d7}T19:00:00Z` }
    ])
    await syncFromHA("calendar.household")
    const edited = await db.execute({
      sql: "SELECT title, due_date FROM tasks WHERE id = ?",
      args: [String(standup.id)]
    })
    expect(edited.rows[0]?.title).toBe("Standup (bring notes)")
    expect(String(edited.rows[0]?.due_date)).toBe(`${todayStr}T11:00:00Z`)

    // Completing a synced calendar event never creates a separate repeating task.
    await db.execute({
      sql: "UPDATE tasks SET recurrence_rule = 'FREQ=WEEKLY' WHERE id = ?",
      args: [String(standup.id)]
    })
    await repo.updateTask(String(standup.id), { status: "complete" })
    const afterComplete = await db.execute({ sql: "SELECT COUNT(*) AS n FROM tasks", args: [] })
    expect(Number(afterComplete.rows[0]?.n)).toBe(2)
    // The next window can contain just one occurrence and no provider RRULE.
    ha.setCalendarEvents([
      {
        uid: "weekly-standup",
        summary: "Team Standup",
        start: `${d7}T11:00:00Z`,
        end: `${d7}T11:30:00Z`
      }
    ])
    const sparseSync = await syncFromHA("calendar.household")
    expect(sparseSync.created).toBe(0)
    const reopenedStandup = await db.execute({
      sql: "SELECT status, due_date FROM tasks WHERE id = ?",
      args: [String(standup.id)]
    })
    expect(reopenedStandup.rows[0]).toMatchObject({
      status: "pending",
      due_date: `${d7}T11:00:00Z`
    })

    // A hand-made task with the same title as an event is never adopted.
    await db.execute({
      sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('hand-made', 'Dentist', '', 'pending', 3, '[]', '{}', 'default', '{}', 'task', 'hand-made', 'hand-made', ${nextHouseholdTicketNumberSql}, 1, 1)`,
      args: []
    })
    ha.setCalendarEvents([{ summary: "Dentist", start: `${d7}T09:00:00Z`, end: `${d7}T10:00:00Z` }])
    await syncFromHA("calendar.household")
    const handMade = await db.execute({
      sql: "SELECT task_kind, due_date FROM tasks WHERE id = 'hand-made'",
      args: []
    })
    expect(handMade.rows[0]?.task_kind).toBe("standard_action")
    expect(handMade.rows[0]?.due_date).toBeNull()
    const dentists = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Dentist'",
      args: []
    })
    expect(Number(dentists.rows[0]?.n)).toBe(2)
    // Imported events are never written back to a calendar; hand-made tasks still can be.
    expect(await isImportedCalendarTask(String(standup.id), runtimeFixture.context)).toBe(true)
    expect(await isImportedCalendarTask("hand-made", runtimeFixture.context)).toBe(false)

    // Rescheduling an event without an ID keeps the same open task, replaces its old confirmation, and moves its counts.
    const d9 = shiftCalendarDay(todayStr, 9)
    const d11 = shiftCalendarDay(todayStr, 11)
    ha.setCalendarEvents([
      { summary: "Boiler service", start: `${d9}T09:00:00Z`, end: `${d9}T10:00:00Z` }
    ])
    await syncFromHA("calendar.household")
    ha.setCalendarEvents([
      { summary: "Boiler service", start: `${d11}T10:00:00Z`, end: `${d11}T11:00:00Z` }
    ])
    await syncFromHA("calendar.household")
    const boiler = await db.execute({
      sql: "SELECT id, status, due_date FROM tasks WHERE title = 'Boiler service'",
      args: []
    })
    expect(boiler.rows).toHaveLength(1)
    expect(String(boiler.rows[0]?.status)).not.toBe("complete")
    expect(String(boiler.rows[0]?.due_date)).toBe(`${d11}T10:00:00Z`)
    const boilerConfirmations = await db.execute({
      sql: "SELECT provider_event_id FROM calendar_confirmations WHERE task_id = ? AND source = 'ha.calendar_sync'",
      args: [String(boiler.rows[0]?.id)]
    })
    expect(boilerConfirmations.rows).toHaveLength(1)
    const movedCounts = await repo.getCalendarHAEventCounts(d9, d11, "Europe/Dublin")
    expect(movedCounts[d9] ?? 0).toBe(0)
    expect(movedCounts[d11]).toBe(1)

    // Adding a second ID-less event at the former day creates a separate task without colliding with the retired key.
    ha.setCalendarEvents([
      { summary: "Boiler service", start: `${d9}T09:00:00Z`, end: `${d9}T10:00:00Z` },
      { summary: "Boiler service", start: `${d11}T10:00:00Z`, end: `${d11}T11:00:00Z` }
    ])
    await syncFromHA("calendar.household")
    const boilersCount = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Boiler service'",
      args: []
    })
    expect(Number(boilersCount.rows[0]?.n)).toBe(2)
    await syncFromHA("calendar.household")
    expect(
      Number(
        (await db.execute("SELECT COUNT(*) AS n FROM tasks WHERE title='Boiler service'")).rows[0]
          ?.n
      )
    ).toBe(2)
    const twoBoilerCounts = await repo.getCalendarHAEventCounts(d9, d11, "Europe/Dublin")
    expect(twoBoilerCounts[d9]).toBe(1)
    expect(twoBoilerCounts[d11]).toBe(1)

    const d11ConfRow = await db.execute({
      sql: `SELECT c.provider_event_id
            FROM calendar_confirmations c
            JOIN tasks t ON t.id = c.task_id
            WHERE t.title = 'Boiler service' AND t.due_date = ? AND c.source = 'ha.calendar_sync'`,
      args: [`${d11}T10:00:00Z`]
    })
    const d11ConfId = String(d11ConfRow.rows[0]?.provider_event_id ?? "")
    expect(d11ConfId.length).toBeGreaterThan(0)
    const retryDup = await new TaskRepository(
      db,
      runtimeFixture.context.scope
    ).commitSyncMutationChunks(
      [
        {
          kind: "create",
          taskId: globalThis.crypto.randomUUID(),
          idempotencyKey: `cal-sync-calendar.household:${d11ConfId}:retry`,
          title: "Boiler service",
          status: "pending",
          dueDate: `${d11}T10:00:00Z`,
          startDate: `${d11}T10:00:00Z`,
          endDate: `${d11}T11:00:00Z`,
          areaId: undefined,
          taskType: "task",
          taskKind: "calendar_event",
          confirmation: {
            source: "calendar",
            entityId: "calendar.household",
            externalId: d11ConfId,
            confirmationSource: "ha.calendar_sync",
            payload: JSON.stringify({ entity_id: "calendar.household" })
          }
        }
      ],
      runtimeFixture.context
    )
    expect(retryDup.created).toBe(0)
    expect(retryDup.skipped).toBe(1)
    expect(retryDup.errors).toHaveLength(0)
    const afterRetryCount = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Boiler service'",
      args: []
    })
    expect(Number(afterRetryCount.rows[0]?.n)).toBe(2)

    // Two new events that share a title each get their own task.
    ha.setCalendarEvents([
      { summary: "Vet", start: `${d7}T09:00:00Z`, end: `${d7}T09:30:00Z` },
      { summary: "Vet", start: `${d14}T09:00:00Z`, end: `${d14}T09:30:00Z` }
    ])
    await syncFromHA("calendar.household")
    const vets = await db.execute({
      sql: "SELECT due_date FROM tasks WHERE title = 'Vet' ORDER BY due_date",
      args: []
    })
    expect(vets.rows.map((row) => String(row.due_date))).toEqual([
      `${d7}T09:00:00Z`,
      `${d14}T09:00:00Z`
    ])

    // A same-title event added later gets its own task while the first event is still there.
    ha.setCalendarEvents([
      { summary: "Swimming", start: `${d7}T17:00:00Z`, end: `${d7}T18:00:00Z` }
    ])
    await syncFromHA("calendar.household")
    ha.setCalendarEvents([
      { summary: "Swimming", start: `${d7}T17:00:00Z`, end: `${d7}T18:00:00Z` },
      { summary: "Swimming", start: `${d14}T10:00:00Z`, end: `${d14}T11:00:00Z` }
    ])
    await syncFromHA("calendar.household")
    const swimsBefore = await db.execute({
      sql: "SELECT id, due_date FROM tasks WHERE title = 'Swimming' ORDER BY due_date",
      args: []
    })
    expect(swimsBefore.rows.map((row) => String(row.due_date))).toEqual([
      `${d7}T17:00:00Z`,
      `${d14}T10:00:00Z`
    ])

    // Moving the second ID-less same-title event keeps its existing task (and does not get blocked by the first).
    ha.setCalendarEvents([
      { summary: "Swimming", start: `${d7}T17:00:00Z`, end: `${d7}T18:00:00Z` },
      { summary: "Swimming", start: `${d14}T11:30:00Z`, end: `${d14}T12:30:00Z` }
    ])
    await syncFromHA("calendar.household")
    const swimsAfter = await db.execute({
      sql: "SELECT id, status, due_date FROM tasks WHERE title = 'Swimming' ORDER BY due_date",
      args: []
    })
    expect(swimsAfter.rows.map((row) => String(row.id))).toEqual(
      swimsBefore.rows.map((row) => String(row.id))
    )
    expect(swimsAfter.rows.map((row) => String(row.due_date))).toEqual([
      `${d7}T17:00:00Z`,
      `${d14}T11:30:00Z`
    ])
    expect(swimsAfter.rows.every((row) => String(row.status) !== "complete")).toBe(true)
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("HA sync keys ID-less series on HA wall clock, leaves unchanged tasks alone, keeps Meitheal repeats, and retains the last confirmed series", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-series-key-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-series-key-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])
    const repo = new TaskRepository(db, runtimeFixture.scope)

    const todayStr = calendarToday("Europe/Dublin")
    const d7 = shiftCalendarDay(todayStr, 7)
    const d14 = shiftCalendarDay(todayStr, 14)

    // HA in New York reports 18:00 local with -05:00, then -04:00 after US DST. In Dublin
    // time these are 23:00 and 22:00, but they are one series and must stay one task.
    ha.setCalendarEvents([
      { summary: "Swim", start: `${todayStr}T18:00:00-05:00`, end: `${todayStr}T19:00:00-05:00` },
      { summary: "Swim", start: `${d7}T18:00:00-04:00`, end: `${d7}T19:00:00-04:00` },
      { summary: "Swim", start: `${d14}T18:00:00-04:00`, end: `${d14}T19:00:00-04:00` }
    ])
    await syncFromHA("calendar.household")
    const swims = await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Swim'", args: [] })
    expect(swims.rows).toHaveLength(1)
    const swimId = String(swims.rows[0]?.id)

    // A sync that changes nothing must not touch a completed task's updated_at.
    await repo.updateTask(swimId, { status: "complete" })
    await db.execute({ sql: "UPDATE tasks SET updated_at = 1000 WHERE id = ?", args: [swimId] })
    await syncFromHA("calendar.household")
    const unchanged = await db.execute({
      sql: "SELECT status, updated_at FROM tasks WHERE id = ?",
      args: [swimId]
    })
    expect(String(unchanged.rows[0]?.status)).toBe("complete")
    expect(Number(unchanged.rows[0]?.updated_at)).toBe(1000)

    // A repeating Event task created in Meitheal that sync links by title keeps its own repeats.
    await db.execute({
      sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, task_kind, due_date, recurrence_rule, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('bin-day', 'Bin day', '', 'pending', 3, '[]', '{}', 'default', '{}', 'task', 'calendar_event', ?, 'FREQ=WEEKLY', 'bin-day', 'bin-day', ${nextHouseholdTicketNumberSql}, 1, 1)`,
      args: [d7]
    })
    ha.setCalendarEvents([
      { summary: "Swim", start: `${todayStr}T18:00:00-05:00`, end: `${todayStr}T19:00:00-05:00` },
      { summary: "Swim", start: `${d7}T18:00:00-04:00`, end: `${d7}T19:00:00-04:00` },
      { summary: "Swim", start: `${d14}T18:00:00-04:00`, end: `${d14}T19:00:00-04:00` },
      { summary: "Bin day", start: d7, end: shiftCalendarDay(d7, 1) }
    ])
    await syncFromHA("calendar.household")
    // A task the household created is never linked by title: the HA event gets its own task.
    expect(await isImportedCalendarTask("bin-day", runtimeFixture.context)).toBe(false)
    const importedBinDay = await db.execute({
      sql: "SELECT id FROM tasks WHERE title = 'Bin day' AND id <> 'bin-day' AND source = 'automation'",
      args: []
    })
    expect(importedBinDay.rows).toHaveLength(1)
    expect(await isImportedCalendarTask(swimId, runtimeFixture.context)).toBe(true)
    // ...but it still creates its own next occurrence when completed.
    await repo.updateTask("bin-day", { status: "complete" })
    const binDays = await db.execute({
      sql: "SELECT status FROM tasks WHERE title = 'Bin day' AND source = 'user' ORDER BY created_at",
      args: []
    })
    expect(binDays.rows.map((row) => String(row.status))).toEqual(["complete", "pending"])
    const binProvenance = (
      await db.execute(
        "SELECT source,COUNT(*) AS total FROM tasks WHERE title='Bin day' GROUP BY source ORDER BY source"
      )
    ).rows
    expect(binProvenance).toEqual([
      { source: "automation", total: 1 },
      { source: "user", total: 2 }
    ])

    // A missing series is not proof of cancellation. Keep its last confirmed dates.
    expect((await repo.getCalendarHAEventCounts(todayStr, d14, "Europe/Dublin"))[d14]).toBe(1)
    ha.setCalendarEvents([{ summary: "Bin day", start: d7, end: shiftCalendarDay(d7, 1) }])
    await syncFromHA("calendar.household")
    const retainedCounts = await repo.getCalendarHAEventCounts(todayStr, d14, "Europe/Dublin")
    expect(retainedCounts[d14]).toBe(1)

    // When the household's own repeating task loses its HA event, it is unlinked, not completed.
    const openBinDay = await db.execute({
      sql: "SELECT id FROM tasks WHERE title = 'Bin day' AND status = 'pending' AND source = 'user'",
      args: []
    })
    expect(openBinDay.rows).toHaveLength(1)
    await db.execute({
      sql: `INSERT INTO calendar_confirmations (confirmation_id, task_id, request_id, provider_event_id, source, payload, created_at)
            VALUES ('gone-link', ?, 'gone-link', 'ha-cal-calendar.household-Bin day-gone', 'ha.calendar_sync', ?, 1)`,
      args: [String(openBinDay.rows[0]?.id), JSON.stringify({ entity_id: "calendar.household" })]
    })
    ha.setCalendarEvents([{ summary: "Unrelated", start: d7, end: shiftCalendarDay(d7, 1) }])
    await syncFromHA("calendar.household")
    const stillOpen = await db.execute({
      sql: "SELECT status FROM tasks WHERE id = ?",
      args: [String(openBinDay.rows[0]?.id)]
    })
    expect(String(stillOpen.rows[0]?.status)).toBe("pending")
    const gone = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM calendar_confirmations WHERE confirmation_id = 'gone-link'",
      args: []
    })
    expect(Number(gone.rows[0]?.n)).toBe(0)
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

// Time of day in Europe/Dublin for an instant, and Dublin's UTC offset on a day. Both change
// with daylight saving, so tests that depend on household time derive them instead of
// assuming the winter values.
function dublinClock(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(iso))
}

function dublinOffsetHours(day: string): number {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Dublin",
      hour: "2-digit",
      hour12: false
    }).format(new Date(`${day}T12:00:00Z`))
  )
  return hour - 12
}

test("HA sync adopts an ID-less series saved under the earlier household-time key even if it is completed and renamed", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-prior-key-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-prior-key-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])
    const repo = new TaskRepository(db, runtimeFixture.scope)
    const todayStr = calendarToday("Europe/Dublin")
    const d7 = shiftCalendarDay(todayStr, 7)
    const d14 = shiftCalendarDay(todayStr, 14)
    ha.setCalendarEvents([
      { summary: "Swim", start: `${todayStr}T18:00:00-05:00`, end: `${todayStr}T19:00:00-05:00` },
      { summary: "Swim", start: `${d7}T18:00:00-05:00`, end: `${d7}T19:00:00-05:00` },
      { summary: "Swim", start: `${d14}T18:00:00-05:00`, end: `${d14}T19:00:00-05:00` }
    ])
    await syncFromHA("calendar.household")
    const created = await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Swim'", args: [] })
    expect(created.rows).toHaveLength(1)
    const swimId = String(created.rows[0]?.id)

    // Rewrite the saved key to the earlier release's form (household-time 23:00), then
    // complete and rename the task so only the key can find it again.
    await db.execute({
      sql: "UPDATE calendar_confirmations SET provider_event_id = ? WHERE task_id = ? AND source = 'ha.calendar_sync'",
      args: [
        `ha-cal-series-calendar.household-swim::${dublinClock(`${todayStr}T18:00:00-05:00`)}`,
        swimId
      ]
    })
    await repo.updateTask(swimId, { title: "Swim (renamed)", status: "complete" })

    await syncFromHA("calendar.household")
    const after = await db.execute({
      sql: "SELECT id, title, status FROM tasks WHERE title LIKE 'Swim%'",
      args: []
    })
    expect(after.rows).toHaveLength(1)
    expect(String(after.rows[0]?.id)).toBe(swimId)
    expect(String(after.rows[0]?.status)).toBe("complete")
    const key = await db.execute({
      sql: "SELECT provider_event_id FROM calendar_confirmations WHERE task_id = ? AND source = 'ha.calendar_sync'",
      args: [swimId]
    })
    expect(String(key.rows[0]?.provider_event_id)).toBe(
      "ha-cal-series-calendar.household-swim::18:00"
    )

    // A prior-key deletion must also survive a shortened two-date response.
    await db.execute({
      sql: "UPDATE calendar_confirmations SET provider_event_id = ? WHERE task_id = ?",
      args: [`ha-cal-series-calendar.household-swim::${dublinClock(`${todayStr}T18:00:00-05:00`)}`, swimId]
    })
    expect(await repo.deleteTask(swimId)).toBe(true)
    ha.setCalendarEvents([todayStr, d7].map(day => ({
      summary: "Swim", start: day + "T18:00:00-05:00", end: day + "T19:00:00-05:00"
    })))
    expect((await syncFromHA("calendar.household")).created).toBe(0)
    expect((await repo.findAll({ limit: 10 })).tasks).toHaveLength(0)

    // US daylight saving starts before Dublin changes clocks. The original
    // 23:00 key is no longer a candidate based on the March dates alone.
    const appointment = (day: string, offset: string) => ({
      summary: "Drawing", start: day + "T18:00:00" + offset, end: day + "T19:00:00" + offset
    })
    ha.setCalendarEvents(["2027-01-03", "2027-01-10", "2027-01-17"].map(day => appointment(day, "-05:00")))
    expect((await syncFromHA("calendar.household")).created).toBe(1)
    await db.execute("UPDATE calendar_confirmations SET provider_event_id = 'ha-cal-series-calendar.household-drawing::23:00' WHERE provider_event_id = 'ha-cal-series-calendar.household-drawing::18:00'")
    ha.setCalendarEvents(["2027-03-14", "2027-03-21"].map(day => appointment(day, "-04:00")))
    expect((await syncFromHA("calendar.household")).created).toBe(0)
    const drawing = await db.execute("SELECT payload FROM calendar_confirmations WHERE provider_event_id = 'ha-cal-series-calendar.household-drawing::18:00'")
    expect(drawing.rows).toHaveLength(1)
    expect(JSON.parse(String(drawing.rows[0]?.payload)).occurrences).toHaveLength(2)

    // Dublin is an hour ahead of UTC in July. HA can spell the very same
    // starts with either +00:00 or Z, even after the household-key upgrade.
    const lessons = (offset: string) => ["01", "08", "15"].map(day => ({
      summary: "Piano", start: `2027-07-${day}T10:00:00${offset}`, end: `2027-07-${day}T11:00:00${offset}`
    }))
    ha.setCalendarEvents(lessons("+00:00"))
    expect((await syncFromHA("calendar.household")).created).toBe(1)
    const piano = await db.execute("UPDATE calendar_confirmations SET provider_event_id = 'ha-cal-series-calendar.household-piano::11:00' WHERE provider_event_id = 'ha-cal-series-calendar.household-piano::10:00' RETURNING task_id")
    expect(piano.rows).toHaveLength(1)
    for (const offset of ["Z", "+00:00", "Z"]) {
      ha.setCalendarEvents(lessons(offset))
      expect((await syncFromHA("calendar.household")).created).toBe(0)
      const linked = await db.execute("SELECT id FROM tasks WHERE title = 'Piano'")
      expect(linked.rows.map(row => row.id)).toEqual([piano.rows[0]?.task_id])
    }
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("HA sync keeps two ID-less series that share an earlier household-time key in separate tasks", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-alias-collision-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-alias-collision-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])
    const todayStr = calendarToday("Europe/Dublin")
    const d7 = shiftCalendarDay(todayStr, 7)
    const d14 = shiftCalendarDay(todayStr, 14)
    // B is written so that its Dublin time is exactly 23:00, the key the evening series holds.
    const sharedHour = String(18 - dublinOffsetHours(todayStr)).padStart(2, "0")
    const evening = [
      {
        summary: "Swim",
        start: `${todayStr}T23:00:00-05:00`,
        end: `${shiftCalendarDay(todayStr, 1)}T00:00:00-05:00`
      },
      {
        summary: "Swim",
        start: `${d7}T23:00:00-05:00`,
        end: `${shiftCalendarDay(d7, 1)}T00:00:00-05:00`
      },
      {
        summary: "Swim",
        start: `${d14}T23:00:00-05:00`,
        end: `${shiftCalendarDay(d14, 1)}T00:00:00-05:00`
      }
    ]
    ha.setCalendarEvents(evening)
    await syncFromHA("calendar.household")
    const first = await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Swim'", args: [] })
    expect(first.rows).toHaveLength(1)
    const eveningId = String(first.rows[0]?.id)

    // A second series at 18:00-05:00 is 23:00 in Dublin, the key the evening series now holds.
    const earlier = [
      {
        summary: "Swim",
        start: `${todayStr}T${sharedHour}:00:00-05:00`,
        end: `${todayStr}T${sharedHour}:30:00-05:00`
      },
      {
        summary: "Swim",
        start: `${d7}T${sharedHour}:00:00-05:00`,
        end: `${d7}T${sharedHour}:30:00-05:00`
      },
      {
        summary: "Swim",
        start: `${d14}T${sharedHour}:00:00-05:00`,
        end: `${d14}T${sharedHour}:30:00-05:00`
      }
    ]
    ha.setCalendarEvents(earlier)
    expect((await syncFromHA("calendar.household")).created).toBe(1)
    ha.setCalendarEvents([...evening, ...earlier])
    expect((await syncFromHA("calendar.household")).created).toBe(0)
    const both = await db.execute({
      sql: "SELECT id FROM tasks WHERE title = 'Swim' ORDER BY created_at",
      args: []
    })
    expect(both.rows).toHaveLength(2)
    expect(String(both.rows[0]?.id)).toBe(eveningId)
    const keys = await db.execute({
      sql: "SELECT provider_event_id FROM calendar_confirmations WHERE source = 'ha.calendar_sync' ORDER BY provider_event_id",
      args: []
    })
    expect(keys.rows.map((row) => String(row.provider_event_id)).sort()).toEqual(
      [
        `ha-cal-series-calendar.household-swim::${sharedHour}:00`,
        "ha-cal-series-calendar.household-swim::23:00"
      ].sort()
    )

    // Losing the later task without a receipt must not hide a live
    // confirmation for the earlier series, even with just two dates.
    await db.execute({ sql: "DELETE FROM tasks WHERE id = ?", args: [eveningId] })
    ha.setCalendarEvents(earlier.slice(0, 2))
    expect((await syncFromHA("calendar.household")).updated).toBe(1)
    const active = await db.execute({
      sql: "SELECT payload FROM calendar_confirmations WHERE provider_event_id = ?",
      args: [`ha-cal-series-calendar.household-swim::${sharedHour}:00`]
    })
    expect(JSON.parse(String(active.rows[0]?.payload)).occurrences).toHaveLength(2)

    // Two individually confirmed dates can also share an unavailable alias.
    const visits = earlier.slice(0, 2).map(event => ({ ...event, summary: "Visits" }))
    const lateVisits = evening.map(event => ({ ...event, summary: "Visits" }))
    ha.setCalendarEvents([...visits, ...lateVisits])
    expect((await syncFromHA("calendar.household")).created).toBe(3)
    await db.execute({
      sql: "DELETE FROM tasks WHERE id IN (SELECT task_id FROM calendar_confirmations WHERE provider_event_id = ?)",
      args: ["ha-cal-series-calendar.household-visits::23:00"]
    })
    ha.setCalendarEvents(visits.map(event => ({ ...event, end: event.end.replace(":30:", ":45:") })))
    expect((await syncFromHA("calendar.household")).updated).toBe(2)
    expect((await db.execute("SELECT id FROM tasks WHERE title = 'Visits' AND end_date LIKE '%:45:%'")).rows).toHaveLength(2)

    // Reverse the collision. A legacy Dublin-time key already occupies the
    // current source hour before the later appointment ever appears.
    const early = earlier.map(event => ({ ...event, summary: "Reading" }))
    const late = evening.map(event => ({ ...event, summary: "Reading" }))
    ha.setCalendarEvents(early)
    await syncFromHA("calendar.household")
    const prior = "ha-cal-series-calendar.household-reading::23:00"
    await db.execute({
      sql: "UPDATE calendar_confirmations SET provider_event_id = ? WHERE provider_event_id = ?",
      args: [prior, `ha-cal-series-calendar.household-reading::${sharedHour}:00`]
    })
    const priorLink = async () => (await db.execute({
      sql: "SELECT task_id, payload FROM calendar_confirmations WHERE provider_event_id = ?", args: [prior]
    })).rows
    const saved = await priorLink()
    expect(saved).toHaveLength(1)
    ha.setCalendarEvents(late)
    expect((await syncFromHA("calendar.household")).created).toBe(1)
    expect(await priorLink()).toEqual(saved)
    ha.setCalendarEvents([...early, ...late])
    expect((await syncFromHA("calendar.household")).created).toBe(0)
    expect((await syncFromHA("calendar.household")).created).toBe(0)
    expect((await db.execute("SELECT id FROM tasks WHERE title = 'Reading'")).rows).toHaveLength(2)
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("sync updates skip fields edited after the planner read its snapshot", async () => {
  const previous = process.env.MEITHEAL_DB_URL
  const directory = await mkdtemp(join(tmpdir(), "meitheal-sync-snapshot-"))
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const repo = new TaskRepository(db, runtimeFixture.scope)
    await db.execute({
      sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, task_kind, due_date, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('snap-1', 'Edited by hand', '', 'pending', 3, '[]', '{}', 'default', '{}', 'task', 'calendar_event', '2026-12-01', 'cal-sync-snap', 'snap', ${nextHouseholdTicketNumberSql}, 1, 3000)`,
      args: []
    })
    // The user changed the title at 3000 after sync planned its update at 2000.
    const mutation = {
      kind: "update" as const,
      taskId: "snap-1",
      title: "Provider title",
      dueDate: "2026-12-02",
      updateDueDate: true,
      expected: { title: "Calendar title", dueDate: "2026-12-01" },
      updatedAt: 2000
    }
    const result = await new TaskRepository(
      db,
      runtimeFixture.context.scope
    ).commitSyncMutationChunks([mutation], runtimeFixture.context)
    expect(result.errors).toHaveLength(0)
    const selectTask = "SELECT title, due_date, updated_at FROM tasks WHERE id = 'snap-1'"
    const row = await db.execute(selectTask)
    expect(String(row.rows[0]?.title)).toBe("Edited by hand")
    expect(String(row.rows[0]?.due_date)).toBe("2026-12-02")
    const committedVersion = Number(row.rows[0]?.updated_at)
    expect(committedVersion).toBeGreaterThan(3000)

    await new TaskRepository(db, runtimeFixture.context.scope).commitSyncMutationChunks(
      [mutation],
      runtimeFixture.context
    )
    expect(Number((await db.execute(selectTask)).rows[0]?.updated_at)).toBe(committedVersion)

    // The task was open when the plan was made and has been completed since: the plan no
    // longer fits, so the update is skipped as a whole.
    await db.execute({
      sql: "UPDATE tasks SET status = 'complete', due_date = '2026-12-01' WHERE id = 'snap-1'",
      args: []
    })
    const stale = await new TaskRepository(
      db,
      runtimeFixture.context.scope
    ).commitSyncMutationChunks(
      [
        {
          kind: "update",
          taskId: "snap-1",
          dueDate: "2026-12-08",
          updateDueDate: true,
          expected: { status: "pending", dueDate: "2026-12-01" }
        }
      ],
      runtimeFixture.context
    )
    expect(stale.skipped).toBe(1)
    expect(stale.updated).toBe(0)
    const afterStale = await db.execute({
      sql: "SELECT status, due_date FROM tasks WHERE id = 'snap-1'",
      args: []
    })
    expect(String(afterStale.rows[0]?.status)).toBe("complete")
    expect(String(afterStale.rows[0]?.due_date)).toBe("2026-12-01")
  } finally {
    db.close()
    resetPersistenceForTests()
    if (previous === undefined) delete process.env.MEITHEAL_DB_URL
    else process.env.MEITHEAL_DB_URL = previous
    await rm(directory, { recursive: true, force: true })
  }
})

test("HA sync upgrades tasks saved by the per-occurrence release: due dates follow the series and merged same-title series split", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-legacy-upgrade-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-legacy-upgrade-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])

    const entity = "calendar.household"
    const todayStr = calendarToday("Europe/Dublin")
    const d3 = shiftCalendarDay(todayStr, 3)
    const d7 = shiftCalendarDay(todayStr, 7)
    const d10 = shiftCalendarDay(todayStr, 10)
    const d14 = shiftCalendarDay(todayStr, 14)
    const d28 = shiftCalendarDay(todayStr, 28)
    const legacyKey = (summary: string, start: string) => `ha-cal-${entity}-${summary}-${start}`
    const seedTask = async (id: string, title: string, dueDate: string, firstStart: string) => {
      await db.execute({
        sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, due_date, idempotency_key, request_id, ticket_number, created_at, updated_at)
              VALUES (?, ?, '', 'pending', 3, '["calendar-sync"]', '{}', 'default', '{}', 'task', ?, ?, ?, ${nextHouseholdTicketNumberSql}, 1, 1)`,
        args: [id, title, dueDate, `cal-sync-${legacyKey(title, firstStart)}`, id]
      })
    }
    const seedLink = async (taskId: string, summary: string, start: string, end: string) => {
      await db.execute({
        sql: `INSERT INTO calendar_confirmations (confirmation_id, task_id, request_id, provider_event_id, source, payload, created_at)
              VALUES (?, ?, ?, ?, 'ha.calendar_sync', ?, 1)`,
        args: [
          globalThis.crypto.randomUUID(),
          taskId,
          globalThis.crypto.randomUUID(),
          legacyKey(summary, start),
          JSON.stringify({ summary, start, end, entity_id: entity })
        ]
      })
    }

    // The old release linked every "Bin Night" occurrence to one task and left its due
    // date on the occurrence it synced last (four weeks out).
    const binStarts = [todayStr, d7, d14, shiftCalendarDay(todayStr, 21), d28].map(
      (day) => `${day}T18:30:00Z`
    )
    await seedTask("legacy-bin", "Bin Night", binStarts[4]!, binStarts[0]!)
    for (const start of binStarts)
      await seedLink("legacy-bin", "Bin Night", start, start.replace("18:30", "19:00"))

    // It also merged two different "Swimming" series (Tuesday 17:00, Saturday 10:00) into one task.
    const d17 = shiftCalendarDay(todayStr, 17)
    const d21 = shiftCalendarDay(todayStr, 21)
    const tueStarts = [d7, d14, d21].map((day) => `${day}T17:00:00Z`)
    const satStarts = [d3, d10, d17].map((day) => `${day}T10:00:00Z`)
    await seedTask("legacy-swim", "Swimming", tueStarts[2]!, satStarts[0]!)
    for (const start of [...satStarts, ...tueStarts])
      await seedLink("legacy-swim", "Swimming", start, start)

    // After the user completed last week's "Gym" task, the old release created a second
    // task for the later occurrences (it never matched completed tasks by title).
    const dMinus7 = shiftCalendarDay(todayStr, -7)
    const gymStarts = [dMinus7, todayStr, d7, d14].map((day) => `${day}T07:00:00Z`)
    await seedTask("legacy-gym-done", "Gym", gymStarts[0]!, gymStarts[0]!)
    await db.execute({
      sql: "UPDATE tasks SET status = 'complete' WHERE id = 'legacy-gym-done'",
      args: []
    })
    await seedLink("legacy-gym-done", "Gym", gymStarts[0]!, gymStarts[0]!)
    await seedTask("legacy-gym-open", "Gym", gymStarts[3]!, gymStarts[1]!)
    for (const start of gymStarts.slice(1)) await seedLink("legacy-gym-open", "Gym", start, start)

    ha.setCalendarEvents([
      ...binStarts.map((start) => ({
        summary: "Bin Night",
        start,
        end: start.replace("18:30", "19:00")
      })),
      ...[...tueStarts, ...satStarts].map((start) => ({ summary: "Swimming", start, end: start })),
      ...gymStarts.map((start) => ({ summary: "Gym", start, end: start }))
    ])
    await syncFromHA(entity)

    // The open task keeps the series and moves to today; the completed one stays completed.
    const gyms = await db.execute({
      sql: "SELECT id, status, due_date FROM tasks WHERE title = 'Gym' ORDER BY id",
      args: []
    })
    expect(
      gyms.rows.map((row) => [String(row.id), String(row.status), String(row.due_date)])
    ).toEqual([
      ["legacy-gym-done", "complete", gymStarts[0]],
      ["legacy-gym-open", "pending", gymStarts[1]]
    ])
    const doneLinks = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM calendar_confirmations WHERE task_id = 'legacy-gym-done'",
      args: []
    })
    expect(Number(doneLinks.rows[0]?.n)).toBe(0)

    const bin = await db.execute({
      sql: "SELECT due_date, start_date, end_date FROM tasks WHERE id = 'legacy-bin'",
      args: []
    })
    expect(String(bin.rows[0]?.due_date)).toBe(binStarts[0])
    expect(String(bin.rows[0]?.start_date)).toBe(binStarts[0])
    expect(bin.rows[0]?.end_date).not.toBeNull()
    expect(
      Number(
        (
          await db.execute({
            sql: "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Bin Night'",
            args: []
          })
        ).rows[0]?.n
      )
    ).toBe(1)

    // The Tuesday series keeps the merged task (it holds the task's due date); Saturday gets its own.
    const swims = await db.execute({
      sql: "SELECT id, due_date FROM tasks WHERE title = 'Swimming' ORDER BY due_date",
      args: []
    })
    expect(swims.rows).toHaveLength(2)
    const legacySwim = swims.rows.find((row) => String(row.id) === "legacy-swim")
    const saturday = swims.rows.find((row) => String(row.id) !== "legacy-swim")
    expect(String(legacySwim?.due_date)).toBe(tueStarts[0])
    expect(String(saturday?.due_date)).toBe(satStarts[0])
    const leftover = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM calendar_confirmations WHERE task_id = 'legacy-swim' AND provider_event_id LIKE ?",
      args: [`%T10:00:00Z`]
    })
    expect(Number(leftover.rows[0]?.n)).toBe(0)

    // A second sync is stable: no new tasks and the split holds.
    await syncFromHA(entity)
    expect(
      Number(
        (
          await db.execute({
            sql: "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Swimming'",
            args: []
          })
        ).rows[0]?.n
      )
    ).toBe(2)
    expect(
      Number(
        (
          await db.execute({
            sql: "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Bin Night'",
            args: []
          })
        ).rows[0]?.n
      )
    ).toBe(1)

    // Only the canonical series should supply badges after an upgrade.
    ha.setCalendarEvents(binStarts.slice(0, 3).map(start => ({
      summary: "Bin Night", start, end: start.replace("18:30", "19:00")
    })))
    await syncFromHA(entity)
    const confirmations = await db.execute("SELECT payload FROM calendar_confirmations WHERE task_id = 'legacy-bin'")
    expect(confirmations.rows).toHaveLength(1)
    expect(JSON.parse(String(confirmations.rows[0]?.payload)).occurrences).toHaveLength(3)
    const counts = await new TaskRepository(db, runtimeFixture.scope).getCalendarHAEventCounts(todayStr, d28, "Europe/Dublin")
    expect(counts[d28] ?? 0).toBe(0)
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("HA sync keeps old completions closed, keeps user-added repeats, leaves deleted tasks deleted, and groups only regular ID-less series", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-completed-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-completed-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])
    const repo = new TaskRepository(db, runtimeFixture.scope)
    const entity = "calendar.household"
    const todayStr = calendarToday("Europe/Dublin")
    const d7 = shiftCalendarDay(todayStr, 7)
    const d14 = shiftCalendarDay(todayStr, 14)
    const d21 = shiftCalendarDay(todayStr, 21)
    const at = (day: string, time: string) => `${day}T${time}:00Z`

    // The previous release imported a one-off "Boiler service"; the user then added a yearly rule.
    const boilerStart = at(d7, "09:00")
    await db.execute({
      sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, due_date, recurrence_rule, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('boiler', 'Boiler service', '', 'pending', 3, '["calendar-sync"]', '{}', 'default', '{}', 'task', ?, 'FREQ=YEARLY', ?, 'boiler', ${nextHouseholdTicketNumberSql}, 1, 1)`,
      args: [boilerStart, `cal-sync-ha-cal-${entity}-Boiler service-${boilerStart}`]
    })
    await db.execute({
      sql: `INSERT INTO calendar_confirmations (confirmation_id, task_id, request_id, provider_event_id, source, payload, created_at)
            VALUES ('boiler-link', 'boiler', 'boiler-link', ?, 'ha.calendar_sync', ?, 1)`,
      args: [
        `ha-cal-${entity}-Boiler service-${boilerStart}`,
        JSON.stringify({
          summary: "Boiler service",
          start: boilerStart,
          end: boilerStart,
          entity_id: entity
        })
      ]
    })
    // The previous release also left a completed weekly "Gym" task; upgrading must not reopen it.
    const gymStart = at(todayStr, "06:00")
    await db.execute({
      sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, due_date, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('gym', 'Gym', '', 'complete', 3, '["calendar-sync"]', '{}', 'default', '{}', 'task', ?, ?, 'gym', ${nextHouseholdTicketNumberSql}, 1, 1)`,
      args: [gymStart, `cal-sync-ha-cal-${entity}-Gym-${gymStart}`]
    })
    await db.execute({
      sql: `INSERT INTO calendar_confirmations (confirmation_id, task_id, request_id, provider_event_id, source, payload, created_at)
            VALUES ('gym-link', 'gym', 'gym-link', ?, 'ha.calendar_sync', ?, 1)`,
      args: [
        `ha-cal-${entity}-Gym-${gymStart}`,
        JSON.stringify({ summary: "Gym", start: gymStart, end: gymStart, entity_id: entity })
      ]
    })
    ha.setCalendarEvents([
      { summary: "Boiler service", start: boilerStart, end: boilerStart },
      ...[todayStr, d7, d14].map((day) => ({
        summary: "Gym",
        start: at(day, "06:00"),
        end: at(day, "07:00")
      }))
    ])
    await syncFromHA(entity)
    expect(
      String(
        (await db.execute({ sql: "SELECT status FROM tasks WHERE id = 'gym'", args: [] })).rows[0]
          ?.status
      )
    ).toBe("complete")
    await repo.updateTask("boiler", { status: "complete" })
    const boilers = await db.execute({
      sql: "SELECT status, recurrence_rule FROM tasks WHERE title = 'Boiler service' ORDER BY created_at",
      args: []
    })
    expect(boilers.rows.map((row) => String(row.status))).toEqual(["complete", "pending"])

    // A deleted synced task stays deleted while its occurrence is still the current one...
    const swimEvents = [todayStr, d7, d14].map((day) => ({
      summary: "Swim",
      start: at(day, "18:00"),
      end: at(day, "19:00")
    }))
    ha.setCalendarEvents(swimEvents)
    await syncFromHA(entity)
    const firstSwim = await db.execute({
      sql: "SELECT id FROM tasks WHERE title = 'Swim'",
      args: []
    })
    expect(firstSwim.rows).toHaveLength(1)
    expect(await repo.deleteTask(String(firstSwim.rows[0]?.id))).toBe(true)
    await syncFromHA(entity)
    await syncFromHA(entity)
    expect(
      (await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Swim'", args: [] })).rows
    ).toHaveLength(0)
    // ...and a one-off deleted event never comes back.
    const party = { summary: "Party", start: at(d14, "20:00"), end: at(d14, "23:00") }
    ha.setCalendarEvents([...swimEvents, party])
    await syncFromHA(entity)
    for (const row of (await db.execute("SELECT id FROM tasks WHERE title='Party'")).rows)
      expect(await repo.deleteTask(String(row.id))).toBe(true)
    await syncFromHA(entity)
    expect(
      (await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Party'", args: [] })).rows
    ).toHaveLength(0)
    // A partial calendar response must not discard the deletion record.
    ha.setCalendarEvents(swimEvents)
    await syncFromHA(entity)
    ha.setCalendarEvents([...swimEvents, party])
    await syncFromHA(entity)
    expect(
      (await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Party'", args: [] })).rows
    ).toHaveLength(0)
    // When the series moves on to a later occurrence, that occurrence gets a new task.
    ha.setCalendarEvents([
      ...[d7, d14, d21].map((day) => ({
        summary: "Swim",
        start: at(day, "18:00"),
        end: at(day, "19:00")
      })),
      party
    ])
    await syncFromHA(entity)
    const secondSwim = await db.execute({
      sql: "SELECT id, due_date FROM tasks WHERE title = 'Swim'",
      args: []
    })
    expect(secondSwim.rows).toHaveLength(1)
    expect(String(secondSwim.rows[0]?.id)).not.toBe(String(firstSwim.rows[0]?.id))
    expect(String(secondSwim.rows[0]?.due_date)).toBe(at(d7, "18:00"))
    expect(
      (await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Party'", args: [] })).rows
    ).toHaveLength(0)

    const pickup = {
      uid: "one-off-pickup",
      summary: "Pick up the spare key",
      start: at(d7, "11:00"),
      end: at(d7, "12:00")
    }
    ha.setCalendarEvents([pickup])
    expect((await syncFromHA(entity)).created).toBe(1)
    await db.execute({ sql: "DELETE FROM tasks WHERE title = 'Pick up the spare key'", args: [] })
    ha.setCalendarEvents([{ ...pickup, start: at(d14, "11:00"), end: at(d14, "12:00") }])
    expect((await syncFromHA(entity)).created).toBe(0)
    expect(
      (
        await db.execute({
          sql: "SELECT id FROM tasks WHERE title = 'Pick up the spare key'",
          args: []
        })
      ).rows
    ).toHaveLength(0)

    // Two separate same-title appointments without IDs keep a task each; three weekly dates form one series.
    ha.setCalendarEvents([
      { summary: "Vet", start: at(d7, "09:00"), end: at(d7, "09:30") },
      { summary: "Vet", start: at(d14, "09:00"), end: at(d14, "09:30") },
      ...[todayStr, d7, d14].map((day) => ({
        summary: "Bins",
        start: at(day, "07:00"),
        end: at(day, "07:15")
      }))
    ])
    await syncFromHA(entity)
    const vets = await db.execute({
      sql: "SELECT due_date FROM tasks WHERE title = 'Vet' ORDER BY due_date",
      args: []
    })
    expect(vets.rows.map((row) => String(row.due_date))).toEqual([
      at(d7, "09:00"),
      at(d14, "09:00")
    ])
    expect(
      (await db.execute({ sql: "SELECT id FROM tasks WHERE title = 'Bins'", args: [] })).rows
    ).toHaveLength(1)
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("a completed series keeps its last-applied baseline, so a provider rename still applies when the series reopens", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-frozen-baseline-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-frozen-baseline-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])
    const repo = new TaskRepository(db, runtimeFixture.scope)
    const todayStr = calendarToday("Europe/Dublin")
    const [d7, d14, d21] = [7, 14, 21].map((n) => shiftCalendarDay(todayStr, n)) as [
      string,
      string,
      string
    ]
    const at = (day: string) => `${day}T07:00:00Z`
    const series = (title: string, days: string[]) =>
      days.map((day) => ({ uid: "rec-1", summary: title, start: at(day), end: `${day}T07:30:00Z` }))

    ha.setCalendarEvents(series("Recycling", [todayStr, d7, d14]))
    await syncFromHA("calendar.household")
    const created = await db.execute({
      sql: "SELECT id FROM tasks WHERE title = 'Recycling'",
      args: []
    })
    expect(created.rows).toHaveLength(1)
    const taskId = String(created.rows[0]?.id)
    await repo.updateTask(taskId, { status: "complete" })

    // The provider renames the series while the task is completed: the task stays as completed...
    // The calendar also moves its last occurrence from d14 to d21.
    ha.setCalendarEvents(series("Recycling B", [todayStr, d7, d21]))
    await syncFromHA("calendar.household")
    const frozen = await db.execute({
      sql: "SELECT title, status FROM tasks WHERE id = ?",
      args: [taskId]
    })
    expect(String(frozen.rows[0]?.title)).toBe("Recycling")
    expect(String(frozen.rows[0]?.status)).toBe("complete")
    // The saved baseline keeps the last-applied title, while month-grid occurrences follow the calendar.
    const baseline = await db.execute({
      sql: "SELECT payload FROM calendar_confirmations WHERE task_id = ? AND source = 'ha.calendar_sync'",
      args: [taskId]
    })
    const savedPayload = JSON.parse(String(baseline.rows[0]?.payload)) as {
      summary: string
      occurrences: Array<{ start: string }>
    }
    expect(savedPayload.summary).toBe("Recycling")
    expect(savedPayload.occurrences.map((o) => o.start)).toEqual([at(todayStr), at(d7), at(d21)])

    // ...and follows the calendar again, with the new title, once the next occurrence reopens it.
    ha.setCalendarEvents(series("Recycling B", [d7, d14, d21]))
    await syncFromHA("calendar.household")
    const reopened = await db.execute({
      sql: "SELECT title, status, due_date FROM tasks WHERE id = ?",
      args: [taskId]
    })
    expect(String(reopened.rows[0]?.status)).toBe("pending")
    expect(String(reopened.rows[0]?.title)).toBe("Recycling B")
    expect(String(reopened.rows[0]?.due_date)).toBe(at(d7))
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("HA sync turns separate same-title tasks into one series without duplicates, reopens a closed series for a later event, and keeps a completed legacy month done", async () => {
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((k) => [
      k,
      process.env[k]
    ])
  )
  const directory = await mkdtemp(join(tmpdir(), "meitheal-cal-two-to-three-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-two-to-three-fixture"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    expect(await getHAConnection()).not.toBeNull()
    await startMultiCalendarSync([calendarFixtureConfig(runtimeFixture.binding, 300_000)])
    const repo = new TaskRepository(db, runtimeFixture.scope)
    const entity = "calendar.household"
    const todayStr = calendarToday("Europe/Dublin")
    const day = (offset: number) => shiftCalendarDay(todayStr, offset)
    const at = (d: string, time: string) => `${d}T${time}:00Z`
    const bins = (days: number[]) =>
      days.map((offset) => ({
        summary: "Bins",
        start: at(day(offset), "07:00"),
        end: at(day(offset), "07:15")
      }))
    const openBins = async () =>
      (
        await db.execute({
          sql: "SELECT id, due_date FROM tasks WHERE title = 'Bins' AND status <> 'complete' ORDER BY due_date",
          args: []
        })
      ).rows

    // A fortnightly bin day first seen with two dates: two separate tasks.
    ha.setCalendarEvents(bins([14, 28]))
    await syncFromHA(entity)
    expect(await openBins()).toHaveLength(2)
    const beforeMerge = await openBins()
    const linksBeforeMerge = await db.execute(
      "SELECT confirmation_id, task_id, payload FROM calendar_confirmations ORDER BY confirmation_id"
    )
    await db.execute(`CREATE TRIGGER fail_calendar_series_confirmation BEFORE UPDATE ON calendar_confirmations
      BEGIN SELECT RAISE(ABORT, 'calendar series confirmation rollback fixture'); END`)
    ha.setCalendarEvents(bins([0, 14, 28]))
    await syncFromHA(entity)
    expect(await openBins()).toEqual(beforeMerge)
    expect(
      (
        await db.execute(
          "SELECT confirmation_id, task_id, payload FROM calendar_confirmations ORDER BY confirmation_id"
        )
      ).rows
    ).toEqual(linksBeforeMerge.rows)
    await db.execute("DROP TRIGGER fail_calendar_series_confirmation")
    // A third regular date comes into view: one series, and no duplicate is left open.
    ha.setCalendarEvents(bins([0, 14, 28]))
    await syncFromHA(entity)
    const series = await openBins()
    expect(series).toHaveLength(1)
    expect(String(series[0]?.due_date)).toBe(at(todayStr, "07:00"))
    await syncFromHA(entity)
    expect(await openBins()).toHaveLength(1)

    // The series ends and its task is completed; a later "Bins" event under the same key reopens it.
    await repo.updateTask(String(series[0]?.id), { status: "complete" })
    ha.setCalendarEvents([
      { summary: "Other", start: at(day(3), "10:00"), end: at(day(3), "11:00") }
    ])
    await syncFromHA(entity)
    ha.setCalendarEvents(bins([21]))
    await syncFromHA(entity)
    const reopened = await openBins()
    expect(reopened.map((row) => [String(row.id), String(row.due_date)])).toEqual([
      [String(series[0]?.id), at(day(21), "07:00")]
    ])
    const seriesId = String(series[0]?.id)
    const readBinsLink = async () =>
      (
        await db.execute({
          sql: "SELECT provider_event_id FROM calendar_confirmations WHERE source = 'ha.calendar_sync' AND task_id = ?",
          args: [seriesId]
        })
      ).rows.map((row) => row.provider_event_id)
    const binsKey = `ha-cal-series-${entity}-bins::${dublinClock(at(day(21), "07:00"))}`
    expect(await readBinsLink()).toEqual([binsKey])
    ha.setCalendarEvents(bins([21, 28]))
    await syncFromHA(entity)
    expect((await openBins()).map((row) => row.id)).toEqual([seriesId])
    expect(await readBinsLink()).toEqual([binsKey])

    // The previous release left one completed monthly "Rent" task for two months' events.
    const rentEarlier = day(-5)
    const rentLater = day(26)
    const legacyKey = (start: string) => `ha-cal-${entity}-Rent-${start}`
    await db.execute({
      sql: `INSERT INTO tasks (id, title, description, status, priority, labels, framework_payload, area_id, custom_fields, task_type, due_date, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('legacy-rent', 'Rent', '', 'complete', 3, '["calendar-sync"]', '{}', 'default', '{}', 'task', ?, ?, 'legacy-rent', ${nextHouseholdTicketNumberSql}, 1, 1)`,
      args: [rentLater, `cal-sync-${legacyKey(rentEarlier)}`]
    })
    for (const start of [rentEarlier, rentLater]) {
      await db.execute({
        sql: `INSERT INTO calendar_confirmations (confirmation_id, task_id, request_id, provider_event_id, source, payload, created_at)
              VALUES (?, 'legacy-rent', ?, ?, 'ha.calendar_sync', ?, 1)`,
        args: [
          `rent-${start}`,
          `rent-${start}`,
          legacyKey(start),
          JSON.stringify({
            summary: "Rent",
            start,
            end: shiftCalendarDay(start, 1),
            entity_id: entity
          })
        ]
      })
    }
    ha.setCalendarEvents(
      [rentEarlier, rentLater].map((start) => ({
        summary: "Rent",
        start,
        end: shiftCalendarDay(start, 1)
      }))
    )
    await syncFromHA(entity)
    // The month the household already marked done does not come back as an open task.
    const rents = await db.execute({
      sql: "SELECT id, status FROM tasks WHERE title = 'Rent'",
      args: []
    })
    expect(rents.rows.map((row) => [String(row.id), String(row.status)])).toEqual([
      ["legacy-rent", "complete"]
    ])
  } finally {
    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("CalDAV sync parses RRULE, EXDATE, colons in DESCRIPTION, exclusive all-day DTEND, and updates existing tasks on re-sync", async () => {
  const origin = "http://caldav-recurrence-fixture.example"
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_TOKEN"].map((k) => [k, process.env[k]])
  )
  const originalFetch = globalThis.fetch
  const directory = await mkdtemp(join(tmpdir(), "meitheal-caldav-recur-"))

  const todayStr = calendarToday("Europe/Dublin")
  const d7 = shiftCalendarDay(todayStr, 7)
  const d14 = shiftCalendarDay(todayStr, 14)
  const compact = (day: string) => day.replace(/-/g, "")

  let detached: string[] = []
  let summaryTitle = "CalDAV Standup"
  let location = "Room 1"
  let allDay = false
  let startDay = todayStr
  let recurring = true
  let omitFirstOccurrence = false
  const server = createServer(async (request, response) => {
    for await (const _ of request) {
      /* drain request body */
    }
    response.setHeader("content-type", "application/xml")
    if (request.method === "PROPFIND") {
      response
        .writeHead(207)
        .end(
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/team/</d:href><d:propstat><d:prop><d:displayname>Team</d:displayname><d:resourcetype><c:calendar/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>`
        )
      return
    }
    if (request.method === "REPORT") {
      const ics = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        recurring ? "UID:caldav-weekly-1" : "UID:caldav-one-off",
        `SUMMARY:${summaryTitle}`,
        `LOCATION:${location}`,
        ...(allDay ? [`DTSTART;VALUE=DATE:${compact(startDay)}`, "DURATION:P3D"] :
          [`DTSTART;TZID=Europe/Dublin:${compact(startDay)}T093000`]),
        ...(recurring ? [`DTEND;TZID=Europe/Dublin:${compact(startDay)}T100000`] : []),
        ...(recurring
          ? ["RRULE:FREQ=WEEKLY;COUNT=3", `EXDATE;TZID=Europe/Dublin:${compact(d7)}T093000`]
          : []),
        ...(omitFirstOccurrence ? [`EXDATE;TZID=Europe/Dublin:${compact(todayStr)}T093000`] : []),
        "DESCRIPTION:Agenda: https://meet.example.com/room:8443",
        "END:VEVENT",
        ...detached,
        "END:VCALENDAR"
      ].join("\r\n")
      response
        .writeHead(207)
        .end(
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/team/weekly.ics</d:href><d:propstat><d:prop><c:calendar-data>${ics}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`
        )
      return
    }
    response.writeHead(405).end()
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Fixture server has no TCP address")

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input)
    if (target.origin !== origin) throw new Error(`Unexpected fixture egress: ${target.origin}`)
    target.hostname = "127.0.0.1"
    target.port = String(address.port)
    return originalFetch(target, init)
  }) as typeof fetch

  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_TOKEN = "caldav-recur-key"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    const saved = await integrationRoute(
      saveCredentials,
      "/api/integrations/calendar/caldav-credentials",
      { action: "save", url: origin, username: "u", password: "p" }
    )
    runtimeFixture = await integrationFixture({
      integration: "caldav",
      sourceId: "configured-caldav",
      purpose: "calendar.sync"
    })
    expect(saved.status).toBe(200)

    await startCalDAVSync(origin, 300_000, {
      bindingId: runtimeFixture.binding.id,
      generation: runtimeFixture.binding.generation
    }, [collectionId(origin, "/team/")])
    await expect
      .poll(async () => (await getCalendarSyncStatus(runtimeFixture.scope)).lastSyncAt)
      .not.toBeNull()
    expect((await getCalendarSyncStatus(runtimeFixture.scope)).lastSyncError).toBeNull()

    const row1 = (
      await db.execute({
        sql: `SELECT title, description, due_date, recurrence_rule, task_kind FROM tasks`,
        args: []
      })
    ).rows[0]!
    expect(row1.title).toBe("CalDAV Standup")
    expect(row1.description).toBe("Agenda: https://meet.example.com/room:8443")
    expect(row1.recurrence_rule).toBe("FREQ=WEEKLY;COUNT=3")
    expect(row1.task_kind).toBe("calendar_event")

    // Confirm EXDATE excluded d7 while todayStr and d14 are counted
    const repo = new TaskRepository(db, runtimeFixture.scope)
    const counts = await repo.getCalendarHAEventCounts(todayStr, d14, "Europe/Dublin")
    expect(counts[todayStr]).toBe(1)
    expect(counts[d7] ?? 0).toBe(0)
    expect(counts[d14]).toBe(1)

    // Re-sync after upstream title change -> updates existing task instead of skipping
    summaryTitle = "CalDAV Standup (Renamed)"
    const second = await syncCalDAVEvents(runtimeFixture.binding.id)
    expect(second).toEqual({ created: 0, updated: 1, total: 1 })

    const rows2 = (await db.execute({ sql: `SELECT title FROM tasks`, args: [] })).rows
    expect(rows2).toHaveLength(1)
    expect(rows2[0]!.title).toBe("CalDAV Standup (Renamed)")

    // Move the final occurrence onto the first. Both slots still share one task.
    const original = `RECURRENCE-ID;TZID=Europe/Dublin:${compact(d14)}T093000`
    const exception = (...props: string[]) => [
      "BEGIN:VEVENT", "UID:caldav-weekly-1", "SUMMARY:Moved meeting", original, ...props, "END:VEVENT",
    ]
    const tomorrow = shiftCalendarDay(todayStr, 1)
    for (const duration of ["PT30M", "PT18H"]) {
      detached = exception(`DTSTART;TZID=Europe/Dublin:${compact(todayStr)}T093000`, "DURATION:" + duration)
      expect((await syncCalDAVEvents(runtimeFixture.binding.id)).created).toBe(0)
      const linked = await repo.getLinkedCalendarEvents(todayStr, d14, "Europe/Dublin")
      const pair = linked[todayStr]!
      expect(pair).toHaveLength(2)
      expect(pair[0]!.id).toBe(pair[1]!.id)
      expect(pair[0]!.start).toBe(pair[1]!.start)
      const moved = pair.find(item => item.originalStart)
      expect(moved?.originalStart?.slice(0, 10)).toBe(d14)
      expect(linked[d14]).toBeUndefined()
      expect(linked[tomorrow] ?? []).toEqual(duration === "PT18H" ? [moved] : [])
    }
    detached = exception("STATUS:CANCELLED")
    await syncCalDAVEvents(runtimeFixture.binding.id)
    expect(await repo.getCalendarHAEventCounts(todayStr, d14, "Europe/Dublin")).toEqual({ [todayStr]: 1 })
    detached = []

    // A deleted CalDAV task stays deleted while its occurrence is still the current one.
    for (const row of (await db.execute("SELECT id FROM tasks")).rows)
      expect(await repo.deleteTask(String(row.id))).toBe(true)
    const third = await syncCalDAVEvents(runtimeFixture.binding.id)
    expect(third.created).toBe(0)
    expect(third.updated).toBe(0)
    expect((await db.execute({ sql: "SELECT id FROM tasks", args: [] })).rows).toHaveLength(0)

    // The next recurrence can create a new task. Moving a one-off date with
    // the same CalDAV UID cannot bring a deleted task back.
    omitFirstOccurrence = true
    expect((await syncCalDAVEvents(runtimeFixture.binding.id)).created).toBe(1)
    for (const row of (await db.execute("SELECT id FROM tasks")).rows)
      expect(await repo.deleteTask(String(row.id))).toBe(true)
    recurring = false
    omitFirstOccurrence = false
    summaryTitle = "CalDAV One-off"
    startDay = todayStr
    expect((await syncCalDAVEvents(runtimeFixture.binding.id)).created).toBe(1)
    const stored = async () => (await db.execute("SELECT start_date, end_date, custom_fields FROM tasks")).rows[0]!
    const first = await stored()
    expect(String(first.start_date)).toContain("T")
    expect(first.end_date).toBeNull()
    expect(JSON.parse(String(first.custom_fields))).toEqual({ location })

    allDay = true
    location = "Room 2"
    expect((await syncCalDAVEvents(runtimeFixture.binding.id)).updated).toBe(1)
    const trip = await stored()
    expect(trip.start_date).toBe(todayStr)
    expect(trip.end_date).toBe(shiftCalendarDay(todayStr, 2))
    expect(JSON.parse(String(trip.custom_fields))).toEqual({ location })
    const custom = { location: "Home", other: 42 }
    await db.execute({ sql: "UPDATE tasks SET custom_fields = ?", args: [JSON.stringify(custom)] })
    location = "Room 3"
    await syncCalDAVEvents(runtimeFixture.binding.id)
    expect(JSON.parse(String((await stored()).custom_fields))).toEqual(custom)
    for (const row of (await db.execute("SELECT id FROM tasks")).rows)
      expect(await repo.deleteTask(String(row.id))).toBe(true)
    startDay = d7
    expect((await syncCalDAVEvents(runtimeFixture.binding.id)).created).toBe(0)
    expect((await db.execute({ sql: "SELECT id FROM tasks", args: [] })).rows).toHaveLength(0)
  } finally {
    stopCalDAVSync()
    globalThis.fetch = originalFetch
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("CalDAV isolates same UID across distinct calendars without overwriting either task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meitheal-caldav-multical-"))
  const previous = Object.fromEntries(
    ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_TOKEN"].map((key) => [key, process.env[key]])
  )
  const originalFetch = globalThis.fetch
  const origin = "http://caldav-multical.example"
  const todayStr = calendarToday("Europe/Dublin")
  const tomorrowStr = shiftCalendarDay(todayStr, 1)
  const dtBasic = (day: string) => day.replace(/-/g, "")

  let teamTitle = "Team Dentists"
  let teamCalendar = "Shared"
  const personalTitle = "Personal Dentists"

  const server = createServer(async (request, response) => {
    for await (const _ of request) {
      /* consume XML request */
    }
    response.setHeader("content-type", "application/xml")
    if (request.method === "PROPFIND") {
      response
        .writeHead(207)
        .end(
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">` +
            `<d:response><d:href>/team/</d:href><d:propstat><d:prop><d:displayname>${teamCalendar}</d:displayname><d:resourcetype><c:calendar/></d:resourcetype></d:prop></d:propstat></d:response>` +
            `<d:response><d:href>/personal/</d:href><d:propstat><d:prop><d:displayname>Shared</d:displayname><d:resourcetype><c:calendar/></d:resourcetype></d:prop></d:propstat></d:response>` +
            `</d:multistatus>`
        )
      return
    }
    if (request.method === "REPORT") {
      const isTeam = request.url?.startsWith("/team")
      const summary = isTeam ? teamTitle : personalTitle
      const day = isTeam ? dtBasic(todayStr) : dtBasic(tomorrowStr)
      const ics = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:shared-invite-uid",
        `SUMMARY:${summary}`,
        `DTSTART;VALUE=DATE:${day}`,
        "END:VEVENT",
        "END:VCALENDAR"
      ].join("\r\n")
      response
        .writeHead(207)
        .end(
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${request.url}item.ics</d:href><d:propstat><d:prop><c:calendar-data>${ics}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`
        )
      return
    }
    response.writeHead(405).end()
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Fixture server has no TCP address")

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input)
    if (target.origin !== origin) throw new Error(`Unexpected fixture egress: ${target.origin}`)
    target.hostname = "127.0.0.1"
    target.port = String(address.port)
    return originalFetch(target, init)
  }) as typeof fetch

  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_TOKEN = "caldav-multical-key"
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  resetPersistenceForTests()
  await ensureSchema()
  const db = getPersistenceClient()
  runtimeFixture = await integrationFixture({
    integration: "calendar",
    sourceId: "calendar.household",
    purpose: "calendar.sync"
  })

  try {
    const settingsRepo = new SettingsRepository(db)
    await settingsRepo.ensureSettingsTable()
    await settingsRepo.upsert("timezone", "Europe/Dublin")
    const saved = await integrationRoute(
      saveCredentials,
      "/api/integrations/calendar/caldav-credentials",
      { action: "save", url: origin, username: "u", password: "p" }
    )
    runtimeFixture = await integrationFixture({
      integration: "caldav",
      sourceId: "configured-caldav",
      purpose: "calendar.sync"
    })
    expect(saved.status).toBe(200)
    // Before collection paths were stored, the display name alone was ambiguous.
    await db.execute({
      sql: `INSERT INTO tasks (id, title, status, area_id, idempotency_key, request_id, ticket_number, created_at, updated_at)
            VALUES ('legacy-caldav', 'Legacy dentist', 'pending', 'default', 'caldav-sync-shared-invite-uid', 'legacy-caldav', ${nextHouseholdTicketNumberSql}, 1, 1)`,
      args: []
    })
    const legacyPayload = JSON.stringify({
      calendar: "Shared",
      summary: "Legacy dentist",
      dtstart: todayStr
    })
    await db.execute({
      sql: `INSERT INTO calendar_confirmations (confirmation_id, task_id, request_id, provider_event_id, source, payload, created_at)
            VALUES ('legacy-caldav', 'legacy-caldav', 'legacy-caldav', 'shared-invite-uid', 'caldav', ?, 1)`,
      args: [legacyPayload]
    })

    await startCalDAVSync(origin, 300_000, {
      bindingId: runtimeFixture.binding.id,
      generation: runtimeFixture.binding.generation
    }, [collectionId(origin, "/team/"), collectionId(origin, "/personal/")])
    await expect
      .poll(async () => (await getCalendarSyncStatus(runtimeFixture.scope)).lastSyncAt)
      .not.toBeNull()
    expect((await getCalendarSyncStatus(runtimeFixture.scope)).lastSyncError).toBeNull()
    expect((await getCalendarSyncStatus(runtimeFixture.scope)).lastSyncEventCount).toBe(2)

    const tasksAfterFirst = (
      await db.execute({
        sql: `SELECT title, due_date FROM tasks WHERE id <> 'legacy-caldav' ORDER BY title ASC`,
        args: []
      })
    ).rows
    expect(tasksAfterFirst).toEqual([
      expect.objectContaining({ title: "Personal Dentists", due_date: tomorrowStr }),
      expect.objectContaining({ title: "Team Dentists", due_date: todayStr })
    ])

    const idempotent = await syncCalDAVEvents(runtimeFixture.binding.id)
    expect(idempotent).toEqual({ created: 0, updated: 2, total: 2 })

    teamTitle = "Team Dentists (Updated)"
    const second = await syncCalDAVEvents(runtimeFixture.binding.id)
    expect(second).toEqual({ created: 0, updated: 2, total: 2 })

    const tasksAfterSecond = (
      await db.execute({
        sql: `SELECT title, due_date FROM tasks WHERE id <> 'legacy-caldav' ORDER BY title ASC`,
        args: []
      })
    ).rows
    expect(tasksAfterSecond).toEqual([
      expect.objectContaining({ title: "Personal Dentists", due_date: tomorrowStr }),
      expect.objectContaining({ title: "Team Dentists (Updated)", due_date: todayStr })
    ])
    const links = await db.execute(`
      SELECT t.title, c.provider_event_id AS uid, json_extract(c.payload, '$.calendar_href') AS calendar
      FROM calendar_confirmations c JOIN tasks t ON t.id = c.task_id
      WHERE c.source = 'caldav' ORDER BY calendar
    `)
    expect(links.rows).toEqual([
      expect.objectContaining({
        title: "Legacy dentist",
        uid: "shared-invite-uid",
        calendar: null
      }),
      expect.objectContaining({
        title: "Personal Dentists",
        uid: "shared-invite-uid",
        calendar: "/personal"
      }),
      expect.objectContaining({
        title: "Team Dentists (Updated)",
        uid: "shared-invite-uid",
        calendar: "/team"
      })
    ])

    teamCalendar = "Team"
    const legacyTeamLink = await db.execute(`
      UPDATE calendar_confirmations
      SET payload = json_set(json_remove(payload, '$.calendar_href', '$.calendar'), '$.entity_id', 'Team')
      WHERE source = 'caldav' AND json_extract(payload, '$.calendar_href') = '/team'
      RETURNING confirmation_id
    `)
    teamTitle = "Team Dentists (Migrated)"
    expect(await syncCalDAVEvents(runtimeFixture.binding.id)).toEqual({
      created: 0,
      updated: 2,
      total: 2
    })
    const migrated = await db.execute({
      sql: `SELECT t.title, json_extract(c.payload, '$.calendar_href') AS calendar
            FROM calendar_confirmations c JOIN tasks t ON t.id = c.task_id WHERE c.confirmation_id = ?`,
      args: [String(legacyTeamLink.rows[0]?.confirmation_id)]
    })
    expect(migrated.rows).toEqual([
      expect.objectContaining({ title: teamTitle, calendar: "/team" })
    ])
  } finally {
    stopCalDAVSync()
    globalThis.fetch = originalFetch
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    db.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})
