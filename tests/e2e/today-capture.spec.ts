import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("Today uses the configured new task shortcut instead of a second hardcoded N", async ({ page }) => {
  await page.goto("/today")
  const overlay = page.locator("#new-task-overlay")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => {
    localStorage.setItem("meitheal-keyboard-shortcuts", JSON.stringify({ newTask: "Shift+A" }))
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.keyboard.press("n")
  await expect(overlay).toBeHidden()
  await page.keyboard.press("Shift+A")
  await expect(page.locator("#new-task-title-input")).toBeFocused()
})

test("Today shows a replayed task without replacing the next draft", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  await page.goto("/today")
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  const input = page.locator("#quick-add-input")
  await input.fill("Measure the shelves")
  const due = await page.locator("#page-shell").getAttribute("data-today-day")
  const result = await request.post("/api/tasks", { headers, data: { title: "Collect the boards", due_date: due } })
  expect(result.status()).toBe(201)
  const { id } = await result.json()
  const row = page.locator(`#today-due-list .tli[data-id="${id}"]`)
  await expect(row).toHaveCount(0)
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { dataOnly: true } })))
  await expect(row).toBeVisible()
  await expect(row).toHaveAttribute("draggable", "true")
  await expect(input).toHaveValue("Measure the shelves")
  await expect(input).toBeFocused()
})

test("Today refreshes a partially synced batch once after Board access returns", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  await page.goto("/today")
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  const input = page.locator("#quick-add-input")
  await input.fill("Keep the next draft")
  const due = await page.locator("#page-shell").getAttribute("data-today-day")
  const saved = await request.post("/api/tasks", { headers, data: { title: "Repair the shelf", due_date: due } })
  expect(saved.status()).toBe(201)
  const { id } = await saved.json()
  let reads = 0
  let writes = 0
  page.on("request", req => {
    if (new URL(req.url()).searchParams.has("todayRefresh")) reads++
    if (req.method() === "POST" && req.url().endsWith("/api/tasks")) writes++
  })
  await page.evaluate(() => window.dispatchEvent(new Event("meitheal:ingress-session-expired")))
  const retry = page.getByRole("button", { name: "Retry verification" })
  await expect(retry).toBeVisible()
  await page.evaluate(() => {
    for (let i = 0; i < 2; i++) document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { dataOnly: true } }))
  })
  expect(reads).toBe(0)
  await retry.click()
  await expect(page.locator(`#today-due-list .tli[data-id="${id}"]`)).toBeVisible()
  await expect(input).toHaveValue("Keep the next draft")
  expect(reads).toBe(1)
  expect(writes).toBe(0)
})

test("Evening Review counts replayed tasks and snoozes only the ones still open", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  await page.clock.setFixedTime(await page.evaluate(() => new Date().setHours(19, 0, 0, 0)))
  await page.goto("/today")
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  const banner = page.locator(".evening-review-banner")
  await expect(banner).toHaveCount(0)
  const due = await page.locator("#page-shell").getAttribute("data-today-day")
  async function replay(title: string) {
    const result = await request.post("/api/tasks", { headers, data: { title, due_date: due } })
    expect(result.status()).toBe(201)
    const { id } = await result.json()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { dataOnly: true } })))
    await expect(page.locator(`#today-due-list .tli[data-id="${id}"]`)).toBeVisible()
    return id
  }
  const completed = await replay("Buy paint")
  await expect(banner).toContainText("1 task still open")
  const pending = await replay("Paint shelves")
  await expect(banner).toContainText("2 tasks still open")
  await page.locator(`#today-due-list .tli[data-id="${completed}"] .tli__checkbox`).press("Space")
  await expect(banner).toContainText("1 task still open")
  const writes: string[] = []
  page.on("request", req => {
    if (req.method() === "PUT" && req.postDataJSON()?.due_date) writes.push(req.url().split("/").pop()!)
  })
  await banner.getByRole("button", { name: "Snooze All" }).click()
  await expect(banner).toHaveCount(0)
  expect(writes).toEqual([pending])
})

test("Today replaces a delayed replay snapshot when a task completes", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  await page.goto("/today")
  const due = await page.locator("#page-shell").getAttribute("data-today-day")
  async function create(title: string) {
    const result = await request.post("/api/tasks", { headers, data: { title, due_date: due } })
    expect(result.status()).toBe(201)
    return (await result.json()).id
  }
  const completed = await create("Measure shelves")
  await page.reload()
  const row = page.locator(`#today-due-list .tli[data-id="${completed}"]`)
  await expect(row).toHaveAttribute("draggable", "true")
  const pending = await create("Fit shelves")
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let ready!: () => void
  const snapshot = new Promise<void>(resolve => { ready = resolve })
  await page.route(url => url.searchParams.has("todayRefresh"), async route => {
    const response = await route.fetch()
    ready()
    await hold
    await route.fulfill({ response })
  }, { times: 1 })
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { dataOnly: true } })))
  await snapshot
  try {
    await row.locator(".tli__checkbox").press("Space")
    await expect(page.locator(`#today-due-list .tli[data-id="${pending}"]`)).toBeVisible()
  } finally {
    release()
  }
  await expect(page.locator(`#today-due-list .tli[data-id="${completed}"]:not(.tli--done)`)).toHaveCount(0)
})

test("Today keeps the selected Board and placement and protects the next task during a slow save", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const board = await request.post("/api/boards", { headers, data: { name: "Workshop" } })
  expect(board.status(), await board.text()).toBe(201)
  const boardId = (await board.json()).id
  const scoped = await currentBoardWriteHeaders(request, boardId, { origin: household.origin })
  const area = await request.post("/api/areas", { headers: scoped, data: { name: "Study" } })
  expect(area.status(), await area.text()).toBe(201)
  const areaId = (await area.json()).id
  const project = await request.post("/api/projects", { headers: scoped, data: { title: "Desk", area_id: areaId } })
  expect(project.status(), await project.text()).toBe(201)
  const projectId = (await project.json()).id
  const input = page.locator("#quick-add-input")
  const submit = page.locator('#quick-add-form button[type="submit"]')

  const placements: Record<string, string>[] = [{ area_id: areaId }, { project_id: projectId }]
  for (const placement of placements) {
    const query = new URLSearchParams({ board_id: boardId, ...placement })
    await page.goto("/today?" + query)
    await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
    const title = placement.project_id ? "Measure desk" : "Choose lighting"
    await input.fill(title)
    let posts = 0
    let checks = 0
    let attempt = ""
    let savedId = ""
    await page.route("**/api/tasks", async route => {
      if (route.request().method() !== "POST") return route.continue()
      posts++
      const headers = route.request().headers()
      expect(headers["x-meitheal-board-id"]).toBe(boardId)
      expect(headers["idempotency-key"]).toBeUndefined()
      attempt = headers["x-meitheal-capture-attempt"]!
      expect(attempt).toBeTruthy()
      expect(route.request().postDataJSON()).toMatchObject(placement)
      const saved = await route.fetch()
      expect(saved.status(), await saved.text()).toBe(201)
      savedId = (await saved.json()).id
      await route.fulfill({ status: 201, json: {} })
    })
    await page.route("**/api/tasks?captureReceipt=1", async route => {
      checks++
      expect(route.request().method()).toBe("GET")
      expect(route.request().headers()["x-meitheal-capture-attempt"]).toBe(attempt)
      expect(route.request().headers()["x-meitheal-board-id"]).toBe(boardId)
      await expect(submit).toBeDisabled()
      await input.fill("Assemble the desk")
      await input.press("Enter")
      const receipt = await route.fetch()
      expect((await receipt.json()).id).toBe(savedId)
      await route.fulfill({ response: receipt })
    })
    await input.press("Enter")
    await expect(page.locator("#today-due-list").getByText(title, { exact: true })).toBeVisible()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue("Assemble the desk")
    await expect(submit).toBeEnabled()
    expect(posts).toBe(1)
    expect(checks).toBe(1)
    await page.unroute("**/api/tasks?captureReceipt=1")
    await page.unroute("**/api/tasks")
  }
})

for (const surface of ["Dashboard", "Quick Add"] as const) {
  test(surface + " confirms a lost reply on the original Board without another write", async ({ page }) => {
    await page.goto("/?view=dashboard")
    const dialog = surface === "Quick Add"
    if (dialog) {
      await page.evaluate(() => localStorage.setItem("meitheal-workspace-v1:" + document.documentElement.dataset.workspaceScope, JSON.stringify({ capture: "quick" })))
      await page.locator("#dashboard-bar-new-task").click()
    }
    const input = page.locator(dialog ? "#workspace-quick-title" : "#quick-title")
    await input.fill("Fit the shelves")
    let writes = 0
    let ticket = ""
    await page.route("**/api/tasks", async route => {
      if (route.request().method() !== "POST") return route.continue()
      writes++
      const saved = await route.fetch()
      expect(saved.status()).toBe(201)
      ticket = (await saved.json()).ticket_key
      await route.abort()
    })
    let checks = 0
    await page.route("**/api/tasks?captureReceipt=1", async route => {
      checks++
      // Quick Add can navigate as soon as the receipt reaches the browser.
      const receipt = await route.fetch()
      expect(receipt.status()).toBe(200)
      expect((await receipt.json()).ticket_key).toBe(ticket)
      expect(receipt.headers()["cache-control"]).toContain("no-store")
      await route.fulfill({ response: receipt })
    })
    await input.press("Enter")
    if (dialog) await expect(input).toHaveCount(0)
    else await expect(page.locator("#dashboard-capture-result a")).toContainText(ticket)
    expect(checks).toBe(1)
    expect(writes).toBe(1)
  })
}

for (const change of ["actor", "board", "cache policy"] as const) {
  test("Dashboard withholds a late receipt after a change of " + change, async ({ page }) => {
    await page.goto("/?view=dashboard")
    const input = page.locator("#quick-title")
    const submit = page.locator('#quick-add-form button[type="submit"]')
    await input.fill("Measure the shelves")
    let checks = 0
    await page.route("**/api/tasks", route => route.fulfill({ status: 201, json: {} }), { times: 1 })
    await page.route("**/api/tasks?captureReceipt=1", async route => {
      checks++
      if (change !== "cache policy") {
        await page.locator('meta[name="meitheal-work-' + change + '"]').evaluate(el => el.setAttribute("content", "changed"))
      }
      await route.fulfill({
        headers: { "cache-control": change === "cache policy" ? "private" : "private, no-store" },
        json: { id: "original", ticket_key: "MTH-1", task_kind: "standard_action" },
      })
    })
    await input.press("Enter")
    await expect(page.getByText("Could not confirm the save. Check the Board before trying again.", { exact: true })).toBeVisible()
    await expect(submit).toBeEnabled()
    await expect(input).toHaveValue("Measure the shelves")
    await expect(page.locator("#dashboard-capture-result a")).toHaveCount(0)
    expect(checks).toBe(1)
  })
}

test("Irish Quick Add shows usable examples with and without smart parsing", async ({ household, page }) => {
  await page.context().addCookies([{ name: "meitheal-locale", value: "ga", url: household.origin }])
  await page.setViewportSize({ width: 320, height: 660 })
  await page.goto("/?view=dashboard")
  await page.evaluate(() => localStorage.setItem("meitheal-workspace-v1:" + document.documentElement.dataset.workspaceScope, JSON.stringify({ capture: "quick" })))
  await page.locator("#dashboard-bar-new-task").click()
  const modal = page.locator("#workspace-quick-add")
  const toggle = modal.getByRole("button", { name: "Samplaí le cur leis go tapa" })
  const help = modal.getByRole("dialog", { name: "Samplaí le cur leis go tapa" })
  const input = modal.getByRole("textbox")
  await input.fill("Glaoigh ar an bhfiaclóir 2031-07-14 !!")
  await expect(modal.locator("[data-quick-add-preview]")).toHaveText("Spriocdháta 2031-07-14 · P1")
  await input.clear()
  await toggle.click()
  await expect(help.getByText("Dátaí", { exact: true })).toBeVisible()
  expect(await help.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true)
  await page.keyboard.press("Escape")
  await page.evaluate(() => { window.__featureFlags = { ...window.__featureFlags, nlp_parser: false } })
  await toggle.click()
  await expect(help).toContainText("Tá parsáil chliste múchta")
  await expect(help.getByText("Dátaí", { exact: true })).toBeHidden()
  await expect(help.getByRole("button", { name: /tomorrow/ })).toHaveCount(0)
  await help.getByRole("button", { name: /shopping: 2x bainne/ }).click()
  await expect(input).toHaveValue("shopping: 2x bainne, uibheacha, arán")
  await modal.locator("[data-quick-add-full]").click()
  await expect(page.locator("#nt-shopping-items-list > li")).toHaveCount(3)
})
