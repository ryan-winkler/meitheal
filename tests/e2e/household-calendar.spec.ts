import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { closeHAConnection, getHAConnection } from "../../apps/web/src/domains/ha/ha-connection"
import { stopEntitySubscription } from "../../apps/web/src/domains/ha/ha-entities"
import { dailyForecast, plannerWeather } from "../../apps/web/src/domains/ha/planner-weather"
import { SettingsRepository } from "../../apps/web/src/domains/tasks/persistence/settings-repository"
import { calDAVCollectionId } from "../../apps/web/src/lib/caldav-collection-id"
import { householdCalendar } from "../../apps/web/src/lib/household-calendar"
import { POST } from "../../apps/web/src/pages/api/calendar/planner"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { currentBoardScope } from "../helpers/current-board-scope"
import { integrationFixture, integrationRoute } from "../helpers/ordinary-integration-fixture"
import { ensureSchema, getPersistenceClient, resetPersistenceForTests } from "../helpers/persistence-fixture"
import { startHAWebSocketFixture } from "../scripts/ha-websocket-fixture"
import { shouldSkipBrowserSpecs } from "./_helpers"

const path = "/api/calendar/planner"
const timezone = "Europe/Dublin"
const day = "2031-06-08"

test("planner keeps one local ticket, filters before projecting, and requires the current version", async () => {
  const prior = process.env.MEITHEAL_DB_URL
  const work = await mkdtemp(join(tmpdir(), "meitheal-planner-"))
  process.env.MEITHEAL_DB_URL = "file:" + join(work, "test.db")
  resetPersistenceForTests()
  try {
    await ensureSchema()
    const db = getPersistenceClient()
    await db.execute("INSERT INTO custom_users(id,name,created_at,updated_at) VALUES ('custom_pat','Pat',1,1),('custom_jo','Jo',1,1)")
    for (const [id, title] of [["a", "Training"], ["b", "Private appointment"], ["c", "Birthday"]] as const) {
      await db.execute({
        sql: `INSERT INTO tasks(id,title,task_kind,assigned_to,start_date,end_date,idempotency_key,request_id,created_at,updated_at)
          VALUES (?,?,'calendar_event','custom_pat','2031-06-07T23:30:00Z','2031-06-08T02:00:00Z',?,?,1,1)`,
        args: [id, title, id, id],
      })
    }
    const settings = JSON.stringify({
      "person:custom_pat": "auto", "person:custom_jo": "show", "local:owner": "", "local:hide": "Medical, private",
      "local:match": "train", "local:badge": "Sport", "local:banner": "No school",
    })
    const write = (value: unknown) => integrationRoute(POST, path, value)
    const result = await write({ version: "", settings })
    expect(result.status, await result.text()).toBe(200)
    const scope = await currentBoardScope(db)
    const read = () => householdCalendar(scope, "2031-06-07", "2031-06-10", timezone)
    const { settings: { version } } = await read()
    expect((await write({ version, task: "a", also: ["custom_pat", "custom_jo"] })).status).toBe(200)
    expect((await write({ version, task: "a", also: [] })).status).toBe(409)
    const updated = await read()
    expect(updated.days.map(row => row.events.length)).toEqual([0, 2, 0, 0])
    expect(updated.days[1]?.events).toEqual([
      expect.objectContaining({ title: "Birthday", banner: "Birthday" }),
      expect.objectContaining({ title: "Training", banner: "No school", badge: "Sport", people: ["custom_pat", "custom_jo"] }),
    ])
    await db.execute("UPDATE tasks SET start_date='2031-06-09',end_date='2031-06-09' WHERE id='a'")
    const moved = await read()
    expect(moved.days[2]?.events).toEqual([expect.objectContaining({ title: "Training", people: ["custom_pat", "custom_jo"] })])
    expect(moved.days[2]?.events[0]?.endMs).toBe(Date.parse("2031-06-09T23:00:00Z"))
    expect((await db.execute("SELECT id FROM tasks")).rows).toHaveLength(3)
    expect((await write({ version: updated.settings.version, settings: settings.replace('"show"', '"hide"') })).status).toBe(200)
    const hidden = await read()
    expect(hidden.people).toEqual([{ id: "custom_pat", name: "Pat" }])
    expect(hidden.days[2]?.events).toEqual([])
    await expect(householdCalendar(scope, day, "2031-12-01", timezone)).rejects.toThrow("six weeks")
    const { binding, scope: current } = await integrationFixture({
      integration: "calendar", sourceId: "calendar.household", purpose: "calendar.sync",
    })
    const repo = new SettingsRepository(db)
    await repo.upsert("calendar-entities", JSON.stringify(["calendar.household"]))
    await db.execute("UPDATE tasks SET calendar_sync_state='synced' WHERE id='c'")
    await db.execute({
      sql: `INSERT INTO calendar_confirmations(confirmation_id,task_id,request_id,source,payload,binding_id,created_at)
        VALUES ('test','c','c','ha.calendar_sync',?,?,1)`,
      args: [JSON.stringify({ entity_id: "calendar.household", summary: "Birthday", start: day, end: "2031-06-09" }), binding.id],
    })
    const readLinks = async () => (await householdCalendar(current, day, day, timezone)).days[0]?.events
    expect(await readLinks()).toHaveLength(1)
    await repo.upsert("calendar_sync_enabled", "false")
    expect(await readLinks()).toHaveLength(0)
    const dav = await integrationFixture({
      integration: "caldav", sourceId: "configured-caldav", purpose: "calendar.sync",
    })
    const url = "https://calendar.example.test/"
    const collection = calDAVCollectionId(new URL("/family/", url))
    await repo.upsert("caldav_url", JSON.stringify(url))
    await repo.upsert("caldav:approval:" + dav.binding.id, JSON.stringify({
      collections: [collection], generation: dav.binding.generation, intervalMs: 0,
    }))
    const setCollection = (calendar_href: string) => db.execute({
      sql: "UPDATE calendar_confirmations SET source='caldav', binding_id=?, payload=? WHERE task_id='c'",
      args: [dav.binding.id, JSON.stringify({ calendar_href, calendar: "Family", dtstart: day })],
    })
    await setCollection("/family/")
    const approved = await householdCalendar(dav.scope, day, day, timezone)
    expect(approved.sources.get(collection)).toContain("Family")
    expect(approved.days[0]?.events).toHaveLength(1)
    await setCollection("/other/")
    expect((await householdCalendar(dav.scope, day, day, timezone)).days[0]?.events).toHaveLength(0)
  } finally {
    resetPersistenceForTests()
    if (prior === undefined) delete process.env.MEITHEAL_DB_URL
    else process.env.MEITHEAL_DB_URL = prior
    await rm(work, { recursive: true, force: true })
  }
})

test("weather uses local dates, omits incomplete temperatures and never displays provider metadata", () => {
  expect(dailyForecast([
    { datetime: "2031-06-07T23:55:00Z", condition: "rainy", temperature: 14.6, templow: 8.3, notes: "private" },
    { datetime: "2031-06-09", condition: "cloudy", temperature: 15 },
  ], timezone)).toEqual({ [day]: { condition: "rainy", high: 15, low: 8, icon: "droplet" } })
  expect(dailyForecast(null, timezone)).toEqual({})
})

test("weather checks access before sharing requests and tolerates missing forecasts", async () => {
  const prior = Object.fromEntries(["MEITHEAL_DB_URL", "SUPERVISOR_TOKEN", "HA_BASE_URL", "HA_TOKEN"]
    .map(key => [key, process.env[key]]))
  const work = await mkdtemp(join(tmpdir(), "meitheal-planner-weather-"))
  const ha = await startHAWebSocketFixture()
  delete process.env.SUPERVISOR_TOKEN
  process.env.HA_BASE_URL = ha.url
  process.env.HA_TOKEN = "weather-fixture"
  process.env.MEITHEAL_DB_URL = "file:" + join(work, "test.db")
  resetPersistenceForTests()
  try {
    await ensureSchema()
    expect(await getHAConnection()).not.toBeNull()
    const read = (allowed: boolean) => plannerWeather("weather.fixture", timezone, async () => allowed)
    expect(await read(false)).toBeNull()
    expect(ha.serviceCalls).toHaveLength(0)
    expect(await Promise.all([read(true), read(true)])).toEqual([null, null])
    expect(await read(true)).toBeNull()
    expect(ha.serviceCalls).toEqual([{ domain: "weather", service: "get_forecasts", service_data: { type: "daily" } }])
  } finally {
    stopEntitySubscription()
    closeHAConnection()
    await ha.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(work, { recursive: true, force: true })
  }
})

test("Household schedules, countdown and print show the same allowed events at phone width", async ({ page, request, baseURL }) => {
  test.skip(shouldSkipBrowserSpecs(), "Requires a disposable App server")
  const headers = await currentBoardWriteHeaders(request, "household", { origin: new URL(baseURL!).origin })
  const created = await request.post("/api/users/custom", { headers, data: { name: "Casey" } })
  expect(created.status()).toBe(201)
  const longTitle = "Birthday lunch " + "Everyone ".repeat(15).trim()
  for (const title of ["Private appointment", longTitle]) {
    const task = await request.post("/api/tasks", { headers, data: {
      title, task_kind: "calendar_event", start_date: day + "T08:30:00Z", end_date: day + "T09:30:00Z",
    } })
    expect(task.status(), await task.text()).toBe(201)
  }
  await page.goto("/tasks?view=calendar&calView=week&date=" + day + "#calendar")
  await expect(page.locator("#calendar-shell")).toHaveAttribute("data-calendar-ready", "true")
  await page.getByRole("link", { name: "Household calendar" }).click()
  const planner = page.locator("[data-household]")
  await expect(planner.locator(".household-ticket")).toHaveCount(2)
  await planner.locator("summary").click()
  await planner.getByLabel("Hide keywords").fill("Private")
  await planner.getByRole("button", { name: "Save display rules" }).click()
  await expect(planner.locator(".household-ticket")).toHaveCount(1)
  await page.setViewportSize({ width: 320, height: 810 })
  await planner.locator(".household-also").press("Enter")
  const dialog = page.locator("#household-also")
  await expect(dialog.locator("form")).toHaveCSS("opacity", "1")
  await expect(dialog.getByLabel("Casey")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(planner.locator(".household-also")).toBeFocused()
  await page.keyboard.press("Enter")
  await dialog.getByLabel("Casey").check()
  await dialog.getByRole("button", { name: "Save people" }).click()
  await expect(planner.getByRole("columnheader", { name: "Casey" })).toBeVisible()
  await expect(page.locator("#cal-mobile-fab")).toBeHidden()
  await planner.getByRole("link", { name: "Countdown" }).click()
  await expect(planner.locator("[data-countdown]")).toContainText(longTitle)
  await expect(planner.locator(".household-ticket")).toHaveCount(1)
  await expect(planner.locator(".household-ticket")).toContainText("09:30–10:30")
  await page.setViewportSize({ width: 360, height: 810 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  await planner.getByRole("link", { name: "Three days" }).click()
  await expect(planner.locator("tbody tr")).toHaveCount(3)
  await expect(planner.locator("caption")).toContainText("June 8–10")
  await page.getByRole("link", { name: "Next three days" }).click()
  await expect(planner.locator("caption")).toContainText("June 11–13")
  await expect(planner.locator("[data-countdown]")).toContainText("No upcoming event")
  await page.getByRole("link", { name: "Previous three days" }).click()
  await expect(planner.locator("caption")).toContainText("June 8–10")
  await planner.getByRole("link", { name: "Full week" }).click()
  await expect(planner.locator("tbody tr")).toHaveCount(7)
  for (const range of ["week", "month"]) {
    if (range === "month") {
      await page.locator("[data-calendar-nav=view-month]").click()
      await expect(planner.locator("tbody tr")).toHaveCount(30)
    }
    await page.emulateMedia({ media: "print" })
    await expect(planner.getByText(longTitle, { exact: true })).toBeVisible()
    await expect(planner).not.toContainText("Private appointment")
    await expect(planner.locator(".household-options")).toBeHidden()
    expect((await page.pdf({ format: "A4" })).length).toBeGreaterThan(1_000)
    await page.emulateMedia({ media: "screen" })
  }
})
