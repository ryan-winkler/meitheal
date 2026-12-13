import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, test } from "@playwright/test"
import { expectVisibleFocusRing } from "../helpers/focus-ring"
import { launchPinBrowser, startCoreFixture } from "../scripts/task-pins-fixture"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal browser fixture")

test("Dashboard Focus Queue selects open work before applying its row limit", async ({ page, request }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const ids: string[] = []
  try {
    for (let index = 0; index < 15; index++) {
      const task = await request.post("/api/tasks", { headers, data: { title: `Closed inspection ${index}`, priority: 1 } })
      expect(task.status()).toBe(201)
      const { id } = await task.json()
      ids.push(id)
      const closed = await request.put(`/api/tasks/${id}`, { headers, data: { status: "complete" } })
      expect(closed.ok(), await closed.text()).toBe(true)
    }
    const task = await request.post("/api/tasks", { headers, data: { title: "Open inspection", status: "pending", priority: 3 } })
    expect(task.status()).toBe(201)
    const { id } = await task.json()
    ids.push(id)
    await page.goto("/")
    const queue = page.locator("#my-open-list")
    await expect(queue.locator(`[data-id="${id}"]`)).toContainText("Open inspection")
    await expect(queue.getByText(/Closed inspection/)).toHaveCount(0)
    await expect(page.locator("#my-open-count")).toHaveText("1 open task")
    await expect(page.locator("#dashboard-stat-open-count")).toHaveText("1")
  } finally {
    for (const id of ids) await request.delete(`/api/tasks/${id}`, { headers, data: {} })
  }
})

test("Dashboard ticket links keep keyboard focus in the originating Board widget through refresh", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meitheal-dashboard-links-"))
  const fixture = startCoreFixture(directory)
  fixture.stdout?.resume()
  fixture.stderr?.resume()
  let browser
  try {
    const [{ port, configuredPath }] = await once(fixture, "message", { signal: AbortSignal.timeout(10_000) })
    const origin = "https://127.0.0.1:" + port
    const app = origin + configuredPath
    browser = await launchPinBrowser(directory)
    const context = await browser.newContext({
      ignoreHTTPSErrors: true, serviceWorkers: "block", reducedMotion: "reduce",
      viewport: { width: 1500, height: 900 },
    })
    await context.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    const headers = await currentBoardWriteHeaders(context.request, "household", { origin, "sec-fetch-site": "same-origin" }, app)
    const created = await context.request.post(app + "/api/boards", { headers, data: { name: "Home repairs" } })
    expect(created.status(), await created.text()).toBe(201)
    const board = (await created.json()).id
    const scoped = await currentBoardWriteHeaders(context.request, board, { origin, "sec-fetch-site": "same-origin" }, app)
    const title = "Replace the broken handle on the kitchen window"
    const response = await context.request.post(app + "/api/tasks", {
      headers: scoped, data: { title, is_promoted: true, status: "active" },
    })
    expect(response.status(), await response.text()).toBe(201)
    const task = await response.json()
    // The local HTTP server’s default Origin blocks assets from this HTTPS ingress.
    await context.setExtraHTTPHeaders({})
    const page = await context.newPage()
    const dashboard = app + "/?board_id=" + board + "#dashboard-open"
    await page.addInitScript(() => localStorage.setItem("meitheal-dashboard-user-filter", "__unassigned__"))
    await page.goto(dashboard)
    await page.waitForFunction(() => typeof window.openTaskDetail === "function")
    const favorite = page.locator("#dashboard-favorites").getByRole("link", { name: new RegExp(title) })
    const queue = page.locator("#my-open-list").getByRole("link", { name: new RegExp(title) })
    const filter = page.locator("#my-open-user-filter")
    await expect(filter.locator('option[value="__unassigned__"]')).toHaveCount(1)
    await expect(filter).toHaveValue("all")
    const details = page.locator("#td-title")
    const href = configuredPath + "/tickets/" + task.ticket_key + "?board_id=" + board
    for (const link of [favorite, queue]) await expect(link).toHaveAttribute("href", href)
    expect(await favorite.getAttribute("id")).not.toBe(await queue.getAttribute("id"))

    const trigger = () => page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { dataOnly: true } }))
    })
    const refresh = async () => {
      const previous = await queue.elementHandle()
      await trigger()
      await expect.poll(() => previous!.evaluate(node => !node.isConnected)).toBe(true)
    }
    // Replace both lists while the opening link is detached during the first import.
    await page.route(/\/task-modal-controller\.[^/]+\.js$/, async route => {
      await refresh()
      await route.continue()
    }, { times: 1 })
    for (const link of [favorite, queue]) {
      await link.focus()
      await page.keyboard.press("Shift+Tab")
      await page.keyboard.press("Tab")
      await expectVisibleFocusRing(link)
      await expect(link).toBeFocused()
      await page.keyboard.press("Enter")
      await expect(details).toHaveValue(title)
      await refresh()
      await expect(link).not.toBeFocused()
      await page.keyboard.press("Escape")
      await expect(page).toHaveURL(dashboard)
      // Native fragment restoration can blur the row after popstate.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await expect(link).toBeFocused()
      await refresh()
      await expect(link).toBeFocused()
    }

    // Favorites can refresh even when the open queue is unavailable.
    const isRefresh = (url: URL) => url.searchParams.has("dashboardQueueRefresh")
    const oldFavorite = await favorite.elementHandle()
    await page.route(isRefresh, async route => {
      const response = await route.fetch()
      const body = (await response.text()).replace('id="my-open-list"', 'id="unavailable"')
      await route.fulfill({ response, body })
    }, { times: 1 })
    await favorite.focus()
    await trigger()
    await expect(page.locator("#my-open-empty")).toContainText("Couldn’t refresh")
    expect(await oldFavorite!.evaluate(el => el.isConnected)).toBe(false)
    await expect(favorite).toBeFocused()

    // A person who moved on while the request was in flight keeps focus.
    await page.route(isRefresh, async route => {
      await filter.focus()
      await route.continue()
    }, { times: 1 })
    await refresh()
    await expect(filter).toBeFocused()

    // A saved filter may take effect after a row already has focus.
    await queue.focus()
    await filter.evaluate(el => {
      const select = el as HTMLSelectElement
      select.add(new Option("Another person", "other"))
      select.value = "other"
      select.dispatchEvent(new Event("change"))
    })
    await expect(queue).toBeHidden()
    expect(await page.evaluate(() => {
      const key = "meitheal-dashboard-user-filter"
      return [localStorage.getItem(key), localStorage.getItem(key + ":" + document.body.dataset.workAuthority)]
    })).toEqual(["__unassigned__", "other"])
    await expect(filter).toBeFocused()
    await filter.selectOption("all")

    const tab = context.waitForEvent("page")
    await queue.click({ modifiers: ["Control"] })
    const ticket = await tab
    await expect(ticket.locator("#td-title")).toHaveValue(title)
    await ticket.close()
    await expect(page.locator("#task-detail-overlay")).toBeHidden()

    await page.setViewportSize({ width: 375, height: 812 })
    await page.locator("#kanban-link").press("Tab")
    await expect(queue).toBeFocused()
    expect(await queue.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
    await queue.press("Enter")
    await expect(details).toHaveValue(title)
    await page.locator("#td-toggle-done").click()
    await expect(queue).toHaveCount(0)
    await page.getByRole("button", { name: "Close detail" }).click()
    await expect(filter).toBeFocused()

    // Both card views must send the duplicate request to the selected Board.
    await page.setViewportSize({ width: 1500, height: 900 })
    for (const list of ["#task-list", "#kanban-board"]) {
      if (list === "#kanban-board") await page.goto(app + "/tasks?board_id=" + board + "&view=kanban")
      const card = page.locator(list + ' .kanban-card[data-id="' + task.id + '"]')
      await card.hover()
      const duplicate = page.waitForResponse(r => r.url() === app + "/api/tasks/" + task.id + "/duplicate")
      await card.locator(".card-dup-btn").click()
      const result = await duplicate
      expect(result.ok()).toBe(true)
      expect(result.request().headers()["x-meitheal-board-id"]).toBe(board)
      const copy = await result.json()
      await expect(page.locator(list + ' .kanban-card[data-id="' + copy.id + '"]')).toBeVisible()
    }
  } finally {
    await browser?.close()
    if (fixture.exitCode === null && fixture.signalCode === null) {
      const closed = once(fixture, "exit")
      fixture.kill()
      await closed
    }
    await rm(directory, { recursive: true, force: true })
  }
})
