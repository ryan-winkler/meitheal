import { POST as checkTime } from "../../apps/web/src/pages/api/tasks/[id]/work-block-conflicts"
import { PUT as updateTask } from "../../apps/web/src/pages/api/tasks/[id]"
import { prepareTaskCreation } from "../../apps/web/src/domains/tasks/task-creation-service"
import { workBlockContext, workBlockReport } from "../../apps/web/src/lib/work-block-planning"
import { currentBoardScope } from "../helpers/current-board-scope"
import { runWithIngressTransport } from "../../apps/web/scripts/ingress-transport.mjs"
import { verifiedBoardRequestPrincipal } from "../../apps/web/src/lib/board-request-context"
import { BoardRepository, TaskRepository, readCalDAVApproval, readWorkDestinations, saveCalDAVApproval, saveWorkBinding } from "../../apps/web/src/domains/tasks"
import { refreshCalDAV } from "../../apps/web/src/domains/calendar"
import { collectionId, readCalDAVProfile } from "../../apps/web/src/domains/calendar/caldav-collections"
import { integrationFixture, integrationRoute } from "../helpers/ordinary-integration-fixture"
import { saveWorkIntegrationSettings } from "../../apps/web/src/domains/tasks/work-binding-manager"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test as base } from "@playwright/test"
import {
  ensureSchema,
  getPersistenceClient,
  resetPersistenceForTests
} from "../helpers/persistence-fixture"
import {
  getCalendarSyncStatus,
  startCalDAVSync,
  stopCalDAVSync,
  syncCalDAVEvents
} from "../../apps/web/src/domains/calendar/calendar-bridge"
import { validateCalDAVUrl } from "../../apps/web/src/domains/calendar/caldav-client"
import { POST as saveCredentials } from "../../apps/web/src/pages/api/integrations/calendar/caldav-credentials"
import { POST as manualSync } from "../../apps/web/src/pages/api/integrations/calendar/sync"
import { GET as exportSettings } from "../../apps/web/src/pages/api/export/settings.json"
import { POST as importSettings } from "../../apps/web/src/pages/api/import/settings"

let fixture: Awaited<ReturnType<typeof integrationFixture>>
const origin = "http://caldav-fixture.example"
const xml = (body: string) =>
  `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`
const calendar = (name: string) =>
  `<d:response><d:href>/${name}/</d:href><d:propstat><d:prop><d:displayname>${name}</d:displayname><d:resourcetype><c:calendar/></d:resourcetype></d:prop></d:propstat></d:response>`
const event = (uid: string, day: string) =>
  `<d:response><d:href>/${uid}.ics</d:href><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${uid}\r\nDTSTART:${day}T100000Z\r\nDTEND:${day}T110000Z\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response>`
type Database = ReturnType<typeof getPersistenceClient>
type WebDAV = {
  calendars: string[]
  events: Record<string, string[]>
  series?: string
  failures: Set<string>
  propfindStatus: number
  propfinds: number
  reports: number
  onReport?: () => Promise<void>
}
const test = base.extend<{ environment: { db: Database; dav: WebDAV } }>({
  environment: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "meitheal-caldav-failure-"))
    const previous = Object.fromEntries(
      ["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_TOKEN"].map((key) => [key, process.env[key]])
    )
    const originalFetch = globalThis.fetch
    // Keep these events inside the production sync window on every test run.
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "")
    const dav: WebDAV = {
      calendars: ["good", "bad"],
      events: {},
      failures: new Set(),
      propfindStatus: 207,
      propfinds: 0,
      reports: 0
    }
    const server = createServer(async (request, response) => {
      for await (const _ of request) {
        /* consume the real XML request */
      }
      if (
        request.headers.authorization !==
        "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64")
      ) {
        response.writeHead(401).end()
        return
      }
      response.setHeader("content-type", "application/xml")
      if (request.method === "PROPFIND") {
        dav.propfinds++
        response.writeHead(dav.propfindStatus).end(xml(dav.calendars.map(calendar).join("")))
      } else if (request.method === "REPORT") {
        dav.reports++
        await dav.onReport?.()
        const name = request.url!.split("/")[1]!
        response
          .writeHead(dav.failures.has(name) ? 503 : 207)
          .end(xml((dav.events[name] ?? []).map((uid) => event(uid, day)).join("") + (name === "good" ? dav.series ?? "" : "")))
      } else response.writeHead(405).end()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (!address || typeof address === "string")
      throw new Error("Fixture server has no TCP address")
    // Transport-only adapter: run the real client/parser against loopback HTTP without relaxing its SSRF policy.
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : input)
      if (target.origin !== origin) throw new Error("Unexpected fixture egress")
      target.hostname = "127.0.0.1"
      target.port = String(address.port)
      return originalFetch(target, init)
    }) as typeof fetch
    delete process.env.SUPERVISOR_TOKEN
    process.env.HA_TOKEN = "caldav-fixture-encryption-key"
    process.env.MEITHEAL_DB_URL = `file:${join(directory, "tasks.db")}`
    resetPersistenceForTests()
    let db: Database | undefined
    try {
      await ensureSchema()
      db = getPersistenceClient()
      const saved = await integrationRoute(
        saveCredentials,
        "/api/integrations/calendar/caldav-credentials",
        { action: "save", url: origin, username: "fixture-user", password: "fixture-password" }
      )
      expect(saved.status).toBe(200)
      fixture = await integrationFixture({
        integration: "caldav",
        sourceId: "configured-caldav",
        purpose: "calendar.sync"
      })
      await use({ db, dav })
    } finally {
      stopCalDAVSync()
      globalThis.fetch = originalFetch
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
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

async function ready() {
  await startCalDAVSync(origin, 300_000, {
    bindingId: fixture.binding.id,
    generation: fixture.binding.generation
  }, [collectionId(origin, "/good/"), collectionId(origin, "/bad/")])
  await expect
    .poll(async () => (await getCalendarSyncStatus(fixture.scope)).lastSyncAt)
    .not.toBeNull()
  await expect
    .poll(async () => (await syncCalDAVEvents(fixture.binding.id)).skipped ?? null)
    .toBeNull()
}

async function retry() {
  return integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", {
    action: "sync",
    binding_id: fixture.binding.id,
    generation: fixture.binding.generation
  })
}

for (const legacy of [false, true]) {
  test(`CalDAV credentials survive an actual ${legacy ? "historical" : "current"} Settings restore and WebDAV request`, async ({
    environment: { db, dav }
  }) => {
    const exported = await integrationRoute(
      exportSettings,
      "/api/export/settings.json",
      undefined,
      "GET"
    )
    expect(exported.status).toBe(200)
    const bundle = await exported.json()
    // This direct domain fixture has no Astro virtual catalog. Empty framework
    // configuration is verified separately through the packaged ingress fixture.
    expect(bundle.frameworkOverrides).toEqual([])
    delete bundle.frameworkOverrides
    expect(bundle.settings.caldav_url).toBe(origin)
    expect(bundle.settings).not.toHaveProperty("caldav_password_enc")
    if (legacy) {
      delete bundle._settingsEncoding
      // Historical native credentials were stored raw, unlike ordinary preferences.
      bundle.settings = { caldav_url: origin }
    }
    await db.execute({
      sql: "UPDATE settings SET value = ? WHERE key = 'caldav_url'",
      args: ["http://different.example"]
    })
    const rejected = await integrationRoute(importSettings, "/api/import/settings", bundle)
    expect(rejected.status).toBe(409)
    expect(
      await saveWorkIntegrationSettings(db, fixture.scope.principal, [
        { key: "caldav_url", value: JSON.stringify(origin) },
        // Ticket details change shared calendar content, so they go through profile review.
        { key: "calendar_write_ticket_details", value: JSON.stringify(false) }
      ])
    ).toBe(true)
    fixture = await integrationFixture({
      integration: "caldav",
      sourceId: "configured-caldav",
      purpose: "calendar.sync"
    })
    bundle.settings.calendar_write_ticket_details = false
    const restored = await integrationRoute(importSettings, "/api/import/settings", bundle)
    expect(restored.status).toBe(200)
    dav.events.good = ["restored-credentials"]
    await ready()
    const response = await retry()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, total: 1 })
    expect(dav.reports).toBeGreaterThan(0)
    expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([
      expect.objectContaining({ title: "restored-credentials" })
    ])
  })
}

for (const rule of ["FREQ=HOURLY", "FREQ=DAILY;BYHOUR=10,12"]) {
  test(`manual CalDAV reports omitted repeats for ${rule} and keeps explicit dates`, async ({
    environment: { db, dav }
  }) => {
    const { GET: readStatus } = await import("../../apps/web/src/pages/api/integrations/calendar/status")
    const status = async () => {
      const result = await integrationRoute(readStatus, "/api/integrations/calendar/status?board_id=household", undefined, "GET")
      expect(result.status).toBe(200)
      return (await result.json()).sync.entities[0]
    }
    const now = Date.now()
    const date = (offset: number) => new Date(now + offset * 86_400_000).toISOString().slice(0, 10)
    const stamp = (offset: number) => date(offset).replaceAll("-", "")
    const explicit = event("rehearsal", stamp(1)).replace("END:VEVENT",
      `RDATE:${stamp(2)}T100000Z,${stamp(3)}T100000Z\r\nEND:VEVENT`)
    dav.series = explicit.replace("END:VEVENT", "RRULE:" + rule + "\r\nEND:VEVENT")
    await startCalDAVSync(origin, 0, {
      bindingId: fixture.binding.id, generation: fixture.binding.generation,
    }, [collectionId(origin, "/good/")])
    expect(await status()).toMatchObject({ syncIntervalMs: 0, lastSyncAt: null, lastSyncError: null })
    expect(dav.reports).toBe(0)
    const response = await retry()
    expect(response.status).toBe(502)
    const result = await response.json()
    expect(result).toMatchObject({
      ok: false, partial: true, created: 1, total: 1,
      message: expect.stringMatching(/incomplete.*explicit dates/i),
      failures: [{ entity_id: fixture.binding.id, error: expect.stringMatching(/repeat rules/i) }],
    })
    expect(JSON.stringify(result)).not.toContain("rehearsal")
    expect(await status()).toMatchObject({
      syncIntervalMs: 0, lastSuccessAt: null, lastSyncAt: expect.any(Number), committed: 1,
      unsupportedRule: true, lastSyncError: expect.stringMatching(/explicit dates/i),
    })
    const { rows } = await db.execute("SELECT task_id, payload FROM calendar_confirmations WHERE provider_event_id = 'rehearsal'")
    expect(JSON.parse(String(rows[0]?.payload))).toMatchObject({
      series: true, inferred_rrule: null,
      occurrences: [1, 2, 3].map(offset => ({ start: date(offset) + "T10:00:00Z" })),
    })
    const id = String(rows[0]?.task_id)
    const { GET: getTask } = await import("../../apps/web/src/pages/api/tasks/[id]")
    const detail = await integrationRoute(ctx => getTask({ ...ctx, params: { id } }), `/api/tasks/${id}`, undefined, "GET")
    expect(await detail.json()).toMatchObject({ recurrence_owner: "calendar" })
    dav.series = explicit
    expect((await retry()).status).toBe(200)
    const repaired = await status()
    expect(repaired).toMatchObject({ lastSyncError: null, lastSuccessAt: expect.any(Number), committed: 1 })
    expect(repaired.unsupportedRule).toBeFalsy()
    expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "rehearsal" }])
    expect(dav.reports).toBe(2)
  })
}

test("unsupported repeats with no visible dates still warn and do not pause background imports", async ({
  environment: { db, dav }
}) => {
  dav.series = event("outside-window", "20010101").replace("END:VEVENT", "RRULE:FREQ=HOURLY\r\nEND:VEVENT")
  await startCalDAVSync(origin, 60, {
    bindingId: fixture.binding.id, generation: fixture.binding.generation,
  }, [collectionId(origin, "/good/")])
  await expect.poll(() => dav.reports).toBeGreaterThan(5)
  expect((await getCalendarSyncStatus(fixture.scope)).entities[0]).toMatchObject({
    committed: 0, lastSuccessAt: null, unsupportedRule: true,
  })
  expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([])
  dav.series = ""
  dav.events.good = ["repaired"]
  await expect.poll(async () => (await getCalendarSyncStatus(fixture.scope)).entities[0]?.lastSuccessAt).toEqual(expect.any(Number))
  expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "repaired" }])
})

test("actual CalDAV REPORT failure retains saved imports and returns a partial manual outcome", async ({
  environment: { db, dav }
}) => {
  expect(validateCalDAVUrl("http://127.0.0.1/calendar").valid).toBe(false)
  await ready()
  dav.events.good = ["saved"]
  dav.failures.add("bad")
  const response = await retry()
  expect(response.status).toBe(502)
  const result = await response.json()
  expect(result).toMatchObject({
    ok: false,
    partial: true,
    created: 1,
    updated: 0,
    total: 1,
    entities: [fixture.binding.id]
  })
  expect(result.failures).toEqual([
    { entity_id: fixture.binding.id, error: "1 CalDAV calendar(s) failed to fetch or import" }
  ])
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toMatch(/incomplete|failed/)
  expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([
    expect.objectContaining({ title: "saved" })
  ])
  expect(JSON.stringify(result)).not.toContain(origin)
  expect(JSON.stringify(await getCalendarSyncStatus(fixture.scope))).not.toContain(origin)
  dav.failures.clear()
  dav.events.bad = ["repaired"]
  const repaired = await retry()
  expect(repaired.status).toBe(200)
  expect(await repaired.json()).toMatchObject({ ok: true, created: 1, updated: 1, total: 2 })
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toBeNull()
  expect(dav.reports).toBeGreaterThanOrEqual(6)
})

test("real SQLite import rejection keeps committed counts and clears error only after repaired retry", async ({
  environment: { db, dav }
}) => {
  await ready()
  await db.execute(`CREATE TRIGGER block_caldav BEFORE INSERT ON calendar_confirmations WHEN NEW.provider_event_id = 'blocked'
    BEGIN SELECT RAISE(ABORT, 'fixture sensitive database detail'); END`)
  dav.events.good = ["saved", "blocked"]
  const response = await retry()
  expect(response.status).toBe(502)
  const result = await response.json()
  expect(result).toMatchObject({ ok: false, partial: true, created: 1, updated: 0, total: 2 })
  expect(JSON.stringify(result)).not.toContain("fixture sensitive")
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toMatch(/incomplete|failed/)
  expect((await db.execute("SELECT COUNT(*) AS count FROM tasks")).rows[0]?.count).toBe(1)
  await db.execute("DROP TRIGGER block_caldav")
  const repaired = await retry()
  expect(repaired.status).toBe(200)
  expect(await repaired.json()).toMatchObject({ ok: true, created: 1, updated: 1, total: 2 })
  expect((await db.execute("SELECT COUNT(*) AS count FROM tasks")).rows[0]?.count).toBe(2)
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toBeNull()
})

test("five failed per-calendar fetch attempts pause background requests; manual retry recovers after server repair", async ({
  environment: { dav }
}) => {
  dav.failures.add("good")
  dav.failures.add("bad")
  await startCalDAVSync(origin, 40, {
    bindingId: fixture.binding.id,
    generation: fixture.binding.generation
  }, [collectionId(origin, "/good/"), collectionId(origin, "/bad/")])
  await expect.poll(() => dav.propfinds).toBe(5)
  await new Promise((resolve) => setTimeout(resolve, 180))
  expect(dav.propfinds).toBe(5)
  expect(dav.reports).toBe(10)
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toMatch(/incomplete|failed/)
  dav.failures.clear()
  dav.events.good = ["recovered"]
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(dav.propfinds).toBe(5)
  const response = await retry()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ ok: true, created: 1, total: 1 })
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toBeNull()
})

test("unconfigured, missing credentials and empty discovery are distinct from successful empty imports", async ({
  environment: { db, dav }
}) => {
  expect(await syncCalDAVEvents(fixture.binding.id)).toMatchObject({
    skipped: "CalDAV binding is unavailable"
  })
  await ready()
  dav.propfindStatus = 503
  expect(await syncCalDAVEvents(fixture.binding.id)).toMatchObject({
    failed: "CalDAV sync failed; check credentials, server access and database health"
  })
  dav.propfindStatus = 207
  dav.calendars = []
  expect(await syncCalDAVEvents(fixture.binding.id)).toMatchObject({
    failed: "No CalDAV calendars found on server"
  })
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toContain("incomplete")
  await db.execute("DELETE FROM settings WHERE key = 'caldav_password_enc'")
  expect(await syncCalDAVEvents(fixture.binding.id)).toMatchObject({
    failed: "CalDAV credentials not configured"
  })
  expect((await getCalendarSyncStatus(fixture.scope)).lastSyncError).toContain("incomplete")
})

test("CalDAV profile status preserves usernames that resemble JSON values", async ({ environment: { db } }) => {
  const { GET: readProfile } = await import("../../apps/web/src/pages/api/integrations/calendar/caldav-credentials")
  const path = "/api/integrations/calendar/caldav-credentials"
  for (const username of ["0", "false", "null"]) {
    expect((await integrationRoute(saveCredentials, path, {
      action: "save", url: origin, username, password: "fixture-password",
    })).status).toBe(200)
    const response = await integrationRoute(readProfile, path, undefined, "GET")
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, configured: true, url: origin, username })
  }
  await db.execute("DELETE FROM settings WHERE key='caldav_username'")
  const missing = await integrationRoute(readProfile, path, undefined, "GET")
  expect(await missing.json()).toMatchObject({ configured: false, username: null })
})

test("whole-Board CalDAV status shows saved approval without Projects, Groups or a running job", async ({ environment: { db } }) => {
  const { GET: readStatus } = await import("../../apps/web/src/pages/api/integrations/calendar/status")
  const { changeBoardGrants } = await import("../../apps/web/src/domains/tasks/persistence/board-grant-fence")
  const change = await changeBoardGrants(db, fixture.scope.principal, async tx => {
    await tx.execute("INSERT INTO organization_access_policies(scope,scope_id,board_id,audience,selected_users,revision) VALUES ('feature','projects','','nobody','[]',1),('feature','groups','','nobody','[]',1)")
    return { next: true }
  })
  expect(change.status).toBe("committed")
  const status = async () => {
    const response = await integrationRoute(readStatus, "/api/integrations/calendar/status?board_id=household", undefined, "GET")
    expect(response.status).toBe(200)
    return response.json()
  }
  const { id, generation } = fixture.binding
  expect((await status()).destinations).toEqual([{ id, generation, label: "", approvedIntervalMs: null }])
  const enabled = await integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", {
    action: "enable", binding_id: id, generation, collections: [collectionId(origin, "/good/")], interval_ms: 0,
  })
  expect(enabled.status).toBe(200)
  stopCalDAVSync()
  const snapshot = await status()
  expect(snapshot.sync.active).toBe(false)
  expect(snapshot.destinations).toEqual([{ id, generation: generation + 1, label: "", approvedIntervalMs: 0 }])
  expect(JSON.stringify(snapshot)).not.toContain(collectionId(origin, "/good/"))
})

test("CalDAV keeps valid collections beside an unsupported path and rejects duplicate choices", async ({ environment: { dav } }) => {
  dav.calendars = ["good", "archive/?view=shared", "bad", "good"]
  const command = (action: string, extra = {}) => integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", {
    action, binding_id: fixture.binding.id, generation: fixture.binding.generation, ...extra,
  })
  const discovery = await command("discover")
  expect(discovery.status).toBe(200)
  const ids = [collectionId(origin, "/good/"), collectionId(origin, "/bad/")]
  expect(await discovery.json()).toEqual({
    ok: true, unsupportedCollections: 1,
    collections: [{ id: ids[0], name: "good", selected: false }, { id: ids[1], name: "bad", selected: false }],
  })
  expect((await command("enable", { interval_ms: 0, collections: [ids[0], ids[0]] })).status).toBe(400)
  expect(dav.propfinds).toBe(1)
  expect((await command("enable", { interval_ms: 1000, collections: ids })).status).toBe(400)
  expect((await command("enable", { interval_ms: 0, collections: ids })).status).toBe(200)
  expect(dav.reports).toBe(0)
})

test("standalone CalDAV needs explicit choices, survives restart and ignores new calendars", async ({
  environment: { db, dav }
}) => {
  const { initHAIntegrations } = await import("../../apps/web/src/domains/ha")
  const { resetDueDateRemindersForTests } = await import("../../apps/web/src/domains/notifications/due-date-reminders")
  const { GET: readStatus } = await import("../../apps/web/src/pages/api/integrations/calendar/status")
  const path = "/api/integrations/calendar/sync?board_id=household"
  delete process.env.HA_TOKEN
  const save = () => integrationRoute(saveCredentials, "/api/integrations/calendar/caldav-credentials", {
    action: "save", url: origin, username: "fixture-user", password: "fixture-password",
  })
  const status = async () => {
    const response = await integrationRoute(readStatus, "/api/integrations/calendar/status?board_id=household", undefined, "GET")
    expect(response.status).toBe(200)
    const snapshot = await response.json()
    expect(JSON.stringify(snapshot)).not.toContain(origin)
    return snapshot
  }
  const action = async (action: string, extra = {}) => {
    const binding = (await status()).bindings.find((item: { integration: string }) => item.integration === "caldav")
    return integrationRoute(manualSync, path, { action, binding_id: binding.id, generation: binding.generation, ...extra })
  }
  expect((await save()).status).toBe(200)
  dav.events.good = ["household"]
  dav.events.bad = ["unapproved"]
  await refreshCalDAV()
  expect((await status()).sync.active).toBe(false)
  expect(dav.propfinds).toBe(0)
  const discovery = await action("discover")
  expect(discovery.status).toBe(200)
  const { collections } = await discovery.json()
  expect(collections.map((item: { selected: boolean }) => item.selected)).toEqual([false, false])
  expect(dav.reports).toBe(0)
  expect((await action("enable", { interval_ms: 0, collections: ["unknown"] })).status).toBe(400)
  const choice = { interval_ms: 0, collections: [collections[0].id] }
  expect((await action("enable", choice)).status).toBe(200)
  expect((await status()).sync.entities).toMatchObject([{ source: "caldav", syncIntervalMs: 0, lastSyncAt: null }])
  expect(dav.reports).toBe(0)
  const stale = (await status()).bindings.find((item: { integration: string }) => item.integration === "caldav")
  expect((await action("sync")).status).toBe(200)
  expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "household" }])
  expect(dav.reports).toBe(1)
  await Promise.all([refreshCalDAV(), refreshCalDAV()])
  expect(dav.reports).toBe(1)
  expect((await action("enable", { ...choice, interval_ms: 60_000 })).status).toBe(200)
  await expect.poll(async () => (await status()).sync.lastSyncAt).not.toBeNull()
  expect(dav.reports).toBe(2)
  expect((await integrationRoute(manualSync, path, {
    action: "disable", binding_id: stale.id, generation: stale.generation,
  })).status).toBe(404)
  dav.calendars.push("work")
  dav.events.work = ["private"]
  stopCalDAVSync()
  try {
    await initHAIntegrations()
    await expect.poll(async () => (await status()).sync.lastSyncAt).not.toBeNull()
    await Promise.all([refreshCalDAV(), refreshCalDAV()])
    expect(dav.reports).toBe(3)
    expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "household" }])
    const bundle = await integrationRoute(exportSettings, "/api/export/settings.json", undefined, "GET")
    expect(await bundle.text()).not.toMatch(/caldav:approval:|calendar:series:/)
    expect((await action("disable")).status).toBe(200)
    await refreshCalDAV()
    expect((await status()).sync.active).toBe(false)
    expect((await action("enable", choice)).status).toBe(200)
    const manual = (await status()).sync.entities
    expect((await save()).status).toBe(200)
    expect((await status()).sync.entities).toEqual(manual)
    await refreshCalDAV()
    expect((await status()).sync.active).toBe(true)
    expect(dav.reports).toBe(3)
  } finally {
    resetDueDateRemindersForTests()
  }
})

const saveProfile = (overrides: { url?: string, username?: string, password?: string } = {}) =>
  integrationRoute(saveCredentials, "/api/integrations/calendar/caldav-credentials", {
    action: "save", url: origin, username: "fixture-user", password: "fixture-password", ...overrides,
  })

for (const change of ["password", "username", "url"] as const) {
  test(`an identical CalDAV save keeps both Boards approved until the ${change} changes`, async ({
    environment: { db, dav }
  }) => {
    const owner = await runWithIngressTransport({
      peer: "127.0.0.1", fromSupervisor: false, identityHeadersSafe: true, configuredPath: undefined,
    }, () => verifiedBoardRequestPrincipal({ request: new Request("http://localhost/boards"), locals: {} as App.Locals }))
    if (owner?.kind !== "local_operator") throw new Error("Missing local operator")
    const boards = new BoardRepository(db)
    const created = await boards.create(owner, "Training")
    const initial = await readWorkDestinations(db)
    if (created.status !== "committed" || !initial) throw new Error("Missing synthetic Board")
    const boardId = created.result.id
    const other = await saveWorkBinding(db, owner, initial.revision, {
      ...fixture.binding, id: crypto.randomUUID(), destination: { boardId },
    })
    if (!other.ok) throw new Error("Missing synthetic approval")
    for (const binding of [fixture.binding, other.binding]) {
      const scope = await currentBoardScope(db, binding.destination.boardId, owner, { resource: "board", action: "manage" })
      expect(await saveCalDAVApproval(db, scope, binding,
        { intervalMs: 60_000, collections: [collectionId(origin, "/good/")] })).toBe(true)
    }
    expect((await boards.changeLifecycle(owner, boardId, "retired", 1)).status).toBe("committed")
    await refreshCalDAV()
    const active = await currentBoardScope(db, "household", owner)
    await expect.poll(async () => (await getCalendarSyncStatus(active)).entities[0]?.lastSuccessAt).toBeTruthy()
    const before = await getCalendarSyncStatus(active)
    const destinations = await readWorkDestinations(db)
    const profile = await readCalDAVProfile()
    if (!profile || !destinations) throw new Error("Missing saved CalDAV configuration")
    const grants = async () => (await db.execute("SELECT board_id,principal_id FROM board_access_grants WHERE principal_type='service' ORDER BY principal_id")).rows
    const priorGrants = await grants()
    expect(priorGrants.some(row => row.principal_id === other.binding.id)).toBe(true)

    const unchanged = await saveProfile()
    expect(unchanged.status).toBe(200)
    expect(unchanged.headers.get("cache-control")).toContain("no-store")
    expect((await readCalDAVProfile())?.encrypted === profile.encrypted).toBe(true)
    expect(await readWorkDestinations(db)).toEqual(destinations)
    expect(await grants()).toEqual(priorGrants)
    for (const binding of destinations.bindings.filter(item => item.integration === "caldav")) {
      expect(await readCalDAVApproval(db, binding)).toMatchObject({
        intervalMs: 60_000, collections: [collectionId(origin, "/good/")],
      })
    }
    expect(await getCalendarSyncStatus(active)).toEqual(before)
    await refreshCalDAV()
    expect(await getCalendarSyncStatus(active)).toEqual(before)
    expect(dav.reports).toBe(1)

    const changed = await saveProfile({ [change]: change === "url" ? origin + "/new/" : "fixture-pass" })
    expect(changed.status).toBe(200)
    const savedResponse = await unchanged.json()
    expect(savedResponse).toEqual({ ok: true, message: "CalDAV credentials saved securely" })
    expect(await changed.json()).toEqual(savedResponse)
    expect((await readCalDAVProfile())?.encrypted === profile.encrypted).toBe(false)
    expect((await getCalendarSyncStatus()).caldavActive).toBe(false)
    const next = await readWorkDestinations(db)
    if (!next) throw new Error("Missing updated destinations")
    expect(next.revision).not.toBe(destinations.revision)
    for (const previous of destinations.bindings.filter(item => item.integration === "caldav")) {
      const current = next.bindings.find(item => item.integration === "caldav" && !item.retired &&
        item.destination.boardId === previous.destination.boardId)
      if (!current) throw new Error("Missing CalDAV destination")
      expect(current.enabled).toBe(current.destination.boardId === "household")
      expect(current.id === previous.id).toBe(change !== "url")
      expect(current.generation).toBe(change === "url" ? 1 : previous.generation + 1)
      expect(await readCalDAVApproval(db, current)).toBeNull()
      expect((await grants()).some(row => row.principal_id === current.id)).toBe(current.enabled)
    }
    expect((await grants()).some(row => row.principal_id === other.binding.id)).toBe(false)
    expect((await boards.changeLifecycle(owner, boardId, "active", 2)).status).toBe("committed")
    await refreshCalDAV()
    expect((await getCalendarSyncStatus()).caldavActive).toBe(false)
    expect(dav.reports).toBe(1)
  })
}

test("an identical CalDAV save still requires authority over a retired Board", async ({ environment: { db } }) => {
  const boards = new BoardRepository(db)
  const owner = fixture.scope.principal
  const created = await boards.create(owner, "Private calendar")
  if (created.status !== "committed") throw new Error("Missing synthetic Board")
  await integrationFixture({
    integration: "caldav", sourceId: "configured-caldav", purpose: "calendar.sync", boardId: created.result.id,
  })
  expect((await boards.changeLifecycle(owner, created.result.id, "retired", 1)).status).toBe("committed")
  const before = await readWorkDestinations(db)
  const same = await saveProfile()
  const changed = await saveProfile({ password: "replacement" })
  expect(same.status).toBe(409)
  expect(changed.status).toBe(409)
  expect(await same.json()).toEqual(await changed.json())
  expect(await readWorkDestinations(db)).toEqual(before)
})

test("a profile changed during an identical CalDAV save cannot be overwritten", async ({ environment: { db } }) => {
  const execute = db.execute.bind(db)
  let changed = false
  db.execute = async statement => {
    const result = await execute(statement)
    if (!changed && typeof statement === "string" && statement.startsWith("SELECT key,value FROM settings WHERE key IN ('caldav_url'")) {
      changed = true
      await execute("UPDATE settings SET value='new-user' WHERE key='caldav_username'")
    }
    return result
  }
  try {
    expect((await saveProfile()).status).toBe(409)
    expect(changed).toBe(true)
    expect((await readCalDAVProfile())?.username).toBe("new-user")
  } finally {
    db.execute = execute
  }
})

test("an unavailable HA socket cannot block or repeat an approved CalDAV import", async ({
  environment: { db, dav }
}) => {
  const { closeHAConnection, getHAConnectionStatus, initHAIntegrations } = await import("../../apps/web/src/domains/ha")
  const { resetDueDateRemindersForTests } = await import("../../apps/web/src/domains/notifications/due-date-reminders")
  const path = "/api/integrations/calendar/sync?board_id=household"
  const previous = process.env.HA_BASE_URL
  const unavailable = createServer()
  unavailable.on("upgrade", (_request, socket) => socket.destroy())
  await new Promise<void>(resolve => unavailable.listen(0, "127.0.0.1", resolve))
  const address = unavailable.address()
  if (!address || typeof address === "string") throw new Error("Missing HA test endpoint")
  process.env.HA_BASE_URL = "http://127.0.0.1:" + address.port
  try {
    expect((await integrationRoute(manualSync, path, {
      action: "enable", binding_id: fixture.binding.id, generation: fixture.binding.generation,
      interval_ms: 60_000, collections: [collectionId(origin, "/good/")],
    })).status).toBe(200)
    await expect.poll(() => dav.reports).toBe(1)
    stopCalDAVSync()
    dav.events.good = ["School pickup"]
    await initHAIntegrations()
    await expect.poll(async () => (await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "School pickup" }])
    expect(getHAConnectionStatus().connected).toBe(false)
    await initHAIntegrations()
    expect(dav.reports).toBe(2)
  } finally {
    resetDueDateRemindersForTests()
    closeHAConnection()
    unavailable.closeAllConnections()
    await new Promise<void>(resolve => unavailable.close(() => resolve()))
    if (previous === undefined) delete process.env.HA_BASE_URL
    else process.env.HA_BASE_URL = previous
  }
})

test("unsupported discovery entries never count as an import failure unless an approved path is missing", async ({
  environment: { dav }
}) => {
  dav.calendars = ["good", "archive/?view=shared"]
  dav.events.good = ["selected"]
  const { id, generation } = fixture.binding
  await startCalDAVSync(origin, 0, { bindingId: id, generation }, [collectionId(origin, "/good/")])
  expect(await syncCalDAVEvents(id)).toEqual({ created: 1, updated: 0, total: 1 })
  expect(dav.reports).toBe(1)
  dav.calendars = ["archive/?view=shared"]
  expect((await syncCalDAVEvents(id)).failed).toBeTruthy()
  expect(dav.reports).toBe(1)
})

for (const manual of [false, true]) {
  test(`CalDAV honours the latest ${manual ? "manual" : "scheduled"} selection after an earlier report finishes`, async ({
    environment: { db, dav }
  }) => {
    const { saveCalDAVApproval, readWorkDestinations } = await import("../../apps/web/src/domains/tasks")
    const { currentBoardScope } = await import("../helpers/current-board-scope")
    const { refreshCalDAV } = await import("../../apps/web/src/domains/calendar")
    const { id, generation } = fixture.binding
    dav.events.good = ["old"]
    dav.events.bad = ["new"]
    await startCalDAVSync(origin, 0, { bindingId: id, generation }, [collectionId(origin, "/good/")])
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const fetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const response = await fetch(input, init)
      if (init?.method === "REPORT") await blocked
      return response
    }) as typeof globalThis.fetch
    const previous = syncCalDAVEvents(id)
    const select = async (intervalMs: number) => {
      const binding = (await readWorkDestinations(db))!.bindings.find(item => item.id === id)!
      const scope = await currentBoardScope(db, "household", fixture.scope.principal, { resource: "board", action: "manage" })
      expect(await saveCalDAVApproval(db, scope, binding,
        { intervalMs, collections: [collectionId(origin, "/bad/")] })).toBe(true)
      await refreshCalDAV()
    }
    try {
      await expect.poll(() => dav.reports).toBe(1)
      await select(300_000)
      if (manual) await select(0)
      expect(dav.reports).toBe(1)
    } finally {
      globalThis.fetch = fetch
      release()
      await previous
    }
    if (manual) {
      expect(await syncCalDAVEvents(id)).toMatchObject({ created: 1 })
    } else {
      await expect.poll(async () => (await getCalendarSyncStatus()).entities[0]?.lastSuccessAt,
        { timeout: 1_500 }).toBeTruthy()
    }
    expect(dav.reports).toBe(2)
    expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "new" }])
  })
}

test("each Board sees only its selected collection and one pause leaves the other import active", async ({
  environment: { db, dav }
}) => {
  const { NamedBoardRepository } = await import("../../apps/web/src/domains/tasks/persistence/named-board-repository")
  const { TaskRepository } = await import("../../apps/web/src/domains/tasks")
  const result = await new NamedBoardRepository(db).create(fixture.scope.principal, "Family")
  if (result.status !== "committed") throw new Error("Missing synthetic Board")
  const other = await integrationFixture({
    integration: "caldav", sourceId: "configured-caldav", purpose: "calendar.sync", boardId: result.result.id,
  })
  const scope = (boardId: string) => currentBoardScope(db, boardId, fixture.scope.principal, { resource: "board", action: "manage" })
  const home = "household"
  const family = result.result.id
  dav.events.good = ["home"]
  dav.events.bad = ["family"]
  for (const [binding, name] of [[fixture.binding, "good"], [other.binding, "bad"]] as const) {
    expect(await saveCalDAVApproval(db, await scope(binding.destination.boardId), binding,
      { intervalMs: 0, collections: [collectionId(origin, "/" + name + "/")] })).toBe(true)
  }
  await refreshCalDAV()
  expect((await getCalendarSyncStatus(await scope(home))).entityCount).toBe(1)
  expect((await getCalendarSyncStatus(await scope(family))).entityCount).toBe(1)
  const execute = db.execute.bind(db)
  db.execute = async statement => {
    if (typeof statement !== "string" && Array.isArray(statement.args) &&
      statement.args.includes("caldav:approval:" + other.binding.id)) throw new Error("Approval read interrupted")
    return execute(statement)
  }
  try {
    await expect(refreshCalDAV()).rejects.toThrow("Approval read interrupted")
  } finally { db.execute = execute }
  expect((await getCalendarSyncStatus(await scope(family))).active).toBe(true)
  expect((await integrationRoute(manualSync, "/api/integrations/calendar/sync?board_id=household", {
    action: "discover", binding_id: other.binding.id, generation: other.binding.generation + 1,
  })).status).toBe(404)
  expect(dav.propfinds).toBe(0)
  expect(await syncCalDAVEvents(fixture.binding.id)).toMatchObject({ created: 1 })
  expect(await syncCalDAVEvents(other.binding.id)).toMatchObject({ created: 1 })
  for (const [boardId, title] of [[family, "family"], [home, "home"]] as const) {
    const repo = new TaskRepository(db, await currentBoardScope(db, boardId))
    expect((await repo.findAll({ limit: 10 })).tasks.map(item => item.title)).toEqual([title])
  }
  expect(await saveCalDAVApproval(db, await scope(home), {
    ...fixture.binding, generation: fixture.binding.generation + 1,
  }, null)).toBe(true)
  await refreshCalDAV()
  expect((await getCalendarSyncStatus(await scope(home))).active).toBe(false)
  expect((await getCalendarSyncStatus(await scope(family))).active).toBe(true)
  expect(await syncCalDAVEvents(other.binding.id)).toMatchObject({ updated: 1 })
  await db.execute("DELETE FROM settings WHERE key='caldav_url'")
  await refreshCalDAV()
  expect((await getCalendarSyncStatus(await scope(family))).active).toBe(false)
})

test("an explicit CalDAV series survives retry, an invalid neighbor and a window with one extra date", async ({
  environment: { db, dav }
}) => {
  await ready()
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)
  const date = day.replaceAll("-", "")
  // Only the explicit date falls within the current sync window.
  const good = event("rehearsal", "20010101").replace("END:VEVENT", `RDATE:${date}T100000Z,${date}T100000Z\r\nEND:VEVENT`)
  const invalid = event("invalid", date).replace("END:VEVENT", "RDATE;VALUE=PERIOD:bad\r\nEND:VEVENT")
  dav.series = good + invalid
  const partial = await retry()
  expect(partial.status).toBe(502)
  expect(await partial.json()).toMatchObject({ partial: true, created: 1 })
  const { rows } = await db.execute("SELECT id, title, start_date FROM tasks")
  expect(rows).toEqual([expect.objectContaining({ title: "rehearsal", start_date: day + "T10:00:00Z" })])
  const receipt = await db.execute("SELECT payload FROM calendar_confirmations WHERE provider_event_id = 'rehearsal'")
  expect(JSON.parse(String(receipt.rows[0]?.payload))).toMatchObject({
    series: true, rrule: null,
    occurrences: [{ start: day + "T10:00:00Z", end: day + "T11:00:00Z" }]
  })
  dav.series = good
  expect((await retry()).status).toBe(200)
  expect((await db.execute("SELECT id, title, start_date FROM tasks")).rows).toEqual(rows)
})

for (const change of ["upgrade", "interval", "collections", "profile", "legacy name", "pause"] as const) {
  test(`CalDAV respects the source of a deleted occurrence after ${change}`, async ({
    environment: { db, dav }
  }) => {
    const { id } = fixture.binding
    const owner = fixture.scope.principal
    const scope = () => currentBoardScope(db, "household", owner, { resource: "board", action: "manage" })
    const good = collectionId(origin, "/good/")
    const choose = async (intervalMs: number, collections = [good]) => {
      const current = (await readWorkDestinations(db))!.bindings.find(item => item.id === id)!
      expect(await saveCalDAVApproval(db, await scope(), current, { intervalMs, collections })).toBe(true)
      await refreshCalDAV()
      if (intervalMs) await expect.poll(async () => (await getCalendarSyncStatus(await scope())).lastSyncAt).not.toBeNull()
    }
    const appointments = (offset: number) => {
      const day = new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10).replaceAll("-", "")
      return event("weekly", day).replace("END:VEVENT", "RRULE:FREQ=WEEKLY;COUNT=2\r\nEND:VEVENT") + event("single", day)
    }
    dav.series = appointments(1)
    if (change === "upgrade" || change === "legacy name") {
      // The old release synced before collection approval existed.
      await startCalDAVSync(origin, 0, { bindingId: id, generation: fixture.binding.generation }, [good])
    } else await choose(0)
    expect(await syncCalDAVEvents(id)).toMatchObject({ created: 2 })
    const repo = new TaskRepository(db, await scope())
    for (const task of (await repo.findAll({ limit: 10 })).tasks) expect(await repo.deleteTask(task.id)).toBe(true)
    if (change === "legacy name") {
      await db.execute(`UPDATE calendar_confirmations SET payload =
        json_set(json_remove(payload, '$.calendar_href'), '$.entity_id', 'good') WHERE source='caldav'`)
    }
    if (change === "pause") {
      const current = (await readWorkDestinations(db))!.bindings.find(item => item.id === id)!
      expect(await saveCalDAVApproval(db, await scope(), current, null)).toBe(true)
      await refreshCalDAV()
    }
    if (change === "interval") await choose(60_000)
    if (change === "collections") await choose(0, [collectionId(origin, "/bad/")])
    if (change === "profile") {
      expect((await saveProfile({ username: "other-user" })).status).toBe(200)
      expect((await saveProfile()).status).toBe(200)
    }
    await choose(0)
    await choose(0)
    expect(await syncCalDAVEvents(id)).toMatchObject({ created: 0 })
    expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([])
    dav.series = appointments(8)
    const retained = change === "upgrade" || change === "interval"
    expect(await syncCalDAVEvents(id)).toMatchObject({ created: retained ? 1 : 0 })
    expect(await syncCalDAVEvents(id)).toMatchObject({ created: 0 })
    expect((await db.execute("SELECT title FROM tasks")).rows).toEqual(retained ? [{ title: "weekly" }] : [])
  })
}

const plannedTime = { start: "2027-01-18T10:00:00.000Z", end: "2027-01-18T10:45:00.000Z" }
async function preparePlan(db: Database, names = ["good"]) {
  const binding = (await readWorkDestinations(db))!.bindings.find(item => item.id === fixture.binding.id)!
  const scope = await currentBoardScope(db, "household", fixture.scope.principal, { resource: "board", action: "manage" })
  expect(await saveCalDAVApproval(db, scope, binding,
    { intervalMs: 0, collections: names.map(name => collectionId(origin, "/" + name + "/")) })).toBe(true)
  await refreshCalDAV()
  const current = await currentBoardScope(db)
  const repo = new TaskRepository(db, current)
  const creation = await prepareTaskCreation(repo, { title: "Plan planting", due_date: "2027-01-21" }, { useDefaultAssignee: false })
  if (!creation.ok) throw new Error(creation.error)
  const created = await repo.createWorkCommand(creation.task)
  if (!created.ok) throw new Error(created.errorCode)
  const id = created.task.id
  const path = "/api/tasks/" + id
  const preview = (block = plannedTime) => integrationRoute(
    ctx => checkTime({ ...ctx, params: { id } }), path + "/work-block-conflicts", block)
  const save = async (block: typeof plannedTime | null, report?: { context: string, timezone: string }) =>
    integrationRoute(ctx => updateTask({ ...ctx, params: { id } }), path, {
      time_block_start: block?.start ?? null, time_block_end: block?.end ?? null,
      updated_at: Number((await repo.findById(id))!.updated_at),
      ...(report ? { work_block_context: report.context, work_block_timezone: report.timezone } : {}),
    }, "PUT")
  return { preview, save, id, scope: current }
}

test("Plan time reads only selected standalone collections, checks again on save and leaves calendars unchanged", async ({
  environment: { db, dav }
}) => {
  delete process.env.HA_TOKEN
  expect((await saveProfile()).status).toBe(200)
  const { preview, save, scope } = await preparePlan(db)
  const scheduled = event("secret-appointment", "20270111").replace("END:VEVENT",
    "RRULE:FREQ=WEEKLY;COUNT=3\r\nLOCATION:Private place\r\nDESCRIPTION:Private notes\r\nEND:VEVENT")
  dav.series = scheduled +
    event("free", "20270118").replace("T100000", "T101500").replace("END:VEVENT", "TRANSP:TRANSPARENT\r\nEND:VEVENT") +
    event("cancelled", "20270118").replace("T100000", "T103000").replace("END:VEVENT", "STATUS:CANCELLED\r\nEND:VEVENT") +
    event("day", "20270118").replace(/DTSTART:.*\r\nDTEND:.*/, "DTSTART;VALUE=DATE:20270118")
  dav.failures.add("bad")
  const response = await preview()
  expect(response.status, await response.clone().text()).toBe(200)
  const report = await response.json()
  expect(report.coverage).toMatchObject({ complete: true, checked: 1, configured: 1 })
  expect(report.overlaps).toEqual([{ kind: "calendar", start: plannedTime.start, end: "2027-01-18T11:00:00.000Z" }])
  expect(report.allDay).toEqual([{ kind: "calendar", start: "2027-01-18", end: "2027-01-19" }])
  expect(JSON.stringify(report)).not.toMatch(/secret|Private|fixture|good|caldav|20270111/)
  expect(dav.reports).toBe(1)
  dav.series = ""
  expect((await save(plannedTime, report)).status).toBe(409)
  dav.series = scheduled
  const confirmed = await save(plannedTime, await (await preview()).json())
  expect(confirmed.status, await confirmed.clone().text()).toBe(200)
  const move = { start: "2027-01-18T11:00:00.000Z", end: "2027-01-18T11:45:00.000Z" }
  const next = await (await preview(move)).json()
  expect(next.overlaps).toEqual([])
  expect((await save(move, next)).status).toBe(200)
  const cleared = await save(null)
  expect(await cleared.json()).toMatchObject({ due_date: "2027-01-21", time_block_start: null, time_block_end: null })
  expect((await db.execute("SELECT title FROM tasks")).rows).toEqual([{ title: "Plan planting" }])
  expect((await db.execute("SELECT * FROM calendar_confirmations")).rows).toEqual([])
  expect((await getCalendarSyncStatus(scope)).entities[0]).toMatchObject({ syncIntervalMs: 0, lastSyncAt: null })
})

test("Plan time uses one discovery and marks missing, incomplete or unreadable CalDAV sources partial", async ({
  environment: { db, dav }
}) => {
  const { preview } = await preparePlan(db, ["good", "bad"])
  dav.series = event("private", "20270118")
  dav.failures.add("bad")
  const partial = await (await preview()).json()
  expect(partial.coverage).toMatchObject({ complete: false, configured: 2, checked: 1, failed: 1 })
  expect(partial.overlaps).toHaveLength(1)
  expect(dav.propfinds).toBe(1)
  expect(dav.reports).toBe(2)
  dav.failures.clear()
  for (const invalid of ["RRULE:FREQ=HOURLY", "RRULE:FREQ=DAILY;BYHOUR=10", "RDATE:invalid", "RRULE:FREQ=DAILY;COUNT=3\r\nEXDATE:invalid"]) {
    dav.series = event("hidden", "20270118").replace("END:VEVENT", invalid + "\r\nEND:VEVENT")
    expect((await (await preview()).json()).coverage).toMatchObject({ complete: false, checked: 1, failed: 1 })
  }
  dav.series = event("complete", "20270118") + "<d:response><d:href>/missing.ics</d:href>"
  expect((await (await preview()).json()).coverage.complete).toBe(false)
  dav.series = event("bad-time", "20270118").replace(/DTSTART:.*/, "DTSTART:invalid")
  expect((await (await preview()).json()).coverage.complete).toBe(false)
  dav.series = event("private", "20270118").replace(/SUMMARY:.*/, "")
  dav.calendars = ["good"]
  const missing = await (await preview()).json()
  expect(missing.coverage).toMatchObject({ complete: false, checked: 1, failed: 1 })
  expect(missing.overlaps).toHaveLength(1)
  const before = dav.propfinds
  await db.execute("DELETE FROM settings WHERE key='caldav_password_enc'")
  expect((await (await preview()).json()).coverage).toMatchObject({ complete: false, checked: 0, failed: 2 })
  expect(dav.propfinds).toBe(before)
})

test("Plan time discards a late CalDAV result when cancelled or access changes", async ({
  environment: { db, dav }
}) => {
  const { scope, id } = await preparePlan(db)
  const abort = new AbortController()
  const req = new Request("https://fixture.invalid/", { signal: abort.signal })
  const hidden = await workBlockContext(scope, req, {} as App.Locals, id, plannedTime)
  expect(hidden.sources).toBeNull()
  const snapshot = await workBlockContext(scope, req, { hassIsAdmin: true } as App.Locals, id, plannedTime)
  dav.series = event("private", "20270118")
  dav.onReport = async () => abort.abort()
  const cancelled = await workBlockReport(scope, plannedTime, snapshot, req.signal)
  expect(cancelled.coverage.complete).toBe(false)
  expect(cancelled.overlaps).toEqual([])
  dav.onReport = async () => {
    const current = (await readWorkDestinations(db))!.bindings.find(binding => binding.id === fixture.binding.id)!
    expect(await saveCalDAVApproval(db, scope, current, null)).toBe(true)
  }
  const revoked = await workBlockReport(scope, plannedTime, snapshot, new AbortController().signal)
  expect(revoked.coverage.complete).toBe(false)
  expect(revoked.overlaps).toEqual([])
  expect(dav.reports).toBe(2)
})

test("Plan time combines Home Assistant and CalDAV without duplicate busy times", async ({
  environment: { db, dav }
}) => {
  const { fixtureCalendar, startHAWebSocketFixture } = await import("../scripts/ha-websocket-fixture")
  const { closeHAConnection, getHAConnection } = await import("../../apps/web/src/domains/ha/ha-connection")
  const { stopEntitySubscription } = await import("../../apps/web/src/domains/ha/ha-entities")
  const previous = process.env.HA_BASE_URL
  const ha = await startHAWebSocketFixture({ states: [fixtureCalendar("calendar.fixture")] })
  try {
    process.env.HA_BASE_URL = ha.url
    expect(await getHAConnection()).not.toBeNull()
    await integrationFixture({ integration: "calendar", sourceId: "calendar.fixture", purpose: "calendar.sync" })
    expect(await saveWorkIntegrationSettings(db, fixture.scope.principal,
      [{ key: "calendar_entities", value: JSON.stringify(["calendar.fixture"]) }])).toBe(true)
    const other = await new BoardRepository(db).create(fixture.scope.principal, "Private board")
    if (other.status !== "committed") throw new Error("Missing Board")
    const hidden = await integrationFixture({
      integration: "caldav", sourceId: "configured-caldav", purpose: "calendar.sync", boardId: other.result.id,
    })
    expect(await saveCalDAVApproval(db, hidden.scope, hidden.binding,
      { intervalMs: 0, collections: [collectionId(origin, "/bad/")] })).toBe(true)
    const { preview, scope } = await preparePlan(db)
    const repo = new TaskRepository(db, scope)
    const creation = await prepareTaskCreation(repo, { title: "Private local" }, { useDefaultAssignee: false })
    if (!creation.ok) throw new Error(creation.error)
    const local = await repo.createWorkCommand(creation.task)
    if (!local.ok) throw new Error(local.errorCode)
    expect((await repo.updateTask(local.task.id, {
      time_block_start: plannedTime.start, time_block_end: plannedTime.end
    }, { version: { updatedAt: Number(local.task.updated_at) } })).ok).toBe(true)
    ha.setCalendarEvents([
      { summary: "Private event", start: plannedTime.start, end: "2027-01-18T11:00:00Z" },
      { summary: "Private second", start: "2027-01-18T10:30:00Z", end: "2027-01-18T11:00:00Z" }
    ])
    dav.series = event("duplicate", "20270118")
    const report = await (await preview()).json()
    expect(report.coverage).toMatchObject({ complete: true, configured: 2, checked: 2 })
    expect(dav.reports).toBe(1)
    expect(report.overlaps.map((row: { kind: string }) => row.kind)).toEqual(["task", "calendar", "calendar"])
    expect(JSON.stringify(report)).not.toMatch(/duplicate|Private|fixture/)
  } finally {
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    if (previous === undefined) delete process.env.HA_BASE_URL
    else process.env.HA_BASE_URL = previous
  }
})

test("Plan time limits provider requests and keeps other results when a collection takes too long", async ({
  environment: { db, dav }
}) => {
  dav.calendars = ["good", "bad", "one", "two", "three", "four"]
  const { preview } = await preparePlan(db, dav.calendars)
  const limited = await (await preview()).json()
  expect(limited.coverage).toMatchObject({ complete: false, configured: 6, checked: 5, skipped: 1 })
  expect(dav.propfinds).toBe(1)
  expect(dav.reports).toBe(5)
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  dav.onReport = () => dav.reports === 6 ? blocked : Promise.resolve()
  try {
    const result = await preview()
    expect(result.status, await result.clone().text()).toBe(200)
    const partial = await result.json()
    expect(partial.coverage).toMatchObject({ complete: false, configured: 6, checked: 4, failed: 1, skipped: 1 })
  } finally { release() }
})

test("an empty or incomplete CalDAV collection keeps the last confirmed import", async ({
  environment: { db, dav }
}) => {
  const { id, generation } = fixture.binding
  const path = collectionId(origin, "/good/")
  await startCalDAVSync(origin, 0, { bindingId: id, generation }, [path])
  dav.events.good = ["original"]
  expect(await syncCalDAVEvents(id)).toMatchObject({ created: 1 })
  const snapshot = async () => (await db.execute(`SELECT t.id, t.status, t.updated_at, t.due_date,
    c.provider_event_id, c.payload FROM tasks t JOIN calendar_confirmations c ON t.id = c.task_id
    WHERE c.provider_event_id = 'original'`)).rows
  const original = await snapshot()
  expect(original).toMatchObject([{ status: "backlog" }])
  dav.events.good = []
  expect(await syncCalDAVEvents(id)).toMatchObject({ created: 0 })
  expect(await snapshot()).toEqual(original)
  dav.failures.add("good")
  expect(await syncCalDAVEvents(id)).toMatchObject({ created: 0, failed: expect.any(String) })
  expect(await snapshot()).toEqual(original)
  dav.failures.clear()
  dav.events.good = ["other"]
  expect(await syncCalDAVEvents(id)).toMatchObject({ created: 1 })
  expect(await snapshot()).toEqual(original)
  dav.events.good.push("original")
  expect(await syncCalDAVEvents(id)).toMatchObject({ created: 0 })
  expect((await snapshot())[0]?.id).toBe(original[0]?.id)
  expect((await db.execute("SELECT id FROM tasks WHERE title = 'original'")).rows).toHaveLength(1)
})
