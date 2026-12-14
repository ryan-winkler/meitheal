import {
  integrationFixture,
  calendarFixtureConfig,
  integrationRoute
} from "../helpers/ordinary-integration-fixture"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test as base } from "@playwright/test"
import { startHAWebSocketFixture } from "../scripts/ha-websocket-fixture"
import {
  ensureSchema,
  getPersistenceClient,
  resetPersistenceForTests
} from "../helpers/persistence-fixture"
import { closeHAConnection, getHAConnection } from "../../apps/web/src/domains/ha/ha-connection"
import { stopEntitySubscription } from "../../apps/web/src/domains/ha/ha-entities"
import {
  getCalendarSyncConfigs,
  getCalendarSyncStatus,
  startCalendarSync,
  startMultiCalendarSync,
  stopCalendarSync,
  syncFromHA
} from "../../apps/web/src/domains/calendar/calendar-bridge"
import { POST as manualSync } from "../../apps/web/src/pages/api/integrations/calendar/sync"
import { POST as haManualSync } from "../../apps/web/src/pages/api/ha/calendars"

type Database = ReturnType<typeof getPersistenceClient>
type Fixture = Awaited<ReturnType<typeof startHAWebSocketFixture>>
let fixture: Awaited<ReturnType<typeof integrationFixture>>
const entity = "calendar.fixture"
const event = (uid: string) => ({
  uid,
  summary: uid,
  start: `${new Date().toISOString().slice(0, 10)}T10:00:00Z`,
  end: `${new Date().toISOString().slice(0, 10)}T11:00:00Z`
})
const heldCalls: { domain: string, service: string }[] = []
const test = base.extend<{ environment: { db: Database; ha: Fixture } }>({
  environment: async ({}, use) => {
    const previous = Object.fromEntries(
      ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"].map((key) => [
        key,
        process.env[key]
      ])
    )
    const directory = await mkdtemp(join(tmpdir(), "meitheal-calendar-failure-"))
    heldCalls.length = 0
    const ha = await startHAWebSocketFixture({ holdServices: heldCalls })
    delete process.env.SUPERVISOR_TOKEN
    process.env.HA_BASE_URL = ha.url
    process.env.HA_TOKEN = "calendar-fixture"
    process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
    resetPersistenceForTests()
    let db: Database | undefined
    try {
      await ensureSchema()
      db = getPersistenceClient()
      fixture = await integrationFixture({
        integration: "calendar",
        sourceId: entity,
        purpose: "calendar.sync"
      })
      expect(await getHAConnection()).not.toBeNull()
      await use({ db, ha })
    } finally {
      stopCalendarSync()
      stopEntitySubscription()
      closeHAConnection()
      await ha.close()
      db?.close()
      resetPersistenceForTests()
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(directory, { recursive: true, force: true })
    }
  }
})

async function start(interval = 300_000) {
  await startCalendarSync(calendarFixtureConfig(fixture.binding, interval))
}
async function requestSync(route = manualSync) {
  return integrationRoute(route, "/api/integrations/calendar/sync?board_id=household", {
    action: "sync",
    entity_id: entity,
    binding_id: fixture.binding.id,
    generation: fixture.binding.generation
  })
}

test("five actual failed background merges reach backoff once each, and manual retry recovers after repair", async ({
  environment: { db, ha }
}) => {
  ha.setCalendarEvents([event("blocked-import")])
  await db.execute("CREATE TABLE merge_attempts (id INTEGER)")
  // FAIL preserves the preceding trigger insert, so attempts are measured at the real SQL failure.
  await db.execute(`CREATE TRIGGER fail_import BEFORE INSERT ON tasks BEGIN
    INSERT INTO merge_attempts VALUES (1); SELECT RAISE(FAIL, 'fixture import blocked'); END`)
  await start(40)
  const attempts = async () =>
    ha.serviceCalls.filter((call) => call.domain === "calendar" && call.service === "get_events")
      .length
  await expect.poll(attempts).toBe(5)
  await expect
    .poll(async () => (await getCalendarSyncStatus(fixture.scope)).lastSyncError)
    .toMatch(/incomplete|failed/)
  // Observe several more background ticks. They must not perform a sixth merge.
  await new Promise((resolve) => setTimeout(resolve, 180))
  expect(await attempts()).toBe(5)
  expect((await db.execute("SELECT COUNT(*) AS count FROM tasks")).rows[0]?.count).toBe(0)
  await db.execute("DROP TRIGGER fail_import")
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect((await db.execute("SELECT COUNT(*) AS count FROM tasks")).rows[0]?.count).toBe(0)
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toMatch(/incomplete|failed/)
  expect(await attempts()).toBe(5)
  // A 40 ms fixture tick can still hold the binding lock while checking backoff.
  await expect.poll(async () => {
    const response = await requestSync()
    const result = await response.json()
    if (response.status === 502 && result.failures?.[0]?.error === "sync already running") {
      expect(result).toMatchObject({
        ok: false, partial: false, created: 0, updated: 0, total: 0,
        failures: [{ entity_id: fixture.binding.id, error: "sync already running" }]
      })
      return "busy"
    }
    expect(response.status, JSON.stringify(result)).toBe(200)
    expect(result).toMatchObject({ ok: true, created: 1, total: 1, failures: [] })
    return "recovered"
  }).toBe("recovered")
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toBeNull()
  expect((await db.execute("SELECT title, ticket_number FROM tasks")).rows).toEqual([
    { title: "blocked-import", ticket_number: 1 }
  ])
})

test("a partial event merge returns 502 with committed counts and retains the entity error", async ({
  environment: { db, ha }
}) => {
  ha.setCalendarEvents([])
  await start()
  await expect
    .poll(async () => (await getCalendarSyncStatus(fixture.scope)).lastSyncEventCount)
    .toBe(0)
  await expect.poll(async () => (await syncFromHA(fixture.binding.id)).skipped ?? null).toBeNull()
  await db.execute(`CREATE TRIGGER fail_one_import BEFORE INSERT ON tasks WHEN NEW.title = 'blocked'
    BEGIN SELECT RAISE(ABORT, 'fixture private error must not reach API'); END`)
  ha.setCalendarEvents([event("saved"), event("blocked")])
  const response = await requestSync()
  expect(response.status).toBe(502)
  const result = await response.json()
  expect(result).toMatchObject({ ok: false, partial: true, created: 1, updated: 0, total: 2 })
  expect(result.failures).toHaveLength(1)
  expect(JSON.stringify(result)).not.toContain("fixture private error")
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toMatch(/incomplete|failed/)
  expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([
    expect.objectContaining({ title: "saved" })
  ])
  expect(await syncFromHA()).toMatchObject({
    created: 0,
    updated: 1,
    total: 2,
    failed: "1 calendar(s) failed or skipped"
  })
  await db.execute("DROP TRIGGER fail_one_import")
  const repaired = await syncFromHA(fixture.binding.id)
  expect(repaired).toEqual({ created: 1, updated: 1, total: 2 })
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toBeNull()
})

test("queued HA imports skip a replacement in manual mode and keep an unchanged scheduled source", async ({
  environment: { ha }
}) => {
  const bindings = [fixture.binding]
  for (const sourceId of ["calendar.second", "calendar.later", "calendar.unchanged"]) {
    bindings.push((await integrationFixture({ integration: "calendar", sourceId, purpose: "calendar.sync" })).binding)
  }
  const plan = bindings.map(binding => calendarFixtureConfig(binding, 300_000))
  const calls = () => ha.serviceCalls.filter(call => call.service === "get_events")
  heldCalls.push({ domain: "calendar", service: "get_events" })
  const starting = startMultiCalendarSync(plan)
  await expect.poll(() => calls().length).toBe(2)
  await startMultiCalendarSync(plan.map((item, index) => index === 2 ? { ...item, syncIntervalMs: 0 } : { ...item }))
  heldCalls.length = 0
  ha.releaseService("calendar", "get_events")
  ha.releaseService("calendar", "get_events")
  await starting
  expect(calls().length).toBe(3)
  const { entities } = await getCalendarSyncStatus()
  expect(entities.find(item => item.entityId === "calendar.later")?.lastSyncAt).toBeNull()
  expect(entities.find(item => item.entityId === "calendar.unchanged")?.lastSuccessAt).toBeTruthy()
  expect((await syncFromHA(bindings[2]!.id)).skipped).toBeUndefined()
  expect(calls().length).toBe(4)
})

test("a new scheduled HA import waits for its predecessor and runs once", async ({ environment: { ha } }) => {
  const calls = () => ha.serviceCalls.filter(call => call.service === "get_events").length
  heldCalls.push({ domain: "calendar", service: "get_events" })
  await start(300_000)
  await expect.poll(calls).toBe(1)
  await start(60_000)
  heldCalls.length = 0
  ha.releaseService("calendar", "get_events")
  await expect.poll(async () => (await getCalendarSyncStatus(fixture.scope)).entities[0]?.lastSuccessAt).toBeTruthy()
  expect(calls()).toBe(2)
})

test("legacy positive HA intervals stay scheduled and zero stays manual", async ({ environment: { db, ha } }) => {
  const { refreshHACalendars } = await import("../../apps/web/src/domains/calendar")
  const { SettingsRepository } = await import("../../apps/web/src/domains/tasks")
  const settings = new SettingsRepository(db)
  await settings.upsert("calendar_entities", JSON.stringify([entity]))
  await settings.upsert("calendar_sync_interval_ms", JSON.stringify("30000"))
  await refreshHACalendars()
  expect(getCalendarSyncConfigs().map(item => item.syncIntervalMs)).toEqual([60_000])
  const calls = () => ha.serviceCalls.filter(call => call.service === "get_events").length
  await expect.poll(calls).toBe(1)
  await settings.upsert("calendar_sync_interval_ms", JSON.stringify("0"))
  await refreshHACalendars()
  expect(getCalendarSyncConfigs().map(item => item.syncIntervalMs)).toEqual([0])
  expect(calls()).toBe(1)
})

test("a reconnect during startup calendar selection starts exactly one HA import", async ({ environment: { db, ha } }) => {
  const { watchHACalendars } = await import("../../apps/web/src/domains/ha/ha-startup")
  const { refreshHACalendars } = await import("../../apps/web/src/domains/calendar")
  const { SettingsRepository } = await import("../../apps/web/src/domains/tasks")
  await new SettingsRepository(db).upsert("calendar_entities", JSON.stringify([entity]))
  const execute = db.execute.bind(db)
  let disconnected = false
  let reconnected = false
  db.execute = async statement => {
    const result = await execute(statement)
    const keys = typeof statement !== "string" && Array.isArray(statement.args) ? statement.args : []
    if (!disconnected && keys.includes("calendar_sync_interval_ms")) {
      disconnected = true
      closeHAConnection()
      // Invalidate the read cache so the next destination read is the reconnect point.
      await execute("UPDATE settings SET updated_at=updated_at+1 WHERE key='calendar_entities'")
    } else if (disconnected && !reconnected && keys.includes("work-destinations")) {
      reconnected = true
      await getHAConnection()
    }
    return result
  }
  let unsubscribe: (() => void) | undefined
  try {
    unsubscribe = await watchHACalendars()
    expect(reconnected).toBe(true)
    const calls = () => ha.serviceCalls.filter(call => call.service === "get_events").length
    await expect.poll(calls, { timeout: 1_500 }).toBe(1)
    await refreshHACalendars()
    expect(calls()).toBe(1)
  } finally {
    db.execute = execute
    unsubscribe?.()
  }
})

test("legacy link cleanup failure reports partial committed imports through both manual routes", async ({
  environment: { db, ha }
}) => {
  ha.setCalendarEvents([event("removed"), event("remaining")])
  await start()
  await expect
    .poll(async () => (await getCalendarSyncStatus(fixture.scope)).lastSyncEventCount)
    .toBe(2)
  await expect.poll(async () => (await syncFromHA(fixture.binding.id)).skipped ?? null).toBeNull()
  // Model an older release that linked household work by title.
  await db.execute("UPDATE tasks SET source = 'user', created_by = NULL, idempotency_key = 'manual' WHERE title = 'removed'")
  await db.execute(`CREATE TRIGGER fail_stale BEFORE DELETE ON calendar_confirmations WHEN OLD.provider_event_id = 'removed'
    BEGIN SELECT RAISE(ABORT, 'fixture unlink blocked'); END`)
  ha.setCalendarEvents([event("remaining"), event("new-import")])
  const response = await requestSync(haManualSync)
  expect(response.status).toBe(502)
  expect(await response.json()).toMatchObject({
    ok: false,
    partial: true,
    created: 1,
    updated: 1,
    total: 2
  })
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toMatch(
    /incomplete|reconciliation/
  )
  expect(
    (await db.execute("SELECT status FROM tasks WHERE title = 'removed'")).rows[0]?.status
  ).toBe("pending")
  expect(
    (await db.execute("SELECT COUNT(*) AS count FROM tasks WHERE title = 'new-import'")).rows[0]
      ?.count
  ).toBe(1)
  await db.execute("DROP TRIGGER fail_stale")
  const repaired = await requestSync()
  expect(repaired.status).toBe(200)
  expect(await repaired.json()).toMatchObject({ ok: true, created: 0, updated: 2, total: 2 })
  expect(
    (await db.execute("SELECT status FROM tasks WHERE title = 'removed'")).rows[0]?.status
  ).toBe("pending")
  expect((await db.execute("SELECT task_id FROM calendar_confirmations WHERE provider_event_id = 'removed'")).rows).toEqual([])
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toBeNull()
})

test("HA checks the destination limit before saving and reports older over-limit selections", async ({ environment: { db } }) => {
  const { currentBoardScope } = await import("../helpers/current-board-scope")
  const { refreshHACalendars } = await import("../../apps/web/src/domains/calendar")
  const entities = [entity]
  for (let i = 0; i < 10; i++) {
    const sourceId = "calendar.room_" + i
    await integrationFixture({ integration: "calendar", sourceId, purpose: "calendar.sync" })
    entities.push(sourceId)
  }
  const command = (body: object) => integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", body)
  const configure = (ids: string[], interval_ms = 0) => command({
    action: "configure", entities: ids, interval_ms, sync_modes: {}, sync_mode: "import",
    manual_push: false, write_back: false, write_ticket_details: false,
  })
  const approved = entities.slice(0, 10)
  expect((await configure(approved, 1000)).status).toBe(400)
  expect((await configure(approved)).status).toBe(200)
  const before = await db.execute("SELECT value FROM settings WHERE key IN ('calendar_entities','work-destinations') ORDER BY key")
  const overLimit = await configure(entities)
  expect(overLimit.status).toBe(400)
  expect(await overLimit.json()).toMatchObject({
    type: "https://meitheal.local/problems/calendar-limit", error: expect.stringContaining("10"),
  })
  expect((await db.execute("SELECT value FROM settings WHERE key IN ('calendar_entities','work-destinations') ORDER BY key")).rows).toEqual(before.rows)
  expect((await command({ action: "enable", entity_id: entities[10], interval_ms: 0 })).status).toBe(409)
  expect(getCalendarSyncConfigs().map(item => item.entityId)).toEqual(approved)
  // Older versions saved selections that exceeded the runtime limit.
  await db.execute({ sql: "UPDATE settings SET value=? WHERE key='calendar_entities'", args: [JSON.stringify(entities)] })
  await refreshHACalendars()
  expect(await getCalendarSyncStatus(await currentBoardScope(db, "household"))).toMatchObject({ capacityReached: true, entityCount: 10 })
  expect((await configure(entities.slice(1))).status).toBe(200)
  expect(await getCalendarSyncStatus(await currentBoardScope(db, "household"))).toMatchObject({ capacityReached: false, entityCount: 10 })
  expect(getCalendarSyncConfigs().map(item => item.entityId)).toContain("calendar.room_9")
})

test("HA disable intersects entity_id with entities and accepts a list alone", async ({ environment: {} }) => {
  const second = "calendar.kitchen"
  await integrationFixture({ integration: "calendar", sourceId: second, purpose: "calendar.sync" })
  const entities = [entity, second]
  const command = (body: object) => integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", body)
  expect((await command({ action: "configure", entities, interval_ms: 0, sync_modes: {}, sync_mode: "import",
    manual_push: false, write_back: false, write_ticket_details: false })).status).toBe(200)
  expect((await command({ action: "disable", entity_id: entity, entities: [second] })).status).toBe(404)
  expect(getCalendarSyncConfigs()).toHaveLength(2)
  expect((await command({ action: "disable", entity_id: entity, entities })).status).toBe(200)
  expect(getCalendarSyncConfigs().map(item => item.entityId)).toEqual([second])
  expect((await command({ action: "disable", entities: [second] })).status).toBe(200)
  expect(getCalendarSyncConfigs()).toHaveLength(0)
})

test("enable validates mode without coercion and preserves saved ticket privacy", async ({ environment: { db } }) => {
  const enable = (mode: unknown, extra = {}) => integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", {
    action: "enable", binding_id: fixture.binding.id, sync_mode: mode, interval_ms: 0, ...extra,
  })
  await db.execute({ sql: "INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)",
    args: ["calendar_write_ticket_details", JSON.stringify("false")] })
  expect((await enable(["import"])).status).toBe(400)
  expect((await enable("export")).status).toBe(200)
  expect(getCalendarSyncConfigs()[0]?.writeTicketDetails).toBe(false)
  expect((await enable("import", { write_ticket_details: true })).status).toBe(200)
  expect(getCalendarSyncConfigs()[0]).toMatchObject({ syncMode: "import", writeTicketDetails: false })
})

test("HA saves every selected source, preserves manual mode and removes stale timers", async ({ environment: { ha } }) => {
  const { refreshHACalendars } = await import("../../apps/web/src/domains/calendar")
  const second = "calendar.kitchen"
  await integrationFixture({ integration: "calendar", sourceId: second, purpose: "calendar.sync" })
  const configure = (entities: string[], interval_ms: number) => integrationRoute(manualSync,
    "/api/integrations/calendar/sync?board_id=household", {
      action: "configure", entities, interval_ms, sync_modes: {}, sync_mode: "import",
      manual_push: false, write_back: false, write_ticket_details: false,
    })
  const calls = () => ha.serviceCalls.filter(call => call.domain === "calendar" && call.service === "get_events").length
  expect((await configure([entity, second], 0)).status).toBe(200)
  expect(getCalendarSyncConfigs().map(item => item.entityId).sort()).toEqual([entity, second])
  expect(calls()).toBe(0)
  stopCalendarSync()
  await refreshHACalendars()
  expect(getCalendarSyncConfigs().map(item => item.syncIntervalMs)).toEqual([0, 0])
  expect(calls()).toBe(0)
  const result = await integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", { action: "sync" })
  expect(await result.json()).toMatchObject({ ok: true })
  expect(calls()).toBe(2)
  expect((await configure([second], 60_000)).status).toBe(200)
  expect(getCalendarSyncConfigs().map(item => item.entityId)).toEqual([second])
  await expect.poll(calls).toBe(3)
  await Promise.all([refreshHACalendars(), refreshHACalendars()])
  expect(calls()).toBe(3)
  expect((await configure([], 0)).status).toBe(200)
  expect(getCalendarSyncConfigs()).toHaveLength(0)
})

test("the legacy enable action respects a saved selection, direction and manual interval", async ({ environment: { ha } }) => {
  const command = (data: Record<string, unknown>) => integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", data)
  const configure = (entities: string[]) => command({ action: "configure", entities, interval_ms: 0,
    sync_modes: {}, sync_mode: "import", manual_push: false, write_back: false, write_ticket_details: false })
  expect((await configure([entity])).status).toBe(200)
  const enable = { action: "enable", entity_id: entity, interval_ms: 60_000, write_ticket_details: true }
  expect((await command({ ...enable, sync_mode: "export" })).status).toBe(409)
  expect((await command(enable)).status).toBe(200)
  expect(getCalendarSyncConfigs()[0]).toMatchObject({ syncMode: "import", syncIntervalMs: 0, writeTicketDetails: false })
  expect((await configure([])).status).toBe(200)
  expect((await command(enable)).status).toBe(409)
  expect(getCalendarSyncConfigs()).toHaveLength(0)
  expect(ha.serviceCalls.some(call => call.service === "get_events")).toBe(false)
})

test("HA omission, restart and a different UID with the same title preserve the original task", async ({
  environment: { db, ha }
}) => {
  const first = event("service")
  ha.setCalendarEvents([first])
  await start(0)
  expect((await requestSync()).status).toBe(200)
  const snapshot = async () => (await db.execute(`SELECT t.id, t.status, t.updated_at, t.due_date,
    c.provider_event_id, c.payload FROM tasks t JOIN calendar_confirmations c ON t.id = c.task_id
    WHERE c.provider_event_id = 'service'`)).rows
  const original = await snapshot()
  expect(original).toMatchObject([{ status: "pending" }])
  ha.setCalendarEvents([])
  expect((await requestSync()).status).toBe(200)
  expect(await snapshot()).toEqual(original)
  stopCalendarSync()
  await start(0)
  ha.setCalendarEvents([event("another")])
  expect((await requestSync(haManualSync)).status).toBe(200)
  expect(await snapshot()).toEqual(original)
  const other = { ...first, uid: "second-service" }
  ha.setCalendarEvents([other])
  expect((await requestSync()).status).toBe(200)
  expect(await snapshot()).toEqual(original)
  ha.setCalendarEvents([other, { ...first, start: first.start.replace("T10", "T09") }])
  expect((await requestSync()).status).toBe(200)
  expect(await snapshot()).toMatchObject([{ id: original[0]?.id, status: "pending", due_date: first.start.replace("T10", "T09") }])
  expect((await db.execute("SELECT id FROM tasks WHERE title = 'service'")).rows).toHaveLength(2)
})

test("a household rename cannot become the identity of a different appointment", async ({
  environment: { db, ha }
}) => {
  const { uid, ...first } = event("Vet")
  ha.setCalendarEvents([first])
  await start(0)
  expect((await requestSync()).status).toBe(200)
  await db.execute("UPDATE tasks SET title = 'Dentist' WHERE title = 'Vet'")
  const original = async () => (await db.execute(`SELECT t.id, t.title, t.due_date, c.provider_event_id
    FROM tasks t JOIN calendar_confirmations c ON t.id = c.task_id WHERE c.provider_event_id LIKE '%-Vet-%'`)).rows
  const saved = await original()
  expect(saved).toMatchObject([{ title: "Dentist" }])
  ha.setCalendarEvents([{ ...first, summary: "Dentist", start: first.start.replace("T10", "T09") }])
  expect((await requestSync()).status).toBe(200)
  expect(await original()).toEqual(saved)
  expect((await db.execute("SELECT id FROM tasks WHERE title = 'Dentist'")).rows).toHaveLength(2)
})

for (const deletion of ["recorded", "unproven"]) {
  test(`a ${deletion} deletion cannot take a same-title move or create a duplicate`, async ({
    environment: { db, ha }
  }) => {
    const { TaskRepository } = await import("../../apps/web/src/domains/tasks")
    const { uid, ...first } = event("Gym")
    const second = { ...first, start: first.start.replace("T10", "T12"), end: first.end.replace("T11", "T13") }
    ha.setCalendarEvents([first, second])
    await start(0)
    expect((await requestSync()).status).toBe(200)
    const rows = (await db.execute("SELECT id FROM tasks ORDER BY due_date")).rows
    expect(rows).toHaveLength(2)
    if (deletion === "recorded") {
      expect(await new TaskRepository(db, fixture.scope).deleteTask(String(rows[0]?.id))).toBe(true)
    } else {
      await db.execute({ sql: "DELETE FROM tasks WHERE id = ?", args: [String(rows[0]?.id)] })
    }
    const moved = { ...first, start: first.start.replace("T10", "T09") }
    ha.setCalendarEvents([first, moved])
    expect((await requestSync()).status).toBe(200)
    const gym = await new TaskRepository(db, fixture.scope).findAll({ limit: 10 })
    expect(gym.tasks).toMatchObject([{ id: rows[1]?.id, due_date: moved.start }])
  })
}

test("a weekly series does not obscure a single same-title move", async ({ environment: { db, ha } }) => {
  const { uid, ...first } = event("Swim")
  ha.setCalendarEvents([first])
  await start(0)
  expect((await requestSync()).status).toBe(200)
  const original = (await db.execute("SELECT id FROM tasks WHERE title = 'Swim'")).rows[0]!
  const moved = { ...first, start: first.start.replace("T10", "T09") }
  const weekly = [1, 8, 15].map(offset => {
    const day = new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
    return { summary: first.summary, start: day + "T15:00:00+00:00", end: day + "T16:00:00+00:00" }
  })
  ha.setCalendarEvents([...weekly, moved])
  expect((await requestSync()).status).toBe(200)
  const tasks = (await db.execute("SELECT id, due_date FROM tasks WHERE title = 'Swim'")).rows
  expect(tasks).toHaveLength(2)
  expect(tasks).toContainEqual({ id: original.id, due_date: moved.start })
})

test("a same-title appointment at another hour cannot take an absent HA series", async ({
  environment: { db, ha }
}) => {
  const swim = (offset: number, hour: number) => {
    const day = new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
    return { summary: "Swim", start: day + "T" + hour + ":00:00+00:00", end: day + "T" + (hour + 1) + ":00:00+00:00" }
  }
  ha.setCalendarEvents([swim(1, 15), swim(8, 15), swim(15, 15)])
  await start(0)
  expect((await requestSync()).status).toBe(200)
  const series = async () => (await db.execute("SELECT task_id, provider_event_id, payload FROM calendar_confirmations WHERE provider_event_id LIKE 'ha-cal-series-%'")).rows
  const original = await series()
  expect(original).toHaveLength(1)
  ha.setCalendarEvents([swim(1, 17)])
  expect((await requestSync()).status).toBe(200)
  expect(await series()).toEqual(original)
  ha.setCalendarEvents([swim(1, 17), swim(8, 17)])
  expect((await requestSync()).status).toBe(200)
  expect(await series()).toEqual(original)
  ha.setCalendarEvents([swim(1, 15), swim(8, 15), swim(1, 17), swim(8, 17)])
  expect((await requestSync()).status).toBe(200)
  expect(await series()).toMatchObject([{ task_id: original[0]?.task_id }])
  expect((await db.execute("SELECT id FROM tasks WHERE title = 'Swim'")).rows).toHaveLength(3)
})

for (const count of [1, 2]) {
  test(`an ambiguous move from ${count} to ${3 - count} appointments keeps the previous links`, async ({
    environment: { db, ha }
  }) => {
    const { uid, ...first } = event("Pool")
    const at = (hour: number) => ({
      ...first, start: first.start.replace("T10", "T" + hour), end: first.end.replace("T11", "T" + (hour + 1))
    })
    ha.setCalendarEvents([at(11), at(12)].slice(0, count))
    await start(0)
    expect((await requestSync()).status).toBe(200)
    const read = async () => (await db.execute("SELECT task_id, provider_event_id FROM calendar_confirmations")).rows
    const saved = await read()
    expect(saved).toHaveLength(count)
    ha.setCalendarEvents([at(13), at(14)].slice(0, 3 - count))
    expect((await requestSync()).status).toBe(200)
    const current = await read()
    expect(current).toHaveLength(3)
    expect(current).toEqual(expect.arrayContaining(saved))
  })
}
