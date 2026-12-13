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
