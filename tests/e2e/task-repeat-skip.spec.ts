import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test as base } from "@playwright/test"
import { upcomingRepeatDays } from "../../apps/web/src/domains/tasks/repeat-preview"
import { parseRRule } from "../../apps/web/src/domains/tasks/recurrence"
import { TaskRepository } from "../../apps/web/src/domains/tasks/persistence/task-repository"
import { GET, POST } from "../../apps/web/src/pages/api/tasks/[id]/repeat"
import { NamedBoardRepository } from "../../apps/web/src/domains/tasks/persistence/named-board-repository"
import { currentBoardScope, fixturePrincipal } from "../helpers/current-board-scope"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { integrationRoute } from "../helpers/ordinary-integration-fixture"
import { ensureSchema, getPersistenceClient, resetPersistenceForTests } from "../helpers/persistence-fixture"

type Database = ReturnType<typeof getPersistenceClient>
const test = base.extend<{ db: Database }>({
  db: async ({}, use) => {
    const previous = process.env.MEITHEAL_DB_URL
    const work = await mkdtemp(join(tmpdir(), "meitheal-skip-"))
    process.env.MEITHEAL_DB_URL = `file:${join(work, "tasks.db")}`
    resetPersistenceForTests()
    try {
      await ensureSchema()
      await use(getPersistenceClient())
    } finally {
      resetPersistenceForTests()
      if (previous === undefined) delete process.env.MEITHEAL_DB_URL
      else process.env.MEITHEAL_DB_URL = previous
      await rm(work, { recursive: true, force: true })
    }
  },
})

async function seed(db: Database, rule = "FREQ=WEEKLY;COUNT=3") {
  await db.execute({
    sql: `INSERT INTO tasks (id, title, due_date, recurrence_rule, request_id, idempotency_key, created_at, updated_at)
          VALUES ('bins', 'Bins', '2031-03-19', ?, 'bins', 'bins', 1, 1)`,
    args: [rule],
  })
  return new TaskRepository(db, await currentBoardScope(db))
}

function repeat(body?: unknown, id = "bins") {
  return integrationRoute(ctx => (body ? POST : GET)({ ...ctx, params: { id } }), `/api/tasks/${id}/repeat`, body, body ? "POST" : "GET")
}

test("weekly exception consumes one slot across a clock change, with no extra completion", async ({ db }) => {
  const repo = await seed(db)
  const preview = await repeat()
  expect(preview.status).toBe(200)
  const { version, dates, finite } = await preview.json()
  expect(dates).toEqual(["2031-03-26", "2031-04-02"])
  expect(finite).toBe(true)
  const change = { version, day: dates[0], action: "skip" }
  expect((await repeat({ ...change, day: "2031-03-27" })).status).toBe(409)
  expect((await repeat({ ...change, board_id: "household" })).status).toBe(400)
  const results = await Promise.all([repeat(change), repeat(change)])
  expect(results.map(r => r.status).sort()).toEqual([200, 409])
  expect(await (await repeat()).json()).toMatchObject({ skipped: "2031-03-26", canUndo: true })
  const completed = await repo.updateTask("bins", { status: "complete" })
  expect(completed).toMatchObject({ ok: true, successor: { dueDate: "2031-04-02", rule: "FREQ=WEEKLY;COUNT=1" } })
  expect((await db.execute("SELECT due_date FROM tasks ORDER BY due_date")).rows.map(r => r.due_date)).toEqual(["2031-03-19", "2031-04-02"])
  const last = completed.ok && completed.successor!.id
  expect(last).toBeTruthy()
  await repo.updateTask(String(last), { status: "complete" })
  expect((await db.execute("SELECT id FROM tasks")).rows).toHaveLength(2)
  const undo = await (await repeat()).json()
  expect(undo).toMatchObject({ consumed: true, skipped: "2031-03-26" })
  const command = { action: "undo", day: undo.skipped, version: undo.version }
  expect((await repeat(command)).status).toBe(200)
  expect((await repeat(command)).status).toBe(409)
  const restored = await db.execute("SELECT recurrence_rule FROM tasks WHERE due_date = '2031-03-26'")
  expect(restored.rows).toHaveLength(1)
  expect(restored.rows[0]?.recurrence_rule).toBeNull()
})

test("a later exception travels to the next task and stops at an inclusive end date", async ({ db }) => {
  const repo = await seed(db, "FREQ=WEEKLY;UNTIL=20310402")
  const { version } = await (await repeat()).json()
  const day = "2031-04-02"
  expect((await repeat({ action: "skip", version, day })).status).toBe(200)
  const completed = await repo.updateTask("bins", { status: "complete" })
  if (!completed.ok || !completed.successor) throw new Error("Missing second week")
  const second = completed.successor.id
  const next = await (await repeat(undefined, second)).json()
  expect(next).toMatchObject({ skipped: day, canUndo: true, dates: [day] })
  expect((await repeat({ action: "undo", version: next.version, day }, second)).status).toBe(200)
  const again = await (await repeat(undefined, second)).json()
  expect(again.skipped).toBeNull()
  expect((await repeat({ action: "skip", version: again.version, day }, second)).status).toBe(200)
  await repo.updateTask(second, { status: "complete" })
  expect((await db.execute("SELECT id FROM tasks")).rows).toHaveLength(2)
})

test("skip rejects changed schedules, rolling tasks, routine instances and imports", async ({ db }) => {
  const repo = await seed(db)
  const { version } = await (await repeat()).json()
  const command = { action: "skip", day: "2031-03-26", version }
  await repo.updateTask("bins", { title: "Green bins" })
  expect((await repeat(command)).status).toBe(409)
  const current = await (await repeat()).json()
  expect((await repeat({ ...command, version: current.version })).status).toBe(200)
  await repo.updateTask("bins", { recurrence_anchor: "completion_date" })
  expect((await repeat()).status).toBe(409)
  expect((await db.execute("SELECT * FROM task_repeat_skips")).rows).toHaveLength(0)
  await db.execute("UPDATE tasks SET recurrence_anchor='due_date', task_kind='routine_instance' WHERE id='bins'")
  expect((await repeat()).status).toBe(409)
  await db.execute("UPDATE tasks SET task_kind='standard_action', calendar_sync_state='synced' WHERE id='bins'")
  expect((await repeat()).status).toBe(409)
})

test("losing edit access invalidates a loaded preview and a pending undo", async ({ db }) => {
  await seed(db)
  const boards = new NamedBoardRepository(db)
  const owner = fixturePrincipal()
  const member = fixturePrincipal("editor", false)
  const role = (role: "member" | "viewer") => boards.updateMember(owner, "household", "editor",
    { role, denyCompletion: true, denyDeletion: true }, ["editor"])
  expect(await role("member")).toMatchObject({ result: "saved" })
  const repo = new TaskRepository(db, await currentBoardScope(db, "household", member))
  const preview = await repo.previewRepeat("bins")
  if (!preview) throw new Error("Missing preview")
  const day = "2031-03-26"
  const saved = await repo.changeRepeatSkip("bins", { version: preview.version, day, action: "skip" })
  if (!saved) throw new Error("Missing saved exception")
  expect(await role("viewer")).toMatchObject({ result: "saved" })
  await expect(repo.previewRepeat("bins")).rejects.toThrow()
  await expect(repo.changeRepeatSkip("bins", { version: saved.version, day, action: "undo" })).rejects.toThrow()
  expect((await db.execute("SELECT skip_day FROM task_repeat_skips")).rows[0]?.skip_day).toBe(day)
  expect((await db.execute("SELECT id FROM tasks")).rows).toHaveLength(1)
})

test("preview is bounded, preserves month ends and ignores past dates without resetting the count", () => {
  const preview = (raw: string, start: string, today: string) => upcomingRepeatDays(parseRRule(raw)!, start, today)
  expect(preview("FREQ=MONTHLY;BYDAY=-1FR;COUNT=3", "2031-01-31", "2030-12-01")).toEqual(["2031-02-28", "2031-03-28"])
  expect(preview("FREQ=YEARLY;BYMONTHDAY=29;BYMONTH=2;COUNT=5", "2032-02-29", "2034-02-28")).toEqual(["2035-02-28", "2036-02-29"])
  expect(preview("FREQ=DAILY;COUNT=365", "2020-01-01", "2031-03-25")).toEqual([])
  expect(preview("FREQ=DAILY", "2020-01-01", "2031-03-25")).toHaveLength(12)
})

test("preview, skip and undo on a phone keep the ticket ready to edit", async ({ request, page }) => {
  test.skip(!process.env.E2E_BASE_URL, "Requires a disposable App server")
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const created = await request.post("/api/tasks", { headers, data: {
    title: "Check the recycling", due_date: "2031-03-19", recurrence_rule: "FREQ=WEEKLY;COUNT=3",
  } })
  expect(created.status()).toBe(201)
  const { ticket_key, id } = await created.json()
  try {
    await page.setViewportSize({ width: 360, height: 800 })
    await page.goto("/tickets/" + ticket_key)
    const panel = page.locator("#td-repeat-dates")
    const toggle = panel.locator("summary")
    const day = panel.getByLabel("Repeat date")
    await expect(toggle).toBeVisible()
    await toggle.focus()
    await page.keyboard.press("Enter")
    await expect(day).toHaveValue("2031-03-26")
    await expect(panel).toContainText("Skipping counts toward the limit")
    await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await panel.getByRole("button", { name: "Skip date" }).click()
    await expect(panel.getByRole("button", { name: "Undo skip" })).toBeVisible()
    await page.reload()
    await toggle.click()
    await panel.getByRole("button", { name: "Undo skip" }).click()
    await expect(day).toBeEnabled()
    await expect(day.locator("option")).toHaveCount(2)
    const update = page.waitForResponse(r => r.url().endsWith("/api/tasks/" + id) && r.request().method() === "PUT")
    await page.locator("#td-recurrence-anchor").selectOption("completion_date")
    expect((await update).ok()).toBe(true)
    await expect(panel).toBeHidden()
  } finally {
    await request.delete("/api/tasks/" + id, { headers })
  }
})
