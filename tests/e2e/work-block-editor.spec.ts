import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"
import { deferred } from "./_helpers"

test("Plan time keeps the Board and deadline, checks time changes and clears one block", async ({ household, page, request }) => {
  const { origin } = household
  const headers = await currentBoardWriteHeaders(request, "household", { origin })
  const created = await request.post("/api/boards", { headers, data: { name: "Workshop", ticketPrefix: "TOOLS" } })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = await created.json()
  const scope = await currentBoardWriteHeaders(request, id, { origin })
  const create = async (title: string) => {
    const reply = await request.post("/api/tasks", { headers: scope, data: { title, due_date: "2027-03-31" } })
    expect(reply.status(), await reply.text()).toBe(201)
    return reply.json()
  }
  const task = await create("Repair the door")
  const other = await create("Another commitment")
  const path = "/api/tasks/" + task.id
  const read = async () => (await request.get(path, { headers: scope })).json()
  const changed = await request.put("/api/tasks/" + other.id, { headers: scope, data: {
    updated_at: other.task_version, time_block_start: "2027-03-29T13:00:00.000Z", time_block_end: "2027-03-29T14:00:00.000Z",
  } })
  expect(changed.status(), await changed.text()).toBe(200)
  await page.goto("/boards/TOOLS")
  await page.locator(`.kanban-card[data-id="${task.id}"] .card-open-btn`).press("Enter")
  const open = page.locator("#td-work-block")
  await expect(open).toBeVisible()
  for (const invalid of ["..", "other/task", "name?board=other", "%2e%2e"]) {
    await open.evaluate((el, id) => el.setAttribute("data-work-block-task", id), invalid)
    await open.press("Enter")
    await expect(page.locator("#work-block-dialog")).toBeHidden()
  }
  await open.evaluate((el, id) => el.setAttribute("data-work-block-task", id), task.id)
  await page.setViewportSize({ width: 320, height: 720 })
  await open.press("Enter")
  const dialog = page.locator("#work-block-dialog")
  const start = dialog.locator("#work-block-start")
  const check = dialog.locator("#work-block-check")
  const save = dialog.locator("#work-block-save")
  await expect(dialog.locator("#work-block-due")).toContainText("2027-03-31")
  await expect(dialog.locator("#work-block-minutes")).toHaveValue("30")
  await expect(dialog.locator("#work-block-zone")).toHaveText("Europe/Dublin")
  await start.fill("2027-03-28T01:30")
  await check.click()
  await expect(dialog).toContainText("This local time does not exist")
  await start.fill("2027-10-31T01:30")
  await check.click()
  await expect(dialog.locator("#work-block-offset option")).toHaveCount(3)
  await start.fill("2027-03-29T14:00")
  await check.click()
  await expect(dialog).toContainText("Another task")
  await expect(dialog).not.toContainText("Another commitment")
  await expect(dialog).toContainText("14:00–14:30")
  await expect(save).toHaveText("Save anyway")
  const form = dialog.locator("#work-block-form")
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(await form.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)")
  for (const field of [start, dialog.locator("#work-block-minutes")]) {
    expect(await field.evaluate(el => getComputedStyle(el).borderTopColor)).not.toBe("rgba(0, 0, 0, 0)")
  }
  expect(await save.evaluate(el => el.clientWidth >= el.parentElement!.clientWidth - 2)).toBe(true)
  await start.fill("2027-03-29T14:10")
  await expect(save).toBeHidden()
  await check.click()
  await save.click()
  await expect(open).toBeFocused()
  await expect(page.locator("#td-work-block-status")).toHaveAttribute("href", /\/boards\/TOOLS\?view=calendar&calView=day&date=2027-03-29#calendar$/)
  const planned = await read()
  expect(planned).toMatchObject({
    due_date: "2027-03-31", time_block_start: "2027-03-29T13:10:00.000Z", time_block_end: "2027-03-29T13:40:00.000Z",
  })
  await open.click()
  await start.fill("2027-03-30T15:00")
  await check.click()
  await expect(save).toBeVisible()
  const edit = await request.put(path, { headers: scope, data: { updated_at: planned.task_version, title: "Repair both doors" } })
  expect(edit.status()).toBe(200)
  await save.click()
  await expect(dialog).toContainText("This task changed")
  await dialog.locator("#work-block-reload").click()
  await expect(dialog.locator("#work-block-task")).toHaveText("Repair both doors")
  await expect(start).toHaveValue("2027-03-30T15:00")
  await check.click()
  await save.click()
  await expect(dialog).toBeHidden()
  expect((await read()).time_block_start).toBe("2027-03-30T14:00:00.000Z")
  // The dialog saw a concurrent title change. Do not silently give stale Inspector fields a new version.
  const conflict = page.locator("#td-write-conflict")
  await expect(conflict).toBeVisible()
  await page.locator("#td-title").fill("Unsaved local edit")
  await page.locator("#td-title").blur()
  await expect(page.locator("#td-title")).toHaveValue("Unsaved local edit")
  expect((await read()).title).toBe("Repair both doors")
  await conflict.getByRole("button").click()
  await expect(page.locator("#td-title")).toHaveValue("Repair both doors")
  await expect(conflict).toBeHidden()
  await open.click()
  await dialog.locator("#work-block-clear").click()
  await expect(dialog).toBeHidden()
  await expect(page.locator("#td-work-block-status")).toBeHidden()
  expect(await read()).toMatchObject({ due_date: "2027-03-31", time_block_start: null, time_block_end: null })
})

test("Today checks the original attempt, reports partial coverage and discards a changed session", async ({ household, page, request }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Dublin" }).format(new Date())
  const created = await request.post("/api/tasks", { headers, data: { title: "Check hinges", due_date: day } })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = await created.json()
  await page.goto("/today")
  const action = page.locator(`[data-work-block-task="${id}"]:visible`).first()
  await action.press("Enter")
  const dialog = page.locator("#work-block-dialog")
  const start = dialog.locator("#work-block-start")
  const check = dialog.locator("#work-block-check")
  const save = dialog.locator("#work-block-save")
  await start.fill(day + "T10:00")
  let arrived!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { arrived = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  await page.route("**/work-block-conflicts", async route => {
    const response = await route.fetch()
    arrived()
    await resume
    await route.fulfill({ response }).catch(() => undefined)
  }, { times: 1 })
  await check.click()
  await started
  await start.fill(day + "T11:00")
  release()
  await expect(save).toBeHidden()
  await page.route("**/work-block-conflicts", async route => {
    const response = await route.fetch()
    const result = await response.json()
    result.coverage.complete = false
    result.coverage.configured = 1
    await route.fulfill({ response, json: result })
  }, { times: 1 })
  await check.click()
  await expect(dialog).toContainText("Some schedules could not be checked")
  await expect(save).toHaveText("Save without a full check")
  await save.press("Enter")
  await expect(page.locator("#today-due-list")).toContainText("Check hinges")
  await expect(page.locator("#today-due-list")).toContainText("11:00–11:30")
  await expect(action).toBeFocused()
  const planned = page.locator("#today-work-blocks-list")
  await expect(planned).not.toContainText("Check hinges")
  await page.locator("#today-due-list .tli__snooze-btn").press("Enter")
  await page.locator('.snooze-option[data-snooze="1"]').press("Enter")
  await expect(planned).toContainText("Check hinges")
  await expect(planned).toContainText("11:00–11:30")
  await expect(page.locator("#today-due-list")).not.toContainText("Check hinges")
  await expect(action).toBeFocused()
  await action.press("Enter")
  await expect(start).toHaveValue(day + "T11:00")
  await start.fill(day + "T12:00")
  await check.click()
  await page.route("**/api/tasks/" + id, async route => {
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    await route.abort()
  }, { times: 1 })
  await save.click()
  await expect(dialog).toContainText("Could not confirm the save")
  await dialog.locator("#work-block-reload").click()
  await expect(dialog.locator("#work-block-current")).toContainText("12:00–12:30")
  await expect(start).toHaveValue(day + "T12:00")
  await expect(planned).toContainText("11:00–11:30")
  await page.keyboard.press("Escape")
  await expect(planned).toContainText("12:00–12:30")
  await expect(planned).not.toContainText("11:00–11:30")
  await expect(action).toBeFocused()
  await action.press("Enter")
  await start.fill(day + "T13:00")
  await check.click()
  await expect(save).toBeVisible()
  let writes = 0
  page.on("request", req => { if (req.method() === "PUT" && req.url().endsWith("/api/tasks/" + id)) writes++ })
  await page.locator('meta[name="meitheal-work-session"]').evaluate(meta => meta.setAttribute("content", "changed"))
  await save.click()
  await expect(dialog).toBeHidden()
  expect(writes).toBe(0)
})

test("an interrupted work block save is checked on reload and viewers only see the time", async ({ household, page, request }) => {
  const { origin } = household
  const headers = await currentBoardWriteHeaders(request, "household", { origin })
  const created = await request.post("/api/boards", { headers, data: { name: "Kitchen", ticketPrefix: "COOK" } })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  const scope = await currentBoardWriteHeaders(request, id, { origin })
  const grant = await request.patch("/api/boards/" + id, { headers: scope, data: {
    action: "member", memberId: "fixture-member-two", role: "viewer",
  } })
  expect(grant.status()).toBe(200)
  const task = await request.post("/api/tasks", { headers: scope, data: { title: "Make soup" } })
  expect(task.status(), await task.text()).toBe(201)
  const path = "/api/tasks/" + (await task.json()).id
  const open = async (title: string) => {
    await page.goto("/boards/COOK")
    await page.locator(".kanban-card .card-open-btn").press("Enter")
    await expect(page.locator("#td-title")).toHaveValue(title)
  }
  await open("Make soup")
  await page.locator("#td-work-block").click()
  const dialog = page.locator("#work-block-dialog")
  const start = dialog.locator("#work-block-start")
  await start.fill("2027-01-03T17:00")
  await dialog.locator("#work-block-check").click()
  let writes = 0
  await page.route("**" + path, async route => {
    if (route.request().method() !== "PUT") return route.continue()
    writes++
    const result = await route.fetch()
    expect(result.status()).toBe(200)
    await route.abort()
  }, { times: 1 })
  await dialog.locator("#work-block-save").click()
  await expect(dialog).toContainText("Could not confirm the save")
  await dialog.locator("#work-block-reload").click()
  await expect(dialog.locator("#work-block-current")).toContainText("17:00–17:30")
  await expect(start).toHaveValue("2027-01-03T17:00")
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  expect(writes).toBe(1)
  await expect(page.locator("#td-work-block-status")).toContainText("17:00–17:30")
  await expect(page.locator("#td-write-conflict")).toBeHidden()
  await page.locator("#td-title").fill("Make tomato soup")
  await page.locator("#td-title").blur()
  await expect.poll(async () => (await (await request.get(path, { headers: scope })).json()).title).toBe("Make tomato soup")
  await household.context.addCookies([{ name: "feedback-fixture", value: "member-two", url: origin }])
  await open("Make tomato soup")
  await expect(page.locator("#td-work-block")).toBeHidden()
  await expect(page.locator("#td-work-block-status")).toContainText("17:00–17:30")
})

for (const when of ["before", "during"]) {
  test(`completing a planned task ${when} the snooze refresh removes it from Today`, async ({ household, page, request }) => {
    const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Dublin" }).format(new Date())
    const created = await request.post("/api/tasks", { headers, data: { title: "Test doorbell", due_date: day } })
    expect(created.status()).toBe(201)
    const { id, task_version } = await created.json()
    const plan = await request.put("/api/tasks/" + id, { headers, data: {
      updated_at: task_version, time_block_start: day + "T10:00:00.000Z", time_block_end: day + "T10:15:00.000Z",
    } })
    expect(plan.status()).toBe(200)
    await page.goto("/today")
    const row = page.locator(`#today-due-list .tli[data-id="${id}"]`)
    const finish = () => row.locator(".tli__checkbox").press("Space")
    const held = deferred<void>()
    const release = deferred<void>()
    if (when === "before") {
      await finish()
      await expect(row).toHaveAttribute("data-status", "complete")
    } else {
      await page.route(url => url.searchParams.has("todayRefresh"), async route => {
        const response = await route.fetch()
        held.resolve()
        await release.promise
        await route.fulfill({ response }).catch(() => undefined)
      }, { times: 1 })
    }
    try {
      await expect(row.locator(".tli__planned")).toHaveCount(1)
      await row.locator(".tli__snooze-btn").press("Enter")
      await page.locator('.snooze-option[data-snooze="1"]').press("Enter")
      if (when === "during") {
        await held.promise
        await finish()
      }
      await expect(row).toHaveCount(0)
    } finally {
      release.resolve()
    }
    await expect(page.locator(`#today-work-blocks-list .tli[data-id="${id}"]`)).toHaveCount(0)
    await expect(page.locator("#today-due-list-count")).toHaveText("0")
    await expect(page.locator("[data-today-due-empty]")).toBeVisible()
    const saved = await (await request.get("/api/tasks/" + id, { headers })).json()
    expect(saved.status).toBe("complete")
    expect(saved.due_date > day).toBe(true)
  })
}
