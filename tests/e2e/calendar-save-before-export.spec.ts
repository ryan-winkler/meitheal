import { expect, test } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { deferred } from "./_helpers"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal browser fixture")
test.use({ serviceWorkers: "block", timezoneId: "America/New_York", reducedMotion: "reduce" })

for (const [kind, due, display, edited, saved, note, failure] of [
  ["offset", "2026-12-12T14:25:31.123+05:30", "2026-12-12T03:55:31.123", "2026-12-12T04:30", "2026-12-12T09:30:00.000Z", "this device", 0],
  ["floating", "2026-12-12T14:25:31", "2026-12-12T14:25:31", "2026-12-12T15:30", "2026-12-12T15:30", "household", 0],
  ["conflicting", "2026-12-12", "2026-12-12", "2026-12-13", "2026-12-12", "", 409],
  ["rejected", "2026-12-12", "2026-12-12", "2026-12-13", "2026-12-12", "", 400],
] as const) {
  test("Create event waits for a saved deadline when the edit is " + kind, async ({ page, request }) => {
    const headers = await currentBoardWriteHeaders(request, "household", {})
    const created = await request.post("/api/tasks", { headers, data: { title: "Check deadline " + kind, due_date: due } })
    expect(created.status(), await created.text()).toBe(201)
    const { id, ticket_key } = await created.json()
    const path = "/api/tasks/" + id
    const release = deferred<void>()
    const sends: unknown[] = []
    await page.route(url => url.pathname === path || url.pathname === "/api/tasks/" + ticket_key, async route => {
      if (route.request().method() === "PUT") {
        await release.promise
        if (failure) return route.fulfill({ status: failure, json: { error: "Save failed" } })
        return route.continue()
      }
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), calendar_push: "minimal" } })
    })
    await page.route("**/api/integrations/calendar/push", async route => {
      sends.push(route.request().postDataJSON())
      await route.fulfill({ json: { status: "created" } })
    })
    try {
      await page.goto("/tickets/" + ticket_key)
      const input = page.locator("#td-due-date")
      const push = page.locator("#td-push-calendar-btn")
      await expect(input).toHaveValue(display)
      await expect(input).toBeEnabled()
      await expect(push).toBeVisible()
      if (note) await expect(page.locator("#td-due-note")).toContainText(note)
      const dueField = page.getByRole("textbox", { name: "Due", exact: true })
      if (kind === "floating") {
        await dueField.fill("not a date")
        await push.click()
        await expect(dueField).toHaveAttribute("aria-invalid", "true")
        await expect(page.getByText("Save your changes or reload the task", { exact: false })).toBeVisible()
        expect(sends).toHaveLength(0)
      }
      const write = page.waitForRequest(req => req.method() === "PUT" && new URL(req.url()).pathname === path, { timeout: 5000 })
      await dueField.fill(edited)
      await dueField.press("Enter")
      await write
      await push.click()
      await expect(push).toBeDisabled()
      expect(sends).toHaveLength(0)
      release.resolve()
      if (failure) {
        await expect(page.getByText("Save your changes or reload the task", { exact: false })).toBeVisible()
        await expect(push).toBeEnabled()
        await push.press("Enter")
        await expect(push).toBeEnabled()
        expect(sends).toHaveLength(0)
      } else {
        await expect(page.locator("#td-calendar-status")).toContainText("Event created")
      }
      const updated = await (await request.get(path, { headers })).json()
      expect(updated.due_date).toBe(saved)
      if (!failure) expect(sends).toEqual([{ task_id: id, task_version: updated.task_version, include_details: false }])
    } finally {
      release.resolve()
      await request.delete(path, { headers, data: {} })
    }
  })
}

test("An invalid Event end cannot export the previous saved window", async ({ page, request }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const created = await request.post("/api/tasks", { headers, data: {
    title: "Check event order", task_kind: "calendar_event", start_date: "2026-12-12T12:00", end_date: "2026-12-12T14:00",
  } })
  expect(created.status(), await created.text()).toBe(201)
  const { id, ticket_key } = await created.json()
  let sends = 0
  await page.route(url => [id, ticket_key].some(key => url.pathname === "/api/tasks/" + key), async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), calendar_push: "minimal" } })
  })
  await page.route("**/api/integrations/calendar/push", async route => {
    sends++
    await route.fulfill({ json: { status: "created" } })
  })
  try {
    await page.goto("/tickets/" + ticket_key)
    const end = page.locator("#td-end-date")
    await expect(end).toHaveValue("2026-12-12T14:00")
    await expect(end).toBeEnabled()
    await end.fill("2026-12-12T11:00")
    await end.blur()
    await expect(page.locator("#td-event-date-error")).toBeVisible()
    await page.locator("#td-push-calendar-btn").click()
    await expect(page.getByText("Save your changes or reload the task", { exact: false })).toBeVisible()
    expect(sends).toBe(0)
  } finally {
    await request.delete("/api/tasks/" + id, { headers, data: {} })
  }
})

test("New Task updates the export choice when the open date picker sets or clears the deadline", async ({ page }) => {
  await page.goto("/today")
  await page.locator("#today-bar-new-task").click()
  await page.evaluate(() => {
    Object.assign((window as Window & { mSettings: Record<string, unknown> }).mSettings, {
      calendar_new_export: "minimal", calendar_manual_push_enabled: true,
    })
  })
  const exportChoice = page.locator("#new-task-push-calendar")
  const picker = page.locator("#nt-due-date-picker")
  const more = page.locator("#nt-options")
  if (!await more.evaluate((el: HTMLDetailsElement) => el.open)) await more.locator("summary").click()
  const clear = picker.getByRole("button", { name: "Clear date" })
  if (await clear.isVisible()) await clear.click()
  await expect(exportChoice).toBeHidden()
  const input = picker.locator(".idp-text-input")
  await input.fill("2031-02-17")
  await input.press("Enter")
  await expect(exportChoice).toBeVisible()
  await exportChoice.check()
  await clear.click()
  await expect(exportChoice).toBeHidden()
  await expect(exportChoice).not.toBeChecked()
})

test("a date-only Event end covers the full day after a timed start changes", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const created = await request.post("/api/tasks", { headers, data: {
    title: "Mixed calendar window", task_kind: "calendar_event", start_date: "2031-02-17T08:00", end_date: "2031-02-17",
  } })
  expect(created.status()).toBe(201)
  const { id, ticket_key } = await created.json()
  const path = "/api/tasks/" + id
  try {
    await page.goto("/tickets/" + ticket_key)
    await expect(page.locator("#td-end-date")).toHaveValue("2031-02-17")
    const start = page.locator("#td-start-date")
    await expect(start).toBeEnabled()
    const saved = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PUT")
    await start.fill("2031-02-17T10:00")
    await start.blur()
    expect((await saved).ok()).toBe(true)
    const result = await request.get(path, { headers })
    expect(await result.json()).toMatchObject({ start_date: "2031-02-17T10:00", end_date: "2031-02-17" })
  } finally {
    await request.delete(path, { headers })
  }
})

test("a new deadline refreshes reminder coverage and a reverted repeat edit leaves export available", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const created = await request.post("/api/tasks", { headers, data: {
    title: "Check reminder date", due_date: "2031-02-17",
  } })
  expect(created.status()).toBe(201)
  const { id, ticket_key } = await created.json()
  const path = "/api/tasks/" + id
  let sends = 0
  await page.route(url => [path, "/api/tasks/" + ticket_key].includes(url.pathname), async route => {
    if (route.request().method() === "PUT") {
      if (route.request().postDataJSON().recurrence_rule) return route.fulfill({ status: 503, json: { error: "Retry" } })
      return route.continue()
    }
    const response = await route.fetch()
    const task = await response.json()
    const info = task.due_date === "2031-02-17" ? { calendar_export: "reminder" } : { calendar_push: "minimal" }
    await route.fulfill({ response, json: { ...task, ...info } })
  })
  await page.route("**/api/integrations/calendar/push", async route => {
    sends++
    await route.fulfill({ json: { status: "created" } })
  })
  try {
    await page.goto("/tickets/" + ticket_key)
    const status = page.locator("#td-calendar-status")
    const push = page.locator("#td-push-calendar-btn")
    await expect(status).toContainText("A due reminder already covers")
    const due = page.getByRole("textbox", { name: "Due", exact: true })
    await due.fill("2031-02-18")
    await due.press("Enter")
    await expect(push).toBeVisible()
    const repeat = page.locator("#td-recurrence")
    await repeat.selectOption("FREQ=DAILY")
    await expect(repeat).toHaveValue("")
    await push.click()
    await expect(status).toContainText("Event created")
    expect(sends).toBe(1)
  } finally {
    await page.unrouteAll({ behavior: "wait" })
    await request.delete(path, { headers })
  }
})

test("details export waits for checklist recovery and rejects a location changed during a save", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const created = await request.post("/api/tasks", { headers, data: {
    title: "Meet the team", due_date: "2031-02-17", checklists: JSON.stringify([{ id: "pack", text: "Pack the kit", done: false }]),
    start_date: "2031-02-17", end_date: "2031-02-17",
  } })
  expect(created.status()).toBe(201)
  const { id, ticket_key } = await created.json()
  const path = "/api/tasks/" + id
  const release = deferred<void>()
  let reject = true
  let sends = 0
  await page.route(url => [path, "/api/tasks/" + ticket_key].includes(url.pathname), async route => {
    if (route.request().method() === "PUT") {
      const fields = route.request().postDataJSON()
      if (reject && fields.checklists) {
        reject = false
        return route.fulfill({ status: 503, json: { error: "Try again" } })
      }
      if (fields.start_date) await release.promise
      return route.continue()
    }
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), calendar_push: "details" } })
  })
  await page.route("**/api/integrations/calendar/push", async route => {
    sends++
    await route.fulfill({ json: { status: "created" } })
  })
  try {
    await page.goto("/tickets/" + ticket_key)
    const push = page.locator("#td-push-calendar-btn")
    const retry = page.getByRole("button", { name: "Retry checklist save" })
    await page.getByRole("checkbox", { name: "Pack the kit" }).check()
    await expect(retry).toBeVisible()
    await push.click()
    await expect(page.getByText("Save your changes or reload the task", { exact: false })).toBeVisible()
    expect(sends).toBe(0)
    const saved = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PUT")
    await retry.click()
    expect((await saved).ok()).toBe(true)
    await expect(retry).toBeHidden()
    const write = page.waitForRequest(r => r.url().endsWith(path) && r.method() === "PUT")
    const end = page.locator("#td-end-date")
    await end.fill("2031-02-18")
    await end.blur()
    await write
    await push.click()
    await expect(push).toBeDisabled()
    const location = page.locator("#td-event-location")
    await location.fill("Library")
    release.resolve()
    await expect(push).toBeEnabled()
    expect(sends).toBe(0)
    const changed = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PUT")
    await location.blur()
    expect((await changed).ok()).toBe(true)
    await push.click()
    await expect(page.locator("#td-calendar-status")).toContainText("Event created")
    expect(sends).toBe(1)
  } finally {
    release.resolve()
    await page.unrouteAll({ behavior: "wait" })
    await request.delete(path, { headers })
  }
})
