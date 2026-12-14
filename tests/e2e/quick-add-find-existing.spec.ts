import { expect, type Page } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"
import { deferred } from "./_helpers"

async function startDraft(page: Page, destination = "/?view=dashboard") {
  await page.goto(destination)
  await page.evaluate(() => localStorage.setItem("meitheal-workspace-v1:" + document.documentElement.dataset.workspaceScope, JSON.stringify({ capture: "quick" })))
  const bar = destination === "/upcoming" || destination === "/today" ? destination.slice(1) : "dashboard"
  await page.locator("#" + bar + "-bar-new-task").click()
  const draft = page.locator("#workspace-quick-title")
  await expect(draft).toBeFocused()
  return { draft, find: page.locator("[data-quick-find]"), search: page.locator("#search-hub-input") }
}

test("open a matching ticket on this Board, return to the same selection and deliberately add to the same Project", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const post = async (path: string, data: object, scope = headers) => {
    const response = await request.post("/api/" + path, { headers: scope, data })
    expect(response.status(), await response.text()).toBe(201)
    return response.json()
  }
  const title = "Measure shelves"
  const other = await post("tasks", { title })
  const board = await post("boards", { name: "Workshop", ticketPrefix: "DIY" })
  const here = await currentBoardWriteHeaders(request, board.id, { origin: household.origin })
  const area = await post("areas", { name: "Study" }, here)
  const project = await post("projects", { title: "Desk", area_id: area.id }, here)
  const first = await post("tasks", { title }, here)
  const second = await post("tasks", { title }, here)
  const destination = "/?" + new URLSearchParams({ board_id: board.id, project_id: project.id, area_id: area.id })
  await page.setViewportSize({ width: 320, height: 640 })
  const { draft, find, search } = await startDraft(page, destination)
  const original = page.url()
  const writes: string[] = []
  const queries: string[] = []
  page.on("request", r => {
    const url = new URL(r.url())
    if (url.pathname.endsWith("/api/search")) queries.push(url.searchParams.get("q") ?? "")
    if (/\/api\/tasks(?:\/|$)/.test(url.pathname) && r.method() !== "GET") writes.push(r.method())
  })
  const text = title + " tomorrow p1 #repairs"
  await draft.fill(text)
  await expect(page.locator("[data-quick-add-preview]")).toContainText("#repairs")
  expect(queries).toEqual([])
  await draft.evaluate((input: HTMLInputElement) => input.setSelectionRange(2, 2))
  await find.press("Enter")
  await expect(search).toBeFocused()
  await expect(search).toHaveValue(title)
  const results = page.locator("#search-hub-results")
  await expect(results.getByRole("option")).toHaveCount(2)
  await expect(results).toContainText(first.ticket_key)
  await expect(results).toContainText(second.ticket_key)
  expect(queries).toEqual([title])
  await search.fill(other.ticket_key)
  await expect(page.locator("#search-hub-announcement")).toContainText("No open tasks")
  await expect(results.getByRole("option")).toHaveCount(0)
  await search.fill(second.ticket_key)
  await expect(results.getByRole("option")).toHaveCount(1)
  await search.press("Enter")
  await expect(page.locator("#td-title")).toHaveValue(title)
  await expect(page.locator("#task-detail-overlay")).toHaveAttribute("data-open-task-id", second.id)
  await expect(page).toHaveURL(original)
  await page.locator("#td-close").click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue(text)
  expect(await draft.evaluate((i: HTMLInputElement) => [i.selectionStart, i.selectionEnd])).toEqual([2, 2])
  await expect(page.locator("[data-quick-add-preview]")).toContainText("#repairs")
  expect(writes).toEqual([])
  const save = page.waitForResponse(r => r.url().endsWith("/api/tasks") && r.request().method() === "POST")
  await draft.press("Enter")
  expect(await (await save).json()).toMatchObject({ title, board_id: board.id, project_id: project.id, area_id: area.id, priority: 1 })
  expect(writes).toEqual(["POST"])
})

test("offline lookup can retry and Escape restores a selection without changing the universal search", async ({ page }) => {
  const { draft, find, search } = await startDraft(page)
  await draft.fill("Replace the filter")
  await draft.evaluate((i: HTMLInputElement) => i.setSelectionRange(12, 18, "backward"))
  await page.route("**/api/search?*", r => r.abort(), { times: 1 })
  await find.click()
  await expect(search).toHaveValue("filter")
  await expect(page.locator("#search-hub-announcement")).toContainText("unavailable")
  await page.locator("#search-hub-recovery button").press("Enter")
  await expect(search).toBeFocused()
  await expect(page.locator("#search-hub-announcement")).toContainText("No open tasks")
  await search.fill("Unrelated lookup")
  await search.press("Escape")
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("Replace the filter")
  expect(await draft.evaluate((i: HTMLInputElement) => [i.selectionStart, i.selectionEnd, i.selectionDirection])).toEqual([12, 18, "backward"])
  await draft.press("Escape")
  await expect(draft).toHaveCount(0)
  await page.evaluate(() => window.openSearchHub?.())
  await expect(search).toHaveValue("")
  await expect(page.locator(".search-hub-scopes")).toBeVisible()
  await expect(page.locator("#search-hub-title")).toHaveText(/Universal Search/)
})

test("a late result cannot repopulate the picker after a pause or revocation", async ({ page }) => {
  const { draft, find, search } = await startDraft(page)
  await draft.fill("Private draft")
  const release = deferred<void>()
  const started = deferred<void>()
  await page.route("**/api/search?*", async r => {
    started.resolve()
    await release.promise
    await r.fulfill({ json: { meta: { scope: "board_tasks", board_id: "household" },
      sections: [{ id: "tasks", items: [{ kind: "task", taskId: "late", title: "Late result" }] }] },
      headers: { "cache-control": "private, no-store" } })
  }, { times: 1 })
  try {
    await find.click()
    await started.promise
    await page.evaluate(() => window.dispatchEvent(new Event("meitheal:work-access-stale")))
    await expect(page.locator("[data-board-verification]")).toBeVisible()
    await expect(page.locator("#work-access-stale-refresh-btn")).toHaveCount(0)
    await expect(search).toBeHidden()
    await expect(draft).toBeHidden()
  } finally {
    release.resolve()
  }
  await page.getByRole("button", { name: "Retry verification" }).click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("Private draft")
  await expect(page.locator("#search-hub-results")).toBeEmpty()
  await find.click()
  await expect(search).toBeVisible()
  await page.evaluate(() => document.dispatchEvent(new Event("meitheal:board-revoked")))
  await expect(search).toBeHidden()
  await expect(search).toHaveCount(0)
  await expect(draft).toHaveCount(0)
})

test("failed, interrupted and successful inspection all keep the draft, even after Duplicate", async ({ household, request, page }) => {
  const title = "Order hinges"
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const created = await request.post("/api/tasks", { headers, data: { title } })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  const { draft, find } = await startDraft(page, "/upcoming")
  await draft.fill(title)
  const inspect = async () => {
    await find.click()
    await page.locator("#search-hub-results").getByRole("option").click()
  }
  const route = "**/api/tasks/" + id
  await page.route(route, r => r.fulfill({ status: 404 }), { times: 1 })
  await inspect()
  await expect(draft).toBeFocused()
  await expect(page.locator("[data-quick-add-error]")).toContainText("Your draft is still here")
  const release = deferred<void>()
  const started = deferred<void>()
  await page.route(route, async r => {
    started.resolve()
    await release.promise
    await r.abort()
  }, { times: 1 })
  try {
    await inspect()
    await started.promise
    await page.evaluate(() => window.dispatchEvent(new Event("meitheal:work-access-stale")))
    await expect(draft).toBeHidden()
    await page.getByRole("button", { name: "Retry verification" }).click()
    await expect(draft).toBeFocused()
  } finally {
    release.resolve()
  }
  await inspect()
  await expect(page.locator("#td-title")).toHaveValue(title)
  const duplicate = page.waitForResponse(r => r.url().endsWith("/duplicate"))
  await page.locator("#td-duplicate").click()
  const copy = await (await duplicate).json()
  await expect(page.locator("#task-detail-overlay")).toHaveAttribute("data-open-task-id", copy.id)
  await page.locator("#td-close").click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue(title)
  await expect(page.locator("[data-quick-add-error]")).toBeHidden()
  const reload = page.waitForEvent("framenavigated", frame => frame === page.mainFrame())
  await draft.press("Escape")
  await reload
  await expect(page.locator("#upcoming-shell")).toBeVisible()
})

test("a denied search withholds the draft until verification", async ({ page }) => {
  const { draft, find, search } = await startDraft(page)
  await draft.fill("Replace the filter")
  await page.route("**/api/search?*", r => r.fulfill({ status: 403, json: {} }), { times: 1 })
  await find.click()
  await expect(page.locator("[data-board-verification]")).toBeVisible()
  await expect(search).toBeHidden()
  await expect(draft).toBeHidden()
  await page.getByRole("button", { name: "Retry verification" }).click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("Replace the filter")
})

test("a docked inspector keeps its own search return while Quick Add is open", async ({ household, request, page }) => {
  await page.setViewportSize({ width: 1680, height: 980 })
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const title = "Measure the desk"
  expect((await request.post("/api/tasks", { headers, data: { title } })).status()).toBe(201)
  const { draft, find, search } = await startDraft(page)
  await draft.press("Escape")
  await page.keyboard.press("/")
  await search.fill(title)
  await page.locator("#search-hub-results").getByRole("option").filter({ hasText: title }).first().click()
  await expect(page.locator("#td-title")).toHaveValue(title)
  await page.locator("#dashboard-bar-new-task").click()
  await expect(draft).toBeFocused()
  await expect(find).toBeHidden()
  await draft.press("Escape")
  await page.locator("#td-close").click()
  await expect(search).toHaveValue(title)
})

test("a missing ticket after an account switch never restores the old draft", async ({ household, request, page }) => {
  const title = "Before the switch"
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const created = await request.post("/api/tasks", { headers, data: { title } })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  const { draft, find } = await startDraft(page)
  await draft.fill(title)
  await find.click()
  await page.route("**/api/tasks/" + id, async route => {
    await household.context.addCookies([{ name: "feedback-fixture", value: "member-two", url: household.origin }])
    await route.fulfill({ status: 404, json: { detail: "This work is unavailable." } })
  })
  await page.locator("#search-hub-results").getByRole("option").click()
  await expect(page.getByRole("button", { name: "Refresh Board" })).toBeVisible()
  await expect(draft).toHaveCount(0)
})

test("Plan time on Today waits for the draft to close before refreshing", async ({ household, request, page }) => {
  const title = "Buy sandpaper"
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  expect((await request.post("/api/tasks", { headers, data: { title } })).status()).toBe(201)
  const { draft, find } = await startDraft(page, "/today")
  await draft.fill(title)
  await find.click()
  await page.locator("#search-hub-results").getByRole("option").click()
  await page.locator("#td-work-block").click()
  await page.locator("#work-block-start").fill("2027-01-03T17:00")
  await page.locator("#work-block-check").click()
  await page.locator("#work-block-save").click()
  await expect(page.locator("#td-work-block-status")).toContainText("17:00–17:30")
  await page.evaluate(() => window.dispatchEvent(new Event("meitheal:work-access-stale")))
  await expect(draft).toBeHidden()
  await page.getByRole("button", { name: "Retry verification" }).click()
  await expect(page.locator("#td-title")).toHaveValue(title)
  await page.locator("#td-close").click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue(title)
  const reload = page.waitForEvent("framenavigated", frame => frame === page.mainFrame())
  await draft.press("Escape")
  await reload
  await expect(page.locator("#today-work")).toBeAttached()
})

test("failed docked inspection waits for Customize dashboard to close", async ({ household, request, page }) => {
  await page.setViewportSize({ width: 1680, height: 980 })
  const title = "Measure the desk"
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const created = await request.post("/api/tasks", { headers, data: { title } })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  const { draft, find } = await startDraft(page)
  await draft.fill(title)
  await draft.evaluate((el: HTMLInputElement) => el.setSelectionRange(3, 3))
  const release = deferred<void>()
  const started = deferred<void>()
  await page.route("**/api/tasks/" + id, async route => {
    started.resolve()
    await release.promise
    await route.fulfill({ status: 500 })
  })
  const editor = page.getByRole("dialog", { name: "Customize dashboard" })
  try {
    await find.click()
    await page.locator("#search-hub-results").getByRole("option").click()
    await started.promise
    await page.getByRole("button", { name: "Customize dashboard" }).click()
    await expect(editor).toBeVisible()
  } finally {
    release.resolve()
  }
  await expect(page.locator("#task-detail-overlay")).not.toHaveClass(/active/)
  await expect(draft).toBeHidden()
  await editor.press("Escape")
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue(title)
  expect(await draft.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(3)
})
