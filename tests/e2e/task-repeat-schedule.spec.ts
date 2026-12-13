import { expect, test, type Page } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

test.skip(!process.env.E2E_BASE_URL, "Requires a disposable App server")
test.use({ reducedMotion: "reduce", serviceWorkers: "block" })

async function submitTask(page: Page) {
  // Today can reload as soon as the form receives the reply. Read it first.
  let task: { id: string, ticket_key: string } | undefined
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    const response = await route.fetch()
    if (response.status() === 201) task = await response.json()
    await route.fulfill({ response })
  })
  const response = page.waitForResponse(r => r.url().endsWith("/api/tasks") && r.request().method() === "POST")
  // Wait for Today's refresh before navigating to the ticket.
  await Promise.all([page.waitForEvent("load"), page.locator("#submit-new-task-btn").click()])
  expect((await response).status()).toBe(201)
  await page.unroute("**/api/tasks")
  expect(task).toMatchObject({ id: expect.any(String), ticket_key: expect.any(String) })
  return task!
}

test("choose the repeat date at creation and change it on the ticket", async ({ page }) => {
  await page.goto("/today")
  await page.getByRole("button", { name: "New Task", exact: true }).click()
  await page.locator("#new-task-title-input").fill("Replace the filter")
  const basis = page.locator("#nt-recurrence-anchor")
  await expect(basis).toBeHidden()
  await page.locator("#new-task-recurrence").selectOption("FREQ=DAILY")
  await expect(basis).toHaveValue("due_date")
  await basis.selectOption("completion_date")
  const { ticket_key, id } = await submitTask(page)
  await page.goto("/tickets/" + ticket_key)
  const anchor = page.locator("#td-recurrence-anchor")
  await expect(anchor).toBeEnabled()
  await expect(anchor).toHaveValue("completion_date")
  const saved = () => page.waitForResponse(r => r.url().endsWith("/api/tasks/" + id) && r.request().method() === "PUT")
  const change = saved()
  await anchor.selectOption("due_date")
  expect((await change).ok()).toBe(true)
  await page.reload()
  await expect(anchor).toHaveValue("due_date")
  const remove = saved()
  await page.locator("#td-recurrence").selectOption("")
  expect((await remove).ok()).toBe(true)
  await expect(anchor).toBeHidden()
})

test("custom repeats fit a small phone in portrait and landscape", async ({ page }) => {
  await page.goto("/today")
  await page.getByRole("button", { name: "New Task", exact: true }).click()
  const repeat = page.locator("#new-task-recurrence")
  await repeat.selectOption("__custom__")
  await page.locator("#cr-freq").selectOption("DAILY")
  await page.locator("#cr-ends-after").check()
  await page.locator("#cr-count").fill("9999")
  await page.locator("#cr-count").press("Tab")
  const panel = page.locator(".custom-recurrence-body")
  for (const [width, height] of [[320, 568], [568, 320], [390, 844]] as const) {
    await page.setViewportSize({ width, height })
    await expect(page.locator("#cr-done-btn")).toBeInViewport({ ratio: 1 })
    await expect(page.locator("#cr-close-btn")).toBeInViewport({ ratio: 1 })
    await expect.poll(() => panel.evaluate(body => body.scrollWidth - body.clientWidth)).toBeLessThanOrEqual(1)
    await page.locator("#cr-count").scrollIntoViewIfNeeded()
    await expect(page.locator(".cr-after-suffix")).toBeInViewport({ ratio: 1 })
  }
  await page.locator("#cr-done-btn").click()
  await expect(repeat).toHaveValue("FREQ=DAILY;COUNT=9999")
  await repeat.selectOption("__custom__")
  await expect(page.locator("#cr-count")).toHaveValue("9999")
  await page.locator("#cr-interval").fill("2")
  await page.locator("#cr-done-btn").click()
  await expect(repeat).toHaveValue("FREQ=DAILY;INTERVAL=2;COUNT=9999")
  await expect(page.locator("#nt-recurrence-anchor")).toBeVisible()
})

test("failed repeat changes retain the saved schedule and never offer an unsaved date choice", async ({ page }) => {
  await page.goto("/today")
  await page.getByRole("button", { name: "New Task", exact: true }).click()
  await page.locator("#new-task-title-input").fill("Wash the windows")
  const { ticket_key, id } = await submitTask(page)
  const ticket = "/tickets/" + ticket_key
  const path = "/api/tasks/" + id
  const repeat = page.locator("#td-recurrence")
  const anchor = page.locator("#td-recurrence-anchor")
  await page.goto(ticket)
  const reject = async (value: string) => {
    const endpoint = "**" + path
    await page.route(endpoint, r => r.request().method() === "PUT"
      ? r.fulfill({ status: 503, json: { error: "Try again" } })
      : r.continue())
    const rejected = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PUT" && r.status() === 503)
    await repeat.selectOption(value)
    await rejected
    await page.unroute(endpoint)
    await expect(repeat).toBeEnabled()
  }
  await reject("FREQ=DAILY")
  await expect(repeat).toHaveValue("")
  await expect(anchor).toBeHidden()
  await repeat.selectOption("FREQ=DAILY")
  await expect(anchor).toBeEnabled()
  await reject("")
  await expect(repeat).toHaveValue("FREQ=DAILY")
  await expect(anchor).toHaveValue("due_date")
  for (const owner of ["routine", "calendar", null]) {
    const taskDetail = (url: URL) => [path, "/api/tasks/" + ticket_key].includes(url.pathname)
    await page.route(taskDetail, async r => {
      const result = await r.fetch()
      const task = await result.json()
      await r.fulfill({ response: result, json: {
        ...task, task_kind: "calendar_event", calendar_sync_state: "synced", recurrence_owner: owner,
        start_date: "2031-02-17", due_date: "2031-02-18", end_date: "2031-02-19",
      } })
    })
    await page.reload()
    await expect(repeat).toHaveValue("FREQ=DAILY")
    if (owner) {
      await expect(page.locator("#td-recurrence-desc")).toBeVisible()
      await expect(repeat).toBeDisabled()
      await expect(anchor).toBeHidden()
    } else {
      await expect(anchor).toBeEnabled()
      await expect(repeat.locator('option[value="FREQ=WEEKLY;BYDAY=MO"]')).toHaveCount(1)
    }
    // Finish any parallel detail read before reloading with a different owner.
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("editing a count in February keeps the saved month and weekday pattern", async ({ request, page }) => {
  for (const pattern of ["FREQ=MONTHLY;BYMONTHDAY=31", "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "FREQ=MONTHLY;BYDAY=-1MO"]) {
    const headers = await currentBoardWriteHeaders(request, "household", {})
    const created = await request.post("/api/tasks", { headers, data: {
      title: "Check the month end", due_date: "2031-02-28", recurrence_rule: pattern + ";COUNT=3",
    } })
    expect(created.status()).toBe(201)
    const { ticket_key, id } = await created.json()
    try {
      await page.goto("/tickets/" + ticket_key)
      const repeat = page.locator("#td-recurrence")
      await expect(repeat).toHaveValue(pattern + ";COUNT=3")
      await repeat.selectOption("__custom__")
      await page.locator("#cr-count").fill("1")
      await expect(page.locator("#cr-preview")).toContainText("last occurrence")
      const write = page.waitForResponse(r => r.url().endsWith("/api/tasks/" + id) && r.request().method() === "PUT")
      await page.locator("#cr-done-btn").click()
      expect((await write).ok()).toBe(true)
      await expect(repeat).toHaveValue(pattern + ";COUNT=1")
      const persisted = await request.get("/api/tasks/" + id, { headers })
      expect(persisted.status()).toBe(200)
      expect((await persisted.json()).recurrence_rule).toBe(pattern + ";COUNT=1")
    } finally {
      await request.delete("/api/tasks/" + id, { headers })
    }
  }
})

test("history navigation cancels a custom rule before another ticket can receive it", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const create = async (title: string) => {
    const response = await request.post("/api/tasks", { headers, data: { title } })
    expect(response.status()).toBe(201)
    return response.json()
  }
  const first = await create("First schedule")
  const second = await create("Second schedule")
  const writes: string[] = []
  page.on("request", r => {
    if (r.method() === "PUT" && r.url().includes("/api/tasks/")) writes.push(new URL(r.url()).pathname)
  })
  try {
    await page.goto("/tickets/" + first.ticket_key)
    const repeat = page.locator("#td-recurrence")
    await expect(page.locator("#td-title")).toHaveValue("First schedule")
    await expect(repeat).toBeEnabled()
    await page.evaluate(key => {
      history.pushState(history.state, "", "/tickets/" + key + "?board_id=household")
      dispatchEvent(new Event("meitheal:ticket-history"))
    }, second.ticket_key)
    await expect(page.locator("#td-title")).toHaveValue("Second schedule")
    await expect(repeat).toBeEnabled()
    await repeat.selectOption("__custom__")
    const dialog = page.locator("#custom-recurrence-overlay")
    await expect(dialog).toBeVisible()
    await page.locator("#cr-interval").fill("3")
    await page.goBack()
    await expect(page.locator("#td-title")).toHaveValue("First schedule")
    await expect(dialog).toBeHidden()
    await expect(repeat).toHaveValue("")
    expect(writes).toEqual([])
  } finally {
    for (const task of [first, second]) await request.delete("/api/tasks/" + task.id, { headers })
  }
})
