import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { expect, test } from "@playwright/test"

import { calendarToday } from "../../apps/web/src/lib/date"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { launchPinBrowser, startCoreFixture } from "../scripts/task-pins-fixture"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires disposable HTTPS ingress and SQLite")

test("Today distinguishes an empty Board from an unavailable read and retries the same Work bookmark", async () => {
  const work = await mkdtemp(join(tmpdir(), "meitheal-today-recovery-"))
  const child = startCoreFixture(work)
  child.stdout?.resume()
  child.stderr?.resume()
  let browser
  try {
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    const origin = `https://127.0.0.1:${info.port}`
    const app = origin + info.configuredPath
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: {}, serviceWorkers: "block" })
    await context.addCookies([{ name: "feedback-fixture", value: "admin", url: origin }])
    const page = await context.newPage()
    const headers = await currentBoardWriteHeaders(context.request, "household", { origin, "sec-fetch-site": "same-origin" }, app)
    const created = await context.request.post(app + "/api/boards", { headers, data: { name: "Workshop" } })
    expect(created.status(), await created.text()).toBe(201)
    const { id } = await created.json()
    const scoped = await currentBoardWriteHeaders(context.request, id, { origin, "sec-fetch-site": "same-origin" }, app)
    const area = await context.request.post(app + "/api/areas", { headers: scoped, data: { name: "Kitchen" } })
    expect(area.status(), await area.text()).toBe(201)
    const areaId = (await area.json()).id
    const params = new URLSearchParams({ board_id: id, area_id: areaId, search: "worktop", sort: "priority-asc", unscheduledPage: "1" })
    const today = app + "/today?" + params
    const bookmark = today + "#today-work"
    expect((await page.goto(bookmark))?.status()).toBe(200)
    await expect(page.getByText("Nothing due today", { exact: true })).toBeVisible()
    const title = "Measure the worktop"
    const task = await context.request.post(app + "/api/tasks", {
      headers: scoped, data: { title, area_id: areaId, due_date: calendarToday("Europe/Dublin") },
    })
    expect(task.status(), await task.text()).toBe(201)
    const taskId = (await task.json()).id
    await page.evaluate(id => history.replaceState({
      ...history.state,
      meithealTodayBatch: { url: location.href, action: "complete", ids: [id], saved: 1, attempted: 2 },
    }, ""), taskId)
    const lostAccess = await context.newPage()
    const db = new DatabaseSync(join(work, "pins.db"))
    try {
      db.exec("PRAGMA busy_timeout=3000")
      db.exec("ALTER TABLE tasks RENAME TO fixture_tasks_unavailable")
      const unavailable = await page.reload()
      expect(unavailable?.status()).toBe(503)
      expect(unavailable?.headers()["cache-control"]).toContain("no-store")
      expect(unavailable?.headers()["cache-control"]).toContain("private")
      await expect(page.locator("#today-overview").getByRole("button", { name: "Retry" })).toBeVisible()
      await expect(page.locator("#quick-add-input")).toBeVisible()
      await expect(page.locator("#today-work").getByRole("status").filter({ hasText: "couldn’t load" })).toBeVisible()
      await expect(page.locator("[data-today-count], [data-today-archive], #daily-stats, #today-signal-summary, [data-today-due-empty], #today-filter-bar, .today-completed-tasks")).toHaveCount(0)
      for (const section of ["focus", "triage"]) {
        await expect(page.locator(`#today-${section} a[href="#today-work"]`)).toBeVisible()
      }
      const repeat = page.waitForResponse(response => response.request().isNavigationRequest())
      await page.locator("#today-work [data-today-refresh]").press("Enter")
      expect((await repeat).status()).toBe(503)
      await expect(page).toHaveURL(bookmark)
      await expect(page.locator("#today-work [data-today-refresh]")).toBeVisible()
      expect(await page.evaluate(() => history.state.meithealTodayBatch?.ids)).toEqual([taskId])
      expect((await lostAccess.goto(bookmark))?.status()).toBe(503)
      for (const url of [today, today + "&todayRefresh=1", app + "/api/tasks/today-counts?board_id=" + id]) {
        const response = await context.request.get(url, {
          headers: url === today ? { ...scoped, "x-meitheal-refresh": "1" } : scoped,
        })
        expect(response.status()).toBe(503)
        expect(response.headers()["content-type"]).toContain("json")
      }
    } finally {
      db.exec("ALTER TABLE fixture_tasks_unavailable RENAME TO tasks")
      db.close()
    }
    const recovered = page.waitForResponse(response => response.request().isNavigationRequest())
    await page.locator("#today-work").getByRole("button", { name: "Retry", exact: true }).press("Enter")
    expect((await recovered).status()).toBe(200)
    await expect(page).toHaveURL(bookmark)
    await expect(page.locator("#today-due-list").getByText(title, { exact: true })).toBeVisible()
    await expect(page.locator("#today-work [data-today-refresh]")).toHaveCount(0)
    await expect(page.locator("#today-search")).toHaveValue("worktop")
    await expect(page.locator("#today-due-list .tli__batch-cb:checked")).toHaveAttribute("data-id", taskId)
    await context.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    const denied = lostAccess.waitForResponse(response => response.request().isNavigationRequest())
    await lostAccess.locator("#today-work [data-today-refresh]").press("Enter")
    expect((await denied).status()).toBe(404)
    await expect(lostAccess.locator("body")).not.toContainText(title)
  } finally {
    await browser?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit")
      child.kill()
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
})
