import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { initEntitySubscription, stopEntitySubscription, waitForInitialEntityHydration } from "../../apps/web/src/domains/ha/ha-entities"
import { calendarPushPreview, deliverTaskToCalendar, pushTaskToCalendar, startCalendarSync, stopCalendarSync } from "../../apps/web/src/domains/calendar"
import { closeHAConnection } from "../../apps/web/src/domains/ha/ha-connection"
import { TaskRepository } from "../../apps/web/src/domains/tasks"
import { GET as getTask } from "../../apps/web/src/pages/api/tasks/[id]"
import { POST as pushCalendarRoute } from "../../apps/web/src/pages/api/integrations/calendar/push"
import { integrationFixture, integrationRoute } from "../helpers/ordinary-integration-fixture"
import {
  ensureSchema,
  getPersistenceClient,
  resetPersistenceForTests,
} from "../helpers/persistence-fixture"
import { fixtureCalendar, startHAWebSocketFixture } from "../scripts/ha-websocket-fixture"

async function withCalendarFixture(run: (ha: Awaited<ReturnType<typeof startHAWebSocketFixture>>) => Promise<void>) {
  const keys = ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"] as const
  const previous = keys.map(key => process.env[key])
  const directory = await mkdtemp(join(tmpdir(), "meitheal-calendar-bridge-delivery-"))
  const ha = await startHAWebSocketFixture({ states: [fixtureCalendar("calendar.family"), fixtureCalendar("calendar.readonly", 0)] })
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "calendar-delivery-fixture"
  resetPersistenceForTests()

  try {
    await ensureSchema()
    await run(ha)
  } finally {
    stopEntitySubscription()
    stopCalendarSync()
    closeHAConnection()
    await ha.close()
    resetPersistenceForTests()
    for (const [index, key] of keys.entries()) {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
}

test("manual delivery uses the saved event start and refuses imported, echoed, or unscheduled tasks", async () =>
  withCalendarFixture(async ha => {
    const db = getPersistenceClient()
    const { context, scope } = await integrationFixture({
      integration: "calendar",
      sourceId: "calendar.family",
      purpose: "calendar.sync",
    })
    await db.execute({
      sql: "INSERT OR REPLACE INTO settings (key, value) VALUES ('calendar_write_ticket_details', ?)",
      args: [JSON.stringify(false)],
    })

    const repo = new TaskRepository(db, scope)
    type TaskFields = Parameters<typeof repo.createTask>[0]
    const date = "2026-12-05"
    const createTask = async (title: string, fields: Partial<TaskFields> = {}) => {
      const id = randomUUID()
      await repo.createTask({
        id,
        title,
        description: "",
        status: "pending",
        priority: 2,
        due_date: date,
        labels: "[]",
        framework_payload: "{}",
        area_id: "default",
        custom_fields: "{}",
        task_type: "task",
        progress: 0,
        parent_id: null,
        start_date: null,
        end_date: null,
        color: null,
        assigned_to: null,
        ...fields,
      })
      return id
    }

    const event = await createTask("Family appointment", {
      task_kind: "calendar_event",
      start_date: "2026-12-04",
      description: "Private family notes",
      custom_fields: '{"location":"Private address"}',
      end_date: "2026-12-06",
    })
    const imported = await createTask("Previously imported appointment")
    await db.execute({
      sql: "UPDATE tasks SET idempotency_key = ? WHERE id = ?",
      args: ["caldav-sync-legacy-appointment", imported],
    })
    const echo = await createTask("Previously exported appointment", {
      description: "Added from Meitheal",
    })
    const unscheduled = await createTask("Draft appointment", { due_date: null })
    const optedOut = await createTask("Private appointment", { labels: '["no-sync"]' })
    const deliver = (id: string, manual: boolean) =>
      pushTaskToCalendar(context, id, "Stale title", "2026-12-01", undefined, undefined, manual)
    const calendarWrites = () => ha.serviceCalls.filter(call => call.domain === "calendar")

    expect(await deliver(event, false)).toBe(false)
    for (const id of [imported, echo, unscheduled, optedOut]) {
      expect(await deliver(id, true)).toBe(false)
    }
    expect(calendarWrites()).toHaveLength(0)

    const push = (task_id: string, extra: Record<string, unknown> = {}) =>
      integrationRoute(pushCalendarRoute, "/api/integrations/calendar/push", { task_id, ...extra })
    for (const [key, value] of [
      ["calendar_manual_push_enabled", false],
      ["calendar_sync_mode", "import"],
      ["calendar_sync_modes", { "calendar.family": "import" }],
      ["calendar_sync_modes", { "calendar.family": "invalid" }],
      ["calendar_entities", ["calendar.other"]],
      ["calendar_sync_enabled", false],
    ] as const) {
      await db.execute({ sql: "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", args: [key, JSON.stringify(value)] })
      expect((await push(event)).status).toBe(409)
      await db.execute({ sql: "DELETE FROM settings WHERE key=?", args: [key] })
    }
    await initEntitySubscription()
    await waitForInitialEntityHydration()
    expect(await calendarPushPreview(scope, event)).toBe("minimal")
    const version = Number((await repo.findById(event))!.task_version)
    expect((await push(event, { task_version: null })).status).toBe(400)
    expect((await push(event, { task_version: -1 })).status).toBe(400)
    expect((await push(event, { task_version: version + 1 })).status).toBe(409)
    expect((await push(event, { entity_id: "" })).status).toBe(400)
    expect((await push(event, { entity_id: "calendar.other" })).status).toBe(404)
    expect((await push(unscheduled)).status).toBe(400)
    expect((await push(optedOut)).status).toBe(409)
    expect((await push(imported)).status).toBe(409)
    expect(calendarWrites()).toHaveLength(0)
    const config = {
      entityId: "calendar.family", bindingId: context.binding.id, generation: context.binding.generation,
      syncMode: "export" as const, syncEnabled: true, writeBack: true, syncIntervalMs: 0,
    }
    await startCalendarSync(config)
    expect(await deliver(event, false)).toBe(false)
    const [first, second] = await Promise.all([push(event, { task_version: version }), push(event)])
    expect([first.status, second.status].sort()).toEqual([200, 409])
    const created = first.ok ? first : second
    expect(await created.json()).toMatchObject({ status: "created", linked: false, pushed: 1 })
    expect(await (first.ok ? second : first).json()).toMatchObject({ status: "existing", linked: false, pushed: 0 })
    expect(calendarWrites()).toEqual([expect.objectContaining({
      service: "create_event",
      service_data: expect.objectContaining({
        summary: "Family appointment",
        start_date: "2026-12-04",
        end_date: "2026-12-07",
        description: "Added from Meitheal",
      }),
    })])
    expect(calendarWrites()[0]?.service_data.location).toBeUndefined()
    expect((await repo.findDetailWithSubtasks(event))?.task.calendar_export).toBe("created")
    expect((await new TaskRepository(db, context.scope).findSyncConfirmation(event, context))?.confirmation).toBeNull()
    await startCalendarSync({ ...config, syncIntervalMs: 300000 })
    expect(await repo.updateTask(event, { title: "Revised appointment", start_date: "2026-12-03", due_date: "2026-12-03" })).toMatchObject({ ok: true })
    expect(await deliver(event, false)).toBe(false)
    expect(await repo.updateTask(event, { status: "complete" })).toMatchObject({ ok: true })
    expect(await deliver(event, false)).toBe(false)
    expect(calendarWrites()).toHaveLength(1)

    const gap = await createTask("Spring gap", { task_kind: "calendar_event", start_date: "2026-03-29T01:30" })
    expect(await (await push(gap)).json()).toMatchObject({ error: expect.stringContaining("clocks change") })
    expect(calendarWrites()).toHaveLength(1)
    const targeted = await createTask("Selected calendar only")
    const mixed = await createTask("Mixed calendars", { description: "Private details" })
    const pending = await createTask("Unconfirmed appointment")
    await db.execute("CREATE TRIGGER fail_export_ack BEFORE UPDATE ON calendar_confirmations WHEN NEW.source='ha.export_created' BEGIN SELECT RAISE(ABORT, 'fixture'); END")
    const failed = await push(pending)
    expect(failed.status).toBe(409)
    expect(await failed.json()).toMatchObject({ status: "uncertain", linked: false })
    await db.execute("DROP TRIGGER fail_export_ack")
    expect(calendarWrites()).toHaveLength(2)
    stopCalendarSync()
    closeHAConnection()
    resetPersistenceForTests()
    await ensureSchema()
    const fresh = await integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
    const freshRepo = new TaskRepository(getPersistenceClient(), fresh.scope)
    for (const [id, status] of [[event, "created"], [pending, "uncertain"]] as const) {
      expect((await freshRepo.findDetailWithSubtasks(id))?.task.calendar_export).toBe(status)
      const retry = await push(id)
      expect(retry.status).toBe(409)
      expect(await retry.json()).toMatchObject({ status: status === "created" ? "existing" : "uncertain" })
    }
    expect(calendarWrites()).toHaveLength(2)
    expect((await getPersistenceClient().execute("SELECT provider_event_id FROM calendar_confirmations")).rows)
      .toEqual([{ provider_event_id: null }, { provider_event_id: null }])
    const dbAfterRestart = getPersistenceClient()
    const other = await integrationFixture({ integration: "calendar", sourceId: "calendar.readonly", purpose: "calendar.sync" })
    await initEntitySubscription()
    await waitForInitialEntityHydration()
    await dbAfterRestart.execute("DELETE FROM settings WHERE key='calendar_write_ticket_details'")
    expect(await calendarPushPreview(other.scope, mixed)).toBe("details")
    const partial = await push(mixed, { include_details: false })
    expect(await partial.json()).toMatchObject({ status: "partial", pushed: 1, skipped: 1, linked: false })
    expect(calendarWrites()).toHaveLength(3)
    expect(calendarWrites()[2]?.service_data.description).toBe("Added from Meitheal")
    const mixedRepo = new TaskRepository(dbAfterRestart, other.scope)
    expect((await mixedRepo.findDetailWithSubtasks(mixed))?.task.calendar_export).toBe("partial")
    const single = await push(targeted, { entity_id: "calendar.family" })
    expect(await single.json()).toMatchObject({ status: "created", pushed: 1, skipped: 0 })
    expect((await mixedRepo.findDetailWithSubtasks(targeted))?.task.calendar_export).toBe("created")
    const retry = await push(mixed, { entity_id: "calendar.family" })
    expect(await retry.json()).toMatchObject({ status: "existing", pushed: 0 })
    expect(calendarWrites()).toHaveLength(4)
    await dbAfterRestart.execute(`INSERT INTO settings (key, value) VALUES ('calendar_sync_modes', '{"calendar.family":"import"}')`)
    expect(await calendarPushPreview(other.scope, mixed)).toBeNull()
    expect((await push(mixed)).status).toBe(502)
    expect(calendarWrites()).toHaveLength(4)
    await dbAfterRestart.execute("DELETE FROM settings WHERE key='calendar_sync_modes'")
    await dbAfterRestart.execute(`INSERT OR REPLACE INTO settings (key, value) VALUES ('calendar_write_ticket_details','true'),('timezone','"Asia/Kolkata"')`)
    const active = await integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
    await startCalendarSync({ ...config, bindingId: active.context.binding.id,
      generation: active.context.binding.generation, syncIntervalMs: 300000 })
    const timed = randomUUID()
    await new TaskRepository(dbAfterRestart, active.scope).createTask({
      id: timed, title: "Evening shift", status: "pending", task_kind: "calendar_event", priority: 2,
      description: "", due_date: null, start_date: "2026-12-04T23:45", end_date: "2026-12-05T00:15",
      custom_fields: '{"location":"Town Hall"}', task_type: "task", framework_payload: "{}", labels: "[]",
      area_id: "default", progress: 0, parent_id: null, color: null, assigned_to: null,
    })
    expect(await pushTaskToCalendar(active.context, timed, "Ignored", "2026-12-01")).toBe(true)
    expect(calendarWrites().at(-1)?.service_data).toMatchObject({
      start_date_time: "2026-12-04T18:15:00.000Z", end_date_time: "2026-12-04T18:45:00.000Z",
      location: "Town Hall",
    })
    expect(calendarWrites()).toHaveLength(5)

    stopCalendarSync()
    stopEntitySubscription()
    closeHAConnection()
    resetPersistenceForTests()
    await ensureSchema()
    const reopened = await integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
    const reopenedRepo = new TaskRepository(getPersistenceClient(), reopened.scope)
    const detail = await integrationRoute(ctx => getTask({ ...ctx, params: { id: mixed } }), `/api/tasks/${mixed}`, undefined, "GET")
    expect(detail.status).toBe(200)
    const projection = await detail.json()
    expect(projection.calendar_export).toBe("partial")
    expect(projection).not.toHaveProperty("calendar_push")
    expect(JSON.stringify(projection)).not.toMatch(/calendar\.(family|readonly)/)
    expect((await reopenedRepo.findDetailWithSubtasks(targeted))?.task.calendar_export).toBe("created")
    expect(calendarWrites()).toHaveLength(5)
  }))

test("a restart between calendars and a failed final update both preserve partial delivery", async () =>
  withCalendarFixture(async ha => {
    ha.setStates([fixtureCalendar("calendar.family"), fixtureCalendar("calendar.work")])
    await integrationFixture({ integration: "calendar", sourceId: "calendar.work", purpose: "calendar.sync" })
    const family = () => integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
    const { context, scope } = await family()
    const task = randomUUID()
    await new TaskRepository(getPersistenceClient(), scope).createTask({
      id: task, title: "Check two calendars", status: "pending", priority: 2, description: "", due_date: "2026-12-05",
      start_date: null, end_date: null, custom_fields: "{}", task_type: "task", framework_payload: "{}", labels: "[]",
      area_id: "default", progress: 0, parent_id: null, color: null, assigned_to: null,
    })
    const check = async (result: "partial" | "created", writes: number) => {
      const current = await family()
      const repo = new TaskRepository(getPersistenceClient(), current.scope)
      expect((await repo.findDetailWithSubtasks(task))?.task.calendar_export).toBe(result)
      expect(ha.serviceCalls.filter(call => call.service === "create_event")).toHaveLength(writes)
    }
    const connect = async () => {
      await initEntitySubscription()
      await waitForInitialEntityHydration()
    }
    const restart = async () => {
      stopEntitySubscription()
      closeHAConnection()
      resetPersistenceForTests()
      await ensureSchema()
      await connect()
    }
    const push = async () => (await integrationRoute(pushCalendarRoute,
      "/api/integrations/calendar/push", { task_id: task })).json()

    // Stop at the same boundary as an interrupted route, before it dispatches the second calendar.
    await connect()
    expect(await deliverTaskToCalendar(context, task, true, false, "multiple")).toBe("created")
    await restart()
    await check("partial", 1)

    // Complete the missing destination but interrupt the atomic coverage update.
    await getPersistenceClient().execute(`CREATE TRIGGER fail_coverage BEFORE UPDATE OF payload ON calendar_confirmations
      WHEN NEW.source = 'ha.export_created' AND json_extract(NEW.payload, '$.partial') IS NULL
      BEGIN SELECT RAISE(ABORT, 'fixture'); END`)
    expect(await push()).toMatchObject({ status: "uncertain", pushed: 1, existing: 1 })
    await restart()
    await check("partial", 2)
    await getPersistenceClient().execute("DROP TRIGGER fail_coverage")
    expect(await push()).toMatchObject({ status: "existing", pushed: 0, existing: 2 })
    await restart()
    await check("created", 2)
  }))

test("an import-only or deselected calendar does not make the outbound receipt partial", async () =>
  withCalendarFixture(async ha => {
    ha.setStates([fixtureCalendar("calendar.family"), fixtureCalendar("calendar.private")])
    await integrationFixture({ integration: "calendar", sourceId: "calendar.private", purpose: "calendar.sync" })
    const { scope } = await integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
    const db = getPersistenceClient()
    const repo = new TaskRepository(db, scope)
    await initEntitySubscription()
    await waitForInitialEntityHydration()
    for (const [key, value] of [
      ["calendar_sync_modes", { "calendar.private": "import" }],
      ["calendar_entities", ["calendar.family"]],
    ] as const) {
      await db.execute({ sql: "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", args: [key, JSON.stringify(value)] })
      const id = randomUUID()
      await repo.createTask({
        id, title: "Check selected calendars", status: "pending", priority: 2, description: "", due_date: "2026-12-05",
        start_date: null, end_date: null, custom_fields: "{}", task_type: "task", framework_payload: "{}", labels: "[]",
        area_id: "default", progress: 0, parent_id: null, color: null, assigned_to: null,
      })
      const send = (extra = {}) => integrationRoute(pushCalendarRoute, "/api/integrations/calendar/push", { task_id: id, ...extra })
      expect((await send({ entity_id: "calendar.private" })).status).toBe(409)
      expect(await (await send()).json()).toMatchObject({ status: "created", pushed: 1, skipped: 0 })
      const detail = await integrationRoute(ctx => getTask({ ...ctx, params: { id } }), `/api/tasks/${id}`, undefined, "GET")
      expect(await detail.json()).toMatchObject({ calendar_export: "created" })
      await db.execute({ sql: "DELETE FROM settings WHERE key=?", args: [key] })
    }
    expect(ha.serviceCalls.filter(call => call.service === "create_event")).toHaveLength(2)
  }))

for (const legacy of [false, true]) {
  test(`the ${legacy ? "legacy" : "current"} reminder receipt survives restart without another calendar write`, async () =>
    withCalendarFixture(async ha => {
      const { scope } = await integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
      const db = getPersistenceClient()
      const id = randomUUID()
      const due = "2032-07-12T09:00:00"
      await new TaskRepository(db, scope).createTask({
        id, title: "Check reminder coverage", status: "pending", priority: 2, description: "", due_date: due,
        start_date: null, end_date: null, custom_fields: "{}", task_type: "task", framework_payload: "{}", labels: "[]",
        area_id: "default", progress: 0, parent_id: null, color: null, assigned_to: null,
      })
      await db.execute({
        sql: "INSERT INTO calendar_reminder_deliveries(request_id, task_id, entity_id, due_ms, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        // Dublin is an hour ahead of UTC in July. Older releases stored the clock value as UTC.
        args: [randomUUID(), id, "calendar.family", Date.parse(legacy ? due + "Z" : "2032-07-12T08:00:00Z"),
          JSON.stringify(legacy ? {} : { resolved: true }), Date.now()],
      })
      const detail = async () => (await integrationRoute(ctx => getTask({ ...ctx, params: { id } }), `/api/tasks/${id}`, undefined, "GET")).json()
      const push = () => integrationRoute(pushCalendarRoute, "/api/integrations/calendar/push", { task_id: id })
      for (const status of ["uncertain", "reminder"]) {
        await initEntitySubscription()
        await waitForInitialEntityHydration()
        if (status === "reminder") await getPersistenceClient().execute("UPDATE calendar_reminder_deliveries SET acknowledged=1")
        const response = await push()
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ status, pushed: 0 })
        stopEntitySubscription()
        closeHAConnection()
        resetPersistenceForTests()
        await ensureSchema()
        const projected = await detail()
        expect(projected.calendar_export).toBe(status)
        expect(projected).not.toHaveProperty("calendar_push")
        expect(JSON.stringify(projected)).not.toContain("calendar.family")
      }
      await initEntitySubscription()
      await waitForInitialEntityHydration()
      const current = await integrationFixture({ integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync" })
      expect(await new TaskRepository(getPersistenceClient(), current.scope).updateTask(id, { due_date: "2032-07-14" })).toMatchObject({ ok: true })
      expect(await detail()).toHaveProperty("calendar_push")
      expect(ha.serviceCalls.filter(call => call.service === "create_event")).toHaveLength(0)
    }))
}

test("linked HA writes require a unique receipt and the same UID after restart", async () =>
  withCalendarFixture(async ha => {
    ha.setStates([fixtureCalendar("calendar.family", 7)])
    await initEntitySubscription()
    await waitForInitialEntityHydration()
    const { scope, binding } = await integrationFixture({
      integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync",
    })
    const db = getPersistenceClient()
    const repo = new TaskRepository(db, scope)
    const id = randomUUID()
    await repo.createTask({
      id, title: "Visit", description: "Never shared", status: "pending", priority: 2, task_type: "task",
      task_kind: "calendar_event", labels: "[]", area_id: "default", framework_payload: "{}", custom_fields: "{}",
      progress: 0, parent_id: null, due_date: null, start_date: "2027-01-03", end_date: "2027-01-03",
      color: null, assigned_to: null,
    })
    const { POST } = await import("../../apps/web/src/pages/api/calendar/review")
    const call = (action?: string, version?: string) => integrationRoute(POST, "/api/calendar/review",
      { task: id, target: binding.id, action, version })
    const review = async () => {
      const result = await call()
      expect(result.status).toBe(200)
      return result.json()
    }
    const before = await review()
    expect(before.actions).toEqual(["create"])
    const results = await Promise.all([call("create", before.version), call("create", before.version)])
    expect(results.map(r => r.status).sort()).toEqual([200, 409])
    expect(ha.calendarWrites).toHaveLength(1)
    const created = ha.calendarWrites[0]!.event!
    expect(created.description).not.toContain("Never shared")
    expect(created.dtend).toBe("2027-01-04")
    const provider = { uid: "visit", summary: "Visit", description: created.description, start: created.dtstart, end: created.dtend }
    ha.setCalendarEvents([{ ...provider, description: undefined }])
    expect((await review()).actions).toEqual(["unlink"])
    ha.setCalendarEvents([provider, { ...provider, uid: "copy" }])
    expect((await review()).actions).toEqual(["unlink"])
    for (const second of [provider, { ...provider, uid: undefined }, { ...provider, description: undefined }]) {
      ha.setCalendarEvents([provider, second])
      expect((await review()).actions).toEqual(["unlink"])
    }
    resetPersistenceForTests()
    await ensureSchema()
    ha.setCalendarEvents([provider])
    const linked = await review()
    expect(linked.actions).toContain("delete")
    ha.setCalendarEvents([{ ...provider, uid: "copy" }])
    expect((await call("delete", linked.version)).status).toBe(409)
    ha.setCalendarEvents([{ ...provider, summary: "Remote title" }])
    const local = new TaskRepository(getPersistenceClient(), (await integrationFixture({
      integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync",
    })).scope)
    expect((await local.updateTask(id, { title: "Local title" })).ok).toBeTruthy()
    const competing = await review()
    expect(competing.conflicts).toEqual(["title"])
    expect(competing.actions).not.toContain("merge")
    expect((await call("pull", competing.version)).status).toBe(200)
    expect((await local.findById(id))?.title).toBe("Remote title")
    const check = await review()
    expect((await call("delete", check.version)).status).toBe(200)
    expect(ha.calendarWrites.at(-1)).toMatchObject({ type: "calendar/event/delete", uid: "visit" })
    expect((await call("delete", check.version)).status).toBe(200)
    expect(ha.calendarWrites).toHaveLength(2)
    expect(await local.findById(id)).toBeTruthy()
  }))

test("an editor can retire, restore and separate missing-ID dates without reassigning the second task", async () =>
  withCalendarFixture(async ha => {
    const { binding, scope } = await integrationFixture({
      integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync",
    })
    const { calendarFixtureConfig } = await import("../helpers/ordinary-integration-fixture")
    const { syncFromHA } = await import("../../apps/web/src/domains/calendar")
    const { POST } = await import("../../apps/web/src/pages/api/calendar/review")
    const repo = new TaskRepository(getPersistenceClient(), scope)
    await startCalendarSync(calendarFixtureConfig(binding))
    const events = ["01", "08", "15", "22"].map(day => ({
      summary: "Meet", start: "2027-01-" + day, end: "2027-01-" + String(Number(day) + 1).padStart(2, "0"),
    }))
    ha.setCalendarEvents(events.slice(0, 3))
    await syncFromHA(binding.id)
    const tasks = async () => (await repo.findAll({ limit: 10 })).tasks
    const task = (await tasks())[0]!.id
    const run = async (action: string, date?: string) => {
      const body = { task, target: binding.id }
      const result = await integrationRoute(POST, "/api/calendar/review", body)
      expect(result.status).toBe(200)
      const { version } = await result.json()
      const answer = await integrationRoute(POST, "/api/calendar/review", { ...body, action, version, date })
      expect(answer.status).toBe(200)
    }
    const dates = async () => Object.keys(await repo.getLinkedCalendarEvents("2027-01-01", "2027-01-31", "UTC"))
    await run("omit", events[1]!.start)
    await syncFromHA(binding.id)
    expect(await dates()).toEqual(["2027-01-01", "2027-01-15"])
    await run("restore")
    expect(await dates()).toHaveLength(3)
    await run("future", events[1]!.start)
    expect(await dates()).toEqual(["2027-01-01"])
    await run("retire")
    expect(await dates()).toHaveLength(0)
    await run("restore")
    await run("omit", events[0]!.start)
    expect((await repo.updateTask(task, { description: "My notes" })).ok).toBeTruthy()
    ha.setCalendarEvents([{ ...events[0], description: "Changed provider notes" }])
    await syncFromHA(binding.id)
    await run("restore")
    expect(await dates()).toEqual([events[0]!.start])
    ha.setCalendarEvents(events.slice(0, 3).map(event => ({ ...event, description: "New provider notes" })))
    await syncFromHA(binding.id)
    expect((await repo.findById(task))?.description).toBe("My notes")
    await run("separate")
    ha.setCalendarEvents([])
    await syncFromHA(binding.id)
    expect(await dates()).toHaveLength(3)
    ha.setCalendarEvents(events.slice(1, 3))
    await syncFromHA(binding.id)
    expect(await dates()).toEqual(expect.arrayContaining(["2027-01-01", "2027-01-08", "2027-01-15"]))
    expect(await tasks()).toHaveLength(3)
    ha.setCalendarEvents([events[0], events[2], events[3]])
    await syncFromHA(binding.id)
    await syncFromHA(binding.id)
    expect(await tasks()).toHaveLength(4)
    expect((await tasks()).some(row => row.start_date === "2027-01-08")).toBe(true)
  }))

test("a retired one-off remains independent when a third date appears", async () =>
  withCalendarFixture(async ha => {
    const { binding, scope } = await integrationFixture({
      integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync",
    })
    const { calendarFixtureConfig } = await import("../helpers/ordinary-integration-fixture")
    const { syncFromHA } = await import("../../apps/web/src/domains/calendar")
    const { POST } = await import("../../apps/web/src/pages/api/calendar/review")
    const repo = new TaskRepository(getPersistenceClient(), scope)
    await startCalendarSync(calendarFixtureConfig(binding))
    const events = ["01", "08", "15"].map(day => ({
      summary: "Meet", start: "2027-01-" + day, end: "2027-01-" + String(Number(day) + 1).padStart(2, "0"),
    }))
    ha.setCalendarEvents(events.slice(0, 2))
    await syncFromHA(binding.id)
    const task = (await repo.findAll({ limit: 10 })).tasks.find(t => t.start_date === events[0]!.start)!.id
    const route = (extra: object) => integrationRoute(POST, "/api/calendar/review", { task, target: binding.id, ...extra })
    const { version } = await (await route({})).json()
    expect((await route({ action: "retire", version })).status).toBe(200)
    for (const dates of [events, events.slice(0, 1), events]) {
      ha.setCalendarEvents(dates)
      await syncFromHA(binding.id)
      expect(Object.keys(await repo.getLinkedCalendarEvents("2027-01-01", "2027-01-31", "UTC")).sort())
        .toEqual(["2027-01-08", "2027-01-15"])
    }
  }))

test("equivalent HA timestamps retain split tickets and excluded dates in both projections", async () =>
  withCalendarFixture(async ha => {
    const { binding, scope } = await integrationFixture({
      integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync",
    })
    const { calendarFixtureConfig } = await import("../helpers/ordinary-integration-fixture")
    const { syncFromHA, visibleCalendarDates } = await import("../../apps/web/src/domains/calendar")
    const { POST } = await import("../../apps/web/src/pages/api/calendar/review")
    const repo = new TaskRepository(getPersistenceClient(), scope)
    await startCalendarSync(calendarFixtureConfig(binding))
    const events = ["01", "08", "15"].map(day => ({
      summary: "Meet", start: "2027-01-" + day + "T09:00:00+01:00", end: "2027-01-" + day + "T10:00:00+01:00",
    }))
    const utc = events.map(e => ({ ...e, start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString() }))
    ha.setCalendarEvents(events)
    await syncFromHA(binding.id)
    const tasks = async () => (await repo.findAll({ limit: 10 })).tasks.map(t => t.id).sort()
    const task = (await tasks())[0]!
    const route = (extra: object) => integrationRoute(POST, "/api/calendar/review", { task, target: binding.id, ...extra })
    const act = async (action: string) => {
      const { version } = await (await route({})).json()
      expect((await route({ action, version })).status).toBe(200)
    }
    await act("retire")
    expect(await visibleCalendarDates(binding, utc, "Europe/Dublin", "2027-01-01", "2027-02-01", async () => true)).toEqual([])
    await act("restore")
    await act("separate")
    await syncFromHA(binding.id)
    const split = await tasks()
    expect(split).toHaveLength(3)
    ha.setCalendarEvents(utc)
    await syncFromHA(binding.id)
    await syncFromHA(binding.id)
    expect(await tasks()).toEqual(split)
  }))

test("a moved HA occurrence keeps its original exclusion through sync and live display", async () =>
  withCalendarFixture(async ha => {
    const { binding, scope } = await integrationFixture({
      integration: "calendar", sourceId: "calendar.family", purpose: "calendar.sync",
    })
    const { calendarFixtureConfig } = await import("../helpers/ordinary-integration-fixture")
    const { syncFromHA, visibleCalendarDates } = await import("../../apps/web/src/domains/calendar")
    const { POST } = await import("../../apps/web/src/pages/api/calendar/review")
    const repo = new TaskRepository(getPersistenceClient(), scope)
    await startCalendarSync(calendarFixtureConfig(binding))
    const events = ["01", "08", "15"].map(day => ({
      uid: "family-walk", summary: "Walk", start: "2027-01-" + day, end: "2027-01-" + String(Number(day) + 1).padStart(2, "0"),
    }))
    ha.setCalendarEvents(events)
    await syncFromHA(binding.id)
    const task = (await repo.findAll({ limit: 10 })).tasks[0]!.id
    const route = (extra: object) => integrationRoute(POST, "/api/calendar/review", { task, target: binding.id, ...extra })
    const { version } = await (await route({})).json()
    expect((await route({ action: "omit", version, date: events[1]!.start })).status).toBe(200)
    const moved = [events[0]!, { ...events[1]!, recurrence_id: events[1]!.start, start: "2027-01-09", end: "2027-01-10" }, events[2]!]
    ha.setCalendarEvents(moved)
    await syncFromHA(binding.id)
    expect(await visibleCalendarDates(binding, moved, "UTC", "2027-01-01", "2027-02-01", async () => true)).toEqual([events[0], events[2]])
    expect(Object.keys(await repo.getLinkedCalendarEvents("2027-01-01", "2027-01-31", "UTC")).sort())
      .toEqual(["2027-01-01", "2027-01-15"])
  }))
