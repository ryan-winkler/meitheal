import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { mock } from "node:test"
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
import { TaskRepository } from "../../apps/web/src/domains/tasks/persistence/task-repository"
import { TemplateRepository } from "../../apps/web/src/domains/tasks/persistence/template-repository"
import { routinePeriod } from "../../apps/web/src/domains/tasks/routine-period"
import { shiftCalendarDay } from "../../apps/web/src/lib/date"

for (const named of [false, true]) {
  test(`preview isolates check-ins, assignments and active Projects on ${named ? "named" : "Household"} Boards`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "meitheal-preview-"))
    const previous = process.env.MEITHEAL_DB_URL
    process.env.MEITHEAL_DB_URL = `file:${join(directory, "work.db")}`
    try {
      mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-06T12:00:00Z") })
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
      const otherArea = crypto.randomUUID()
      const otherProject = crypto.randomUUID()
      await hierarchy.createArea({ id: otherArea, name: "Garage" })
      await hierarchy.createProject({ id: otherProject, title: "Tools", area_id: otherArea })
      const tasks = new TaskRepository(db, scope)
      expect(await tasks.updateTask(task.taskId, { area_id: otherArea, project_id: otherProject })).toMatchObject({ ok: true })
      expect(await repo.calendarPreview(today, { area: areaId })).toEqual([])
      expect(await repo.calendarPreview(today, { project: projectId })).toEqual([])
      expect(await repo.calendarPreview(today, { area: otherArea, project: otherProject })).toEqual(pending)
      expect(await repo.calendarPreview(tomorrow, { area: areaId, project: projectId })).toMatchObject([{ ticket: null }])
      expect(await tasks.updateTask(task.taskId, { area_id: null, project_id: projectId })).toMatchObject({ ok: true })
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
      mock.timers.reset()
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
