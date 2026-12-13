import { expect, test } from "@playwright/test"
import { calendarToday } from "../../apps/web/src/lib/date"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal browser fixture")
test.use({ serviceWorkers: "block" })

for (const outcome of ["uncertain", "partial", "reminder"] as const) {
  test(`task details disclose shared fields and retain the ${outcome} result without a retry`, async ({ page, request }) => {
    const title = `Check ${outcome} calendar delivery`
    const message = outcome === "reminder" ? "A due reminder already covers" : outcome === "partial" ? "Some calendars may be missing this event" : "won’t retry"
    const headers = await currentBoardWriteHeaders(request, "household", {})
    const created = await request.post("/api/tasks", { headers, data: { title, due_date: calendarToday() } })
    expect(created.status()).toBe(201)
    const { id } = await created.json()
    let receipt = ""
    let sends = 0
    await page.route(url => url.pathname === "/api/tasks/" + id, async route => {
      const response = await route.fetch()
      const detail = await response.json()
      await route.fulfill({ response, json: { ...detail, calendar_push: receipt ? undefined : "minimal", calendar_export: receipt } })
    })
    await page.route("**/api/integrations/calendar/push", async route => {
      sends++
      expect(route.request().postDataJSON()).toEqual({ task_id: id, task_version: expect.any(Number), include_details: false })
      receipt = outcome
      await route.fulfill(outcome === "partial"
        ? { status: 200, json: { status: receipt, ok: false, pushed: 1, skipped: 1, linked: false } }
        : { status: 409, json: { status: receipt, linked: false } })
    })
    try {
      await page.emulateMedia({ reducedMotion: "reduce" })
      await page.setViewportSize({ width: 390, height: 840 })
      await page.goto("/today#today-work")
      const open = page.locator(`#today-due-list .tli[data-id="${id}"]`).getByRole("link", { name: title })
      const push = page.locator("#td-push-calendar-btn")
      const status = page.locator("#td-calendar-status")
      await open.click()
      await expect(status).toContainText("title, dates")
      await expect(status).not.toContainText("notes")
      await push.press("Enter")
      await expect(status).toContainText(message)
      await expect(push).toBeHidden()
      const close = page.getByRole("button", { name: "Close detail" })
      await close.click()
      await page.reload()
      await open.click()
      await expect(status).toContainText(message)
      await expect(push).toBeHidden()
      await close.click()
      receipt = "created"
      await open.click()
      await expect(status).toContainText("Edit or delete it in Home Assistant")
      await expect(push).toBeHidden()
      expect(sends).toBe(1)
    } finally {
      await request.delete(`/api/tasks/${id}`, { headers, data: {} })
    }
  })
}

test.describe("Event dates in Task Details", () => {
  test.use({ timezoneId: "America/New_York" })

  for (const [kind, start, display, end, edited, saved, note] of [
    ["offset", "2026-12-12T14:25:31.123+05:30", "2026-12-12T03:55:31.123", "2026-12-12T15:15:00+05:30",
      "2026-12-12T04:30", "2026-12-12T09:30:00.000Z", "this device"],
    ["floating", "2026-12-12T14:25:31", "2026-12-12T14:25:31", "2026-12-12T15:15",
      "2026-12-12T15:30", "2026-12-12T15:30", "household"],
    ["all day", "2026-03-28", "2026-03-28", "2026-03-29", "2026-03-30", "2026-03-30", "last day"],
  ] as const) {
    test(`editing the ${kind} end preserves the original start`, async ({ page, request }) => {
      const headers = await currentBoardWriteHeaders(request, "household", {})
      const created = await request.post("/api/tasks", { headers, data: {
        title: "Check event dates", task_kind: "calendar_event", start_date: start, end_date: end,
      } })
      expect(created.status(), await created.text()).toBe(201)
      const { id, ticket_key } = await created.json()
      const path = "/api/tasks/" + id
      try {
        await page.goto("/tickets/" + ticket_key)
        const summary = page.locator("details#td-event-schedule:not([open]) > summary")
        await expect(page.locator("#td-start-date")).toHaveValue(display)
        await expect(page.locator("#td-end-date")).toBeEnabled()
        if (await summary.count()) await summary.click()
        await expect(page.locator("#td-event-date-note")).toContainText(note)
        const input = page.locator("#td-end-date")
        const write = page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === "PUT")
        await input.fill(edited)
        await input.blur()
        expect((await write).ok()).toBe(true)
        const updated = await (await request.get(path, { headers })).json()
        expect(updated).toMatchObject({ start_date: start, end_date: saved })
      } finally {
        await request.delete(path, { headers, data: {} })
      }
    })
  }
})
