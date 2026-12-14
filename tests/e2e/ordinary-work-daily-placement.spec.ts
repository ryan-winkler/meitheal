import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { ensureSchema, getPersistenceClient, resetPersistenceForTests } from "../helpers/persistence-fixture"
import { currentBoardScope, fixturePrincipal } from "../helpers/current-board-scope"
import { HierarchyRepository } from "../../apps/web/src/domains/tasks/persistence/hierarchy-repository"
import { NamedBoardRepository } from "../../apps/web/src/domains/tasks/persistence/named-board-repository"
import { TaskRepository } from "../../apps/web/src/domains/tasks/persistence/task-repository"
import { prepareTaskCreation } from "../../apps/web/src/domains/tasks/task-creation-service"
import { getTodayTaskRows, getTodayTaskCounts } from "../../apps/web/src/lib/task-queries"
import { calendarToday, shiftCalendarDay } from "../../apps/web/src/lib/date"
import { changeBoardGrants } from "../../apps/web/src/domains/tasks/persistence/board-grant-fence"

let directory: string, previousUrl: string | undefined
test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "meitheal-daily-placement-"))
  previousUrl = process.env.MEITHEAL_DB_URL
  process.env.MEITHEAL_DB_URL = `file:${join(directory, "work.db")}`
  await ensureSchema()
})
test.afterEach(async () => {
  resetPersistenceForTests()
  if (previousUrl === undefined) delete process.env.MEITHEAL_DB_URL; else process.env.MEITHEAL_DB_URL = previousUrl
  await rm(directory, { recursive: true, force: true })
})
for (const encoding of ["legacy", "scoped"] as const) {
  test(`daily read context includes project-only Area work and unfiled Projects without changing Board-wide reads: ${encoding}`, async () => {
    const db = getPersistenceClient(), owner = fixturePrincipal(), created = await new NamedBoardRepository(db).create(owner, "Daily Work")
    if (created.status !== "committed") throw new Error("Board creation failed")
    const board = encoding === "legacy" ? "household" : created.result.id
    const scope = await currentBoardScope(db, board, owner), hierarchy = new HierarchyRepository(db, scope), repo = new TaskRepository(db, scope)
    const areaA = crypto.randomUUID(), areaB = crypto.randomUUID(), projectA = crypto.randomUUID(), unfiledProject = crypto.randomUUID()
    await hierarchy.createArea({ id: areaA, name: "Kitchen" }); await hierarchy.createArea({ id: areaB, name: "Garden" })
    expect(await hierarchy.createProject({ id: projectA, title: "Kitchen Project", area_id: areaA })).toBe(true)
    expect(await hierarchy.createProject({ id: unfiledProject, title: "Unfiled Project" })).toBe(true)
    const today = calendarToday("UTC"), due = shiftCalendarDay(today, -1)
    const add = async (title: string, placement: { area_id?: string, project_id?: string } = {}, complete = false) => {
      const prepared = await prepareTaskCreation(repo, { title, due_date: due, ...placement, status: complete ? "complete" : "pending" }, { useDefaultAssignee: false })
      if (!prepared.ok) throw new Error(prepared.error)
      const result = await repo.createWorkCommand(prepared.task)
      if (!result.ok) throw new Error(result.errorCode)
      expect((await repo.updateTask(result.task.id, { is_promoted: 1 })).ok).toBe(true)
      return result.task.id
    }
    const directA = await add("Direct Area", { area_id: areaA }), projectOnly = await add("Project only Area", { project_id: projectA })
    const completeA = await add("Project complete today", { project_id: projectA }, true)
    await add("Other Area", { area_id: areaB }); await add("Other complete today", { area_id: areaB }, true)
    const unfiled = await add("Unfiled Project", { project_id: unfiledProject }); await add("Unfiled standalone")
    // Explicitly retain a project-only normalized tuple for the effective parent
    // Area predicate, rather than relying on direct area placement.
    expect((await repo.updateTask(projectOnly, { area_id: null })).ok).toBe(true)
    for (const [placement, openIds, completeIds, total] of [
      [{ areaId: areaA }, [directA, projectOnly], [completeA], 3],
      [{ projectId: projectA }, [projectOnly], [completeA], 2],
      [{ areaId: areaA, projectId: projectA }, [projectOnly], [completeA], 2],
      [{ areaId: null, projectId: unfiledProject }, [unfiled], [], 1],
    ] as const) {
      const ids = (rows: Array<{ id: string }>) => rows.map(row => row.id).sort()
      expect(ids(await repo.getOpenTasks(50, placement))).toEqual([...openIds].sort())
      expect(ids(await repo.getPromotedTasks(50, placement))).toEqual([...openIds].sort())
      expect((await repo.getRecentTasks(50, placement))).toHaveLength(total)
      expect(await repo.getStatusCounts(placement)).toMatchObject({ total, open: openIds.length, completed: completeIds.length })
      expect(await repo.getOverdueCount(today, "UTC", placement)).toBe(openIds.length)
      expect(ids(await repo.getTasksInRange(due, today, "UTC", placement))).toEqual([...openIds].sort())
      const daily = await getTodayTaskRows(today, true, "UTC", new Date(), scope, placement)
      expect(ids(daily.tasks)).toEqual([...openIds].sort())
      expect(daily.completedTodayCount).toBe(completeIds.length)
      expect(ids(daily.completedTasks)).toEqual([...completeIds].sort())
      const badge = await getTodayTaskCounts(new Date(), "UTC", true, scope, placement)
      expect(badge.completedToday).toBe(completeIds.length)
      expect(badge.remaining).toBe(openIds.length)
      expect(ids(badge.completedTasks ?? [])).toEqual([...completeIds].sort())
    }
    expect(await repo.getStatusCounts()).toMatchObject({ total: 7, open: 5, completed: 2 })
    expect(await repo.getOverdueCount(today, "UTC")).toBe(5)
    expect((await getTodayTaskRows(today, true, "UTC", new Date(), scope)).tasks).toHaveLength(5)
    expect(await repo.archiveCompletedForDay(today, "UTC", { projectId: projectA })).toBe(1)
    expect((await repo.findById(completeA))?.status).toBe("archived")
    expect((await repo.findAll({})).tasks.filter(task => task.status === "complete")).toHaveLength(1)
    expect(await repo.archiveCompletedForDay(today, "UTC", { projectId: projectA })).toBe(0)
    await changeBoardGrants(db, owner, async tx => {
      await tx.execute({ sql: "INSERT INTO organization_access_policies(scope,scope_id,board_id,audience,selected_users,revision) VALUES('group',?,?,'nobody','[]',1)", args: [areaA, board] })
      return { next: true }
    })
    const current = await currentBoardScope(db, board, owner), restricted = new TaskRepository(db, current)
    expect(await restricted.getStatusCounts({ areaId: areaA })).toMatchObject({ total: 0, open: 0, completed: 0 })
    expect(await restricted.getOpenTasks(50, { projectId: projectA })).toEqual([])
    expect((await getTodayTaskRows(today, true, "UTC", new Date(), current, { areaId: areaA })).completedTodayCount).toBe(0)
  })
}

for (const kind of ["household", "named"] as const) {
  test(`Today counts planned work once in its visible Board and placement: ${kind}`, async () => {
    const db = getPersistenceClient()
    const owner = fixturePrincipal()
    const created = await new NamedBoardRepository(db).create(owner, "Renovation")
    if (created.status !== "committed") throw new Error("Board creation failed")
    const board = kind === "household" ? "household" : created.result.id
    const scope = await currentBoardScope(db, board, owner)
    const hierarchy = new HierarchyRepository(db, scope)
    const repo = new TaskRepository(db, scope)
    const area = crypto.randomUUID()
    const project = crypto.randomUUID()
    await hierarchy.createArea({ id: area, name: "Study" })
    expect(await hierarchy.createProject({ id: project, area_id: area, title: "Shelves" })).toBe(true)
    const date = "2031-07-01"
    const now = new Date(date + "T12:00:00Z")
    const zone = "Europe/Dublin"
    const block = { start: "2031-06-30T22:45:00.000Z", end: "2031-06-30T23:15:00.000Z" }
    const add = async (title: string, options: {
      due?: string, promoted?: boolean, outside?: boolean, end?: string, start?: string,
    } = {}) => {
      const prepared = await prepareTaskCreation(repo, {
        title, project_id: options.outside ? null : project, due_date: options.due ?? null,
      }, { useDefaultAssignee: false })
      if (!prepared.ok) throw new Error(prepared.error)
      const createdTask = await repo.createWorkCommand(prepared.task)
      if (!createdTask.ok) throw new Error(createdTask.errorCode)
      // Seed historical values directly so malformed pairs exercise the reader too.
      await db.execute({
        sql: "UPDATE tasks SET time_block_start = ?, time_block_end = ?, is_promoted = ? WHERE id = ?",
        args: [options.start ?? block.start, options.end ?? block.end, Number(Boolean(options.promoted)), createdTask.task.id],
      })
    }
    await add("No deadline")
    await add("Due later", { due: "2031-07-04" })
    await add("Due today", { due: date })
    await add("Overdue", { due: "2031-06-29" })
    await add("Promoted", { promoted: true, due: date })
    await add("Outside Project", { outside: true })
    await add("Ends at midnight", { end: "2031-06-30T23:00:00.000Z" })
    await add("Tomorrow", { start: "2031-07-02T09:00:00.000Z", end: "2031-07-02T10:00:00.000Z" })
    await add("Invalid interval", { end: "not a time" })

    for (const placement of [{ areaId: area }, { projectId: project }]) {
      const daily = await getTodayTaskRows(date, false, zone, now, scope, placement)
      expect(daily.tasks.map(task => task.title).sort()).toEqual(["Due later", "Due today", "No deadline", "Overdue", "Promoted"])
      expect(daily.tasks.every(task => task.plannedToday)).toBe(true)
      expect(daily.tasks.find(task => task.title === "Due later")).toMatchObject({ workBlock: block, due_date: "2031-07-04" })
      expect(daily.openUnscheduledCount).toBe(1)
      const expanded = await getTodayTaskRows(date, true, zone, now, scope, placement)
      expect(expanded.openUnscheduledCount).toBe(1)
      expect(expanded.tasks.filter(task => !task.workBlock).map(task => task.title)).toEqual(["Invalid interval"])
      expect(await getTodayTaskCounts(now, zone, true, scope, placement)).toMatchObject({ dueToday: 1, carriedForward: 1, remaining: 5 })
    }
    expect((await getTodayTaskCounts(now, zone, false, scope)).remaining).toBe(6)
    const other = await currentBoardScope(db, kind === "household" ? created.result.id : "household", owner)
    expect((await getTodayTaskCounts(now, zone, false, other)).remaining).toBe(0)
    await changeBoardGrants(db, owner, async tx => {
      await tx.execute({
        sql: "INSERT INTO organization_access_policies(scope,scope_id,board_id,audience,selected_users,revision) VALUES('project',?,?,'nobody','[]',1)",
        args: [project, board],
      })
      return { next: true }
    })
    const restricted = await currentBoardScope(db, board, owner)
    expect((await getTodayTaskCounts(now, zone, false, restricted)).remaining).toBe(1)
    const visible = await getTodayTaskRows(date, true, zone, now, restricted)
    expect(visible.openUnscheduledCount).toBe(0)
    expect(visible.tasks.map(task => task.title)).toEqual(["Outside Project"])
  })
}
