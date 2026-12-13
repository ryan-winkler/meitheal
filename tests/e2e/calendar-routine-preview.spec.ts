import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, test } from "@playwright/test"
import { currentBoardScope, fixturePrincipal } from "../helpers/current-board-scope"
import { ensureSchema, getPersistenceClient, resetPersistenceForTests } from "../helpers/persistence-fixture"
import { launchPinBrowser, startCoreFixture } from "../scripts/task-pins-fixture"
import { changeBoardGrants } from "../../apps/web/src/domains/tasks/persistence/board-grant-fence"
import { HierarchyRepository } from "../../apps/web/src/domains/tasks/persistence/hierarchy-repository"
import { NamedBoardRepository } from "../../apps/web/src/domains/tasks/persistence/named-board-repository"
import { TemplateRepository } from "../../apps/web/src/domains/tasks/persistence/template-repository"
import { nextRoutineDue, routinePeriod } from "../../apps/web/src/domains/tasks/routine-period"
import { shiftCalendarDay } from "../../apps/web/src/lib/date"

test("upcoming dates use the household day, including short months, selected days and end limits", () => {
  const friday = "2026-03-06"
  expect(nextRoutineDue("daily", friday, friday, 0, null)).toBe(friday)
  expect(nextRoutineDue("FREQ=DAILY;INTERVAL=2", friday, friday, 1, "complete")).toBe("2026-03-08")
  expect(nextRoutineDue("weekly", "2026-03-02", friday, 0, null)).toBe("2026-03-09")
  expect(nextRoutineDue("FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8;BYMINUTE=15", friday + "T08:15",
    "2026-03-08", 1, "open")).toBe("2026-03-09T08:15")
  expect(nextRoutineDue("FREQ=MONTHLY;BYMONTHDAY=31", "2028-01-31", "2028-01-31", 1, "complete")).toBe("2028-02-29")
  expect(nextRoutineDue("FREQ=MONTHLY;BYDAY=-1FR", "2026-03-27", friday, 0, null)).toBe("2026-03-27")
  expect(nextRoutineDue("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "2027-02-28", "2027-03-01", 0, null)).toBe("2028-02-29")
  const limited = "FREQ=DAILY;COUNT=1"
  expect(nextRoutineDue(limited, friday, friday, 1, "open")).toBe(friday)
  expect(nextRoutineDue(limited, friday, friday, 1, "complete")).toBeNull()
  expect(nextRoutineDue("daily", friday, friday, 1, "closed")).toBe("2026-03-07")
  expect(nextRoutineDue(limited, friday, friday, 1, null)).toBeNull()
  expect(nextRoutineDue("FREQ=DAILY;UNTIL=20260306", friday, friday, 0, null)).toBe(friday)
  expect(nextRoutineDue("FREQ=DAILY;UNTIL=20260306", friday, friday, 1, "complete")).toBeNull()
})

for (const named of [false, true]) {
  test(`preview isolates check-ins, assignments and active Projects on ${named ? "named" : "Household"} Boards`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "meitheal-preview-"))
    const previous = process.env.MEITHEAL_DB_URL
    process.env.MEITHEAL_DB_URL = `file:${join(directory, "work.db")}`
    try {
      await ensureSchema()
      const db = getPersistenceClient()
      const owner = fixturePrincipal()
      const boards = new NamedBoardRepository(db)
      const created = await boards.create(owner, "Workshop")
      if (created.status !== "committed") throw new Error("Missing Board")
      const board = named ? created.result.id : "household"
      const other = named ? "household" : created.result.id
      const child = fixturePrincipal("child", false)
      await boards.updateMember(owner, board, child.id, { role: "member", denyCompletion: true, denyDeletion: true }, [child.id])
      const scope = await currentBoardScope(db, board, owner)
      const repo = new TemplateRepository(db, scope)
      const hierarchy = new HierarchyRepository(db, scope)
      const restricted = new TemplateRepository(db, await currentBoardScope(db, board, child))
      const projectId = crypto.randomUUID()
      const areaId = crypto.randomUUID()
      await hierarchy.createArea({ id: areaId, name: "Kitchen" })
      await hierarchy.createProject({ id: projectId, title: "Cooking", area_id: areaId })
      const id = crypto.randomUUID()
      await repo.create({ id, name: "Lunch", templateJson: '{"title":"Make lunch"}', icon: "check", position: 0,
        isRoutine: true, cadence: "FREQ=DAILY;COUNT=2", projectId })
      const today = routinePeriod("daily")
      const tomorrow = shiftCalendarDay(today, 1)
      const initial = [{ name: "Lunch", period: today, nextDue: today, ticket: null, checkIn: "pending" }]
      expect(await repo.calendarPreview(today)).toEqual(initial)
      expect(await restricted.calendarPreview(today, { area: areaId, project: projectId })).toEqual(initial)
      expect(await repo.calendarPreview(today, { project: "other" })).toEqual([])
      expect(await repo.calendarPreview(today, { area: "default" })).toEqual([])
      expect(await repo.calendarPreview(today, { search: "DINNER" })).toEqual([])
      expect(await new TemplateRepository(db, await currentBoardScope(db, other, owner)).calendarPreview(today)).toEqual([])
      expect((await db.execute("SELECT id FROM tasks")).rows).toHaveLength(0)
      const task = await repo.instantiateRoutineTask(id)
      const pending = await repo.calendarPreview(today)
      expect(pending).toMatchObject([{ ticket: expect.stringMatching(/-\d+$/), checkIn: "pending" }])
      await expect(restricted.completeRoutine(id)).rejects.toMatchObject({ errorCode: "denied" })
      await db.execute({ sql: "UPDATE tasks SET status = 'archived' WHERE id = ?", args: [task.taskId] })
      expect(await repo.calendarPreview(today)).toMatchObject([{ checkIn: "closed", nextDue: tomorrow }])
      await db.execute({ sql: "UPDATE tasks SET status = 'pending' WHERE id = ?", args: [task.taskId] })
      await repo.completeRoutine(id)
      await repo.completeRoutine(id)
      await db.execute({ sql: "UPDATE tasks SET assigned_to = ? WHERE id = ?", args: [child.id, task.taskId] })
      expect(await repo.calendarPreview(today, { user: owner.id })).toEqual([])
      expect(await repo.calendarPreview(today, { user: child.id })).toEqual([{ ...pending[0], checkIn: "complete", nextDue: tomorrow }])
      expect(await repo.calendarPreview(tomorrow)).toEqual([{ ...initial[0], period: tomorrow, nextDue: tomorrow }])
      await repo.update(id, { cadence: "FREQ=DAILY;COUNT=1", name: "Lunch revised" })
      expect(await repo.calendarPreview(today)).toMatchObject([{ name: "Lunch revised", checkIn: "complete", nextDue: null }])
      expect(await repo.calendarPreview(tomorrow)).toEqual([])
      await hierarchy.updateProject(projectId, { status: "completed" })
      expect(await repo.calendarPreview(today)).toEqual([])
      await hierarchy.updateProject(projectId, { status: "active" })
      await changeBoardGrants(db, owner, async tx => {
        await tx.execute("INSERT INTO organization_access_policies(scope,scope_id,board_id,audience,selected_users,revision) VALUES ('feature','routines','','selected','[\"owner\"]',1)")
        return { next: true }
      })
      const denied = new TemplateRepository(db, await currentBoardScope(db, board, child))
      expect(await denied.calendarPreview(today)).toEqual([])
      expect((await db.execute("SELECT id FROM tasks")).rows).toHaveLength(1)
    } finally {
      resetPersistenceForTests()
      if (previous === undefined) delete process.env.MEITHEAL_DB_URL
      else process.env.MEITHEAL_DB_URL = previous
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test("Calendar preview is read-only through ingress, refresh and restart", async () => {
  test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the built App and authenticated Core fixture")
  const work = await mkdtemp(join(tmpdir(), "meitheal-routine-preview-"))
  let child = startCoreFixture(work)
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit", { signal: AbortSignal.timeout(3_000) })
      child.kill("SIGKILL")
      await exited
    }
  }
  let browser
  const db = new DatabaseSync(join(work, "pins.db"))
  try {
    child.stdout?.resume()
    child.stderr?.resume()
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    const origin = `https://127.0.0.1:${info.port}`
    const prefix: string = info.configuredPath
    const route = origin + prefix + "/boards/household?view=calendar&calView=day"
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ extraHTTPHeaders: {}, viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: "block" })
    await context.addCookies([{ name: "feedback-fixture", value: "admin", url: origin }])
    const page = await context.newPage()
    expect((await page.goto(route))?.status()).toBe(200)
    db.exec(`INSERT INTO task_templates(id,name,template_json,is_routine,cadence,created_at,updated_at)
      VALUES ('window','Open window','{"title":"Open window"}',1,'daily',1,1)`)
    await page.reload()
    const panel = page.locator("details.routine-preview")
    const row = panel.locator("li").filter({ hasText: "Open window" })
    await expect(panel).toBeVisible()
    await expect(row).toBeHidden()
    await panel.locator("summary").tap()
    await expect(row).toContainText("Pending")
    await expect(row).toContainText("None")
    await expect(row.locator("time")).toHaveCount(2)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.reload()
    await expect(panel).toBeVisible()
    await page.goto(route + "&calendarRefresh=1")
    await expect(panel).toBeVisible()
    await stop()
    child = startCoreFixture(work, false, info.port)
    child.stdout?.resume()
    child.stderr?.resume()
    await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    await page.goto(route)
    await panel.locator("summary").focus()
    await page.keyboard.press("Enter")
    await expect(row).toBeVisible()
    expect(db.prepare("SELECT id FROM tasks WHERE source_template_id = 'window'").all()).toEqual([])
    await page.goto(origin + prefix + "/today")
    await page.goto(route)
    await panel.locator("summary").tap()
    await expect(row.locator("a")).toHaveAttribute("href", prefix + "/tickets/MTH-1?view=calendar")
    const calendarUrl = page.url()
    await row.locator("a").tap()
    await expect(page.locator("#task-detail-overlay.active #td-title")).toHaveValue("Open window")
    await page.keyboard.press("Escape")
    await expect(page).toHaveURL(calendarUrl)
    await expect(row.locator("a")).toBeFocused()
    await context.addCookies([{ name: "meitheal-locale", value: "ga", url: origin }])
    await page.reload()
    await expect(panel.locator("summary")).toContainText("Réamhamharc ar ghnáthaimh")
  } finally {
    db.close()
    await browser?.close()
    await stop()
    await rm(work, { recursive: true, force: true })
  }
})
