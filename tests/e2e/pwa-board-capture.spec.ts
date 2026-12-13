import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"
import { deferred, watchIngressValidation } from "./_helpers"

test("a rejected Board task stays private through ingress recovery until the creator chooses to save", async ({ household, page, request }) => {
  const validations = watchIngressValidation(household.context)
  let documents = 0
  let attempts = 0
  page.on("request", outgoing => {
    if (outgoing.isNavigationRequest() && outgoing.frame() === page.mainFrame()) documents++
  })
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue()
    attempts++
    if (attempts === 1) return route.fulfill({ status: 403, json: { detail: "No permission for this action" } })
    if (attempts === 2) return route.fulfill({ status: 403, contentType: "text/plain", body: "Forbidden" })
    return route.continue()
  })
  await page.goto("/boards/MTH?search=private-search")
  const overlay = page.locator("#new-task-overlay")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  const title = overlay.locator("#new-task-title-input")
  const save = overlay.locator("#submit-new-task-btn")
  await title.fill("Repair the garden gate")
  await save.click()
  await expect(overlay.locator("#nt-capture-validation")).toHaveText("No permission for this action")
  await expect(title).toBeVisible()
  await save.click()

  const recovery = page.locator("[data-board-verification]")
  await expect(recovery).toBeVisible()
  await expect(page.getByRole("button", { name: /Retry verification/ })).toHaveCount(1)
  await expect(title).toBeHidden()
  const link = recovery.getByRole("link", { name: "Open Home Assistant" })
  await expect(link).toHaveAttribute("target", "_blank")
  expect(await link.evaluate((a: HTMLAnchorElement) => a.href)).toBe(household.origin + "/")

  let checks = 0
  const release = deferred<void>()
  const isBoard = (url: URL) => url.pathname === household.prefix + "/api/boards/household"
  await page.route(isBoard, async route => {
    if (route.request().method() === "HEAD") {
      checks++
      await release.promise
    }
    return route.continue()
  })
  const retry = recovery.getByRole("button", { name: "Retry verification" })
  const pending = page.waitForRequest(r => r.method() === "HEAD" && isBoard(new URL(r.url())))
  try {
    await retry.click()
    await pending
    await retry.evaluate((button: HTMLButtonElement) => {
      button.click()
      window.dispatchEvent(new Event("focus"))
    })
    await expect(title).toBeHidden()
  } finally {
    release.resolve()
  }
  await expect(title).toBeVisible()
  await expect(title).toHaveValue("Repair the garden gate")
  await expect(recovery).toBeHidden()
  expect(checks).toBe(1)
  expect(attempts).toBe(2)
  expect(documents).toBe(1)
  expect(validations).toEqual([])

  const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/tasks"))
  await save.click()
  expect((await saved).status()).toBe(201)
  const result = await (await request.get("/api/tasks")).json()
  expect(result.total).toBe(1)
  expect(result.tasks[0].title).toBe("Repair the garden gate")
  expect(attempts).toBe(3)
})

test("a rejected save checks for an account change before the next focus event", async ({ household, page }) => {
  await page.goto("/boards/MTH")
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  const title = page.locator("#new-task-title-input")
  await title.fill("Before account switch")
  let attempts = 0
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    attempts++
    await household.context.addCookies([{ name: "feedback-fixture", value: "member-two", url: household.origin }])
    await route.fulfill({ status: 403, json: { detail: "This action is unavailable." } })
  })
  await page.locator("#submit-new-task-btn").click()
  await expect(page.getByRole("button", { name: "Refresh Board" })).toBeVisible()
  await expect(title).toHaveCount(0)
  expect(attempts).toBe(1)
})

test("Quick add keeps the unsent title on resume without a Supervisor probe or automatic save", async ({ household, page }) => {
  const validations = watchIngressValidation(household.context)
  let posts = 0
  await page.clock.install()
  await page.goto("/?view=dashboard")
  await page.evaluate(() => localStorage.setItem("meitheal-workspace-v1:" + document.documentElement.dataset.workspaceScope, JSON.stringify({ capture: "quick" })))
  await page.locator("#dashboard-bar-new-task").click()
  const title = page.locator("#workspace-quick-title")
  await title.fill("Mend the fence")
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue()
    posts++
    return route.fulfill({ status: 401, contentType: "text/plain", body: "Unauthorized" })
  })
  await title.press("Enter")
  await expect(page.getByRole("button", { name: "Retry verification" })).toBeVisible()
  await expect(title).toBeHidden()
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"))
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new Event("focus"))
  })
  await expect(title).toBeEditable()
  await expect(title).toBeVisible()
  await page.clock.fastForward(15 * 60_000)
  await expect(title).toHaveValue("Mend the fence")
  expect(posts).toBe(1)
  expect(validations).toEqual([])
})

test("Quick add keeps the original attempt if the first receipt is unavailable", async ({ page, request }) => {
  await page.goto("/?view=dashboard")
  await page.evaluate(() => localStorage.setItem("meitheal-workspace-v1:" + document.documentElement.dataset.workspaceScope, JSON.stringify({ capture: "quick" })))
  await page.locator("#dashboard-bar-new-task").click()
  const input = page.locator("#workspace-quick-title")
  await input.fill("errand: post office, bank tomorrow")
  const attempts: Array<{ key: string | undefined, payload: string | null }> = []
  await page.route("**/api/tasks?captureReceipt=1", route => route.fulfill({ status: 503 }), { times: 1 })
  await page.route("**/api/tasks", async route => {
    const outgoing = route.request()
    if (outgoing.method() !== "POST") return route.continue()
    attempts.push({ key: outgoing.headers()["x-meitheal-capture-attempt"], payload: outgoing.postData() })
    if (attempts.length === 2) return route.fulfill({ status: 422, json: { error: "Retry rejected" } })
    if (attempts.length > 2) return route.continue()
    expect((await route.fetch()).status()).toBe(201)
    await route.abort()
  })
  await input.press("Enter")
  await expect(page.locator("[data-quick-add-error]")).toBeVisible()
  await expect(input).not.toBeEditable()
  await expect(page.locator("[data-quick-add-full]")).toBeDisabled()
  await page.locator("[data-quick-find]").click()
  const search = page.locator("#search-hub-input")
  await expect(search).toHaveValue("Errands")
  await page.route("**/api/tasks/*", r => r.fulfill({ status: 404 }), { times: 1 })
  await page.locator("#search-hub-results .search-hub-item").first().click()
  await expect(input).toBeFocused()
  await expect(page.locator("[data-quick-add-error]")).toContainText("Your draft is still here")
  await expect(page.locator("[data-quick-add-error]")).toContainText("Check your tasks")
  await page.locator("[data-quick-find]").click()
  await page.locator("#search-hub-results .search-hub-item").first().click()
  await expect(page.locator("#td-title")).toHaveValue("Errands")
  await page.locator("#td-close").click()
  await expect(input).toBeFocused()
  await expect(input).not.toBeEditable()
  await expect(page.locator("[data-quick-add-error]")).toContainText("Check your tasks")
  expect(attempts).toHaveLength(1)
  const retry = page.locator("#workspace-quick-add button[type=submit]")
  await retry.click()
  await expect(retry).toBeEnabled()
  await expect(page.locator("[data-quick-add-error]")).toContainText("Check your tasks")
  await expect(input).not.toBeEditable()
  await expect(page.locator("[data-quick-add-full]")).toBeDisabled()
  expect(attempts).toHaveLength(2)
  await retry.click()
  await expect(input).toHaveCount(0)
  expect(attempts).toHaveLength(3)
  expect(attempts[0]?.key).toBeTruthy()
  expect(attempts[1]).toEqual(attempts[0])
  expect(attempts[2]).toEqual(attempts[0])
  expect((await (await request.get("/api/tasks")).json()).total).toBe(1)
})

test("a form without receipt support cannot submit an uncertain save again", async ({ page }) => {
  await page.goto("/boards/MTH")
  const overlay = page.locator("#new-task-overlay")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await overlay.evaluate(node => node.removeAttribute("data-capture-receipt"))
  await page.evaluate(() => window.openNewTaskModal?.())
  let attempts = 0
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue()
    attempts++
    return route.abort()
  })
  await page.locator("#new-task-title-input").fill("Check the hinges")
  await page.locator("#submit-new-task-btn").click()
  await expect(page.locator("#nt-check-tasks")).toBeVisible()
  await expect(page.locator("#nt-check-save")).toBeHidden()
  await expect(page.locator("#submit-new-task-btn")).toBeDisabled()
  await expect(page.locator("#submit-new-task-another")).toBeDisabled()
  expect(attempts).toBe(1)
})

test("a stale Board acknowledgement after creation retains the original receipt", async ({ page }) => {
  let creates = 0
  let attempt: string | undefined
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    creates++
    attempt = route.request().headers()["x-meitheal-capture-attempt"]
    const saved = await route.fetch()
    expect(saved.status()).toBe(201)
    await route.fulfill({ status: 409, json: { detail: "Work access changed. Refresh before continuing." } })
  })
  await page.goto("/boards/MTH")
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  await page.locator("#new-task-title-input").fill("Collect the parcel")
  await page.locator("#submit-new-task-btn").click()
  await page.getByRole("button", { name: "Retry verification" }).click()
  await expect(page.locator("#submit-new-task-btn")).toBeDisabled()
  const receipt = page.waitForResponse(response => response.url().endsWith("/api/tasks?captureReceipt=1"))
  await page.locator("#nt-check-save").click()
  const response = await receipt
  expect(response.status()).toBe(200)
  expect(attempt).toBeTruthy()
  expect(response.request().headers()["x-meitheal-capture-attempt"]).toBe(attempt)
  await expect(page.locator("#nt-check-save")).toHaveText("Open task")
  expect(creates).toBe(1)
})

test("a task shortcut keeps its Board through a kind change and opens the saved ticket inside ingress", async ({ household, request, page }) => {
  const validations = watchIngressValidation(household.context)
  let posts = 0
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/api/tasks")) posts++
  })
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }))
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const board = await request.post("/api/boards", { headers, data: { name: "Workshop", ticketPrefix: "WORK" } })
  expect(board.status(), await board.text()).toBe(201)
  const boardId = (await board.json()).id
  const scoped = await currentBoardWriteHeaders(request, boardId, { origin: household.origin })
  const project = await request.post("/api/projects", { headers: scoped, data: { title: "Desk" } })
  expect(project.status(), await project.text()).toBe(201)
  const projectId = (await project.json()).id
  const query = new URLSearchParams({ board_id: boardId, project_id: projectId })
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto("/new?" + query)
  const form = page.locator("#new-pwa-capture-form")
  await expect(form).toHaveAttribute("data-board-id", boardId)
  await page.locator(".new-pwa-kind-tabs").getByRole("link", { name: "Checklist" }).click()
  await expect(form).toHaveAttribute("data-kind", "checklist")
  await expect(form).toHaveAttribute("data-board-id", boardId)
  await expect(page.locator(".new-pwa-card__subtitle")).toContainText("Workshop")
  await expect(page.locator(".new-pwa-card__subtitle")).toContainText("Desk")
  await expect(form.getByRole("link", { name: "Back to Workshop" })).toHaveAttribute("href", household.prefix + "/boards/WORK?project=" + projectId)

  const title = page.locator("#new-pwa-title")
  const submit = page.locator("#new-pwa-submit")
  const feedback = page.locator("#new-pwa-feedback")
  await title.fill("Fit the desk")
  await page.locator("#new-pwa-check-text").fill("Level the legs")
  await page.route("**/api/tasks", async route => {
    const saved = await route.fetch()
    expect(saved.status(), await saved.text()).toBe(201)
    return route.fulfill({ response: saved, json: {} })
  }, { times: 1 })
  await submit.click()
  await expect(feedback).toContainText("Check the Board")
  await expect(title).toHaveValue("Fit the desk")
  await expect(page.locator("#new-pwa-check-list")).toContainText("Level the legs")

  const boardPath = household.prefix + "/api/boards/" + boardId
  await page.route(url => url.pathname === boardPath, route => route.fulfill({ status: 401, contentType: "text/plain" }), { times: 1 })
  await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  const retry = page.getByRole("button", { name: "Retry verification" })
  await expect(retry).toBeVisible()
  await expect(form).toBeHidden()
  await retry.click()
  await expect(feedback).toContainText("Check the Board")
  await expect(title).toHaveValue("Fit the desk")
  await expect(page.locator("#new-pwa-check-list")).toContainText("Level the legs")
  expect(validations).toEqual([])
  expect(posts).toBe(1)

  const created = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/tasks"))
  await submit.click()
  const response = await created
  expect(response.status(), await response.text()).toBe(201)
  expect(response.headers()["idempotency-key-status"]).toBe("cached")
  expect(response.request().headers()["x-meitheal-board-id"]).toBe(boardId)
  expect(await response.json()).toMatchObject({ title: "Fit the desk", ticket_key: "WORK-1", project_id: projectId, task_kind: "checklist" })
  const link = feedback.getByRole("link", { name: "Open WORK-1" })
  await expect(link).toHaveAttribute("href", household.origin + household.prefix + "/tickets/WORK-1")
  await link.click()
  await expect(page.locator("#td-title")).toHaveValue("Fit the desk")
})

test("the event shortcut checks the range before saving the selected times", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto("/new?kind=calendar_event")
  const form = page.locator("#new-pwa-capture-form")
  const title = form.getByLabel("Title", { exact: true })
  const start = form.getByLabel("Starts")
  const end = form.getByLabel("Ends (optional)")
  const submit = page.locator("#new-pwa-submit")
  let posts = 0
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/api/tasks")) posts++
  })
  await title.fill("Repair appointment")
  await start.fill("2027-01-15T10:00")
  await end.fill("2027-01-15T09:00")
  await submit.click()
  await expect(end).toBeFocused()
  await expect(form.getByRole("alert")).toHaveText("End must be after start.")
  expect(posts).toBe(0)
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await end.fill("2027-01-15T11:00")
  const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/tasks"))
  await submit.click()
  const response = await saved
  expect(response.status(), await response.text()).toBe(201)
  expect(await response.json()).toMatchObject({
    title: "Repair appointment", task_kind: "calendar_event",
    start_date: "2027-01-15T10:00", end_date: "2027-01-15T11:00",
  })
  await expect(title).toHaveValue("")
  await expect(start).toHaveValue("")
  expect(posts).toBe(1)
})

test("switching types requires a choice before discarding an unfinished entry", async ({ page }) => {
  await page.goto("/new?kind=checklist")
  const step = page.locator("#new-pwa-check-text")
  await step.fill("Fit the hinges")
  await step.press("Enter")
  const event = page.locator(".new-pwa-kind-tabs").getByRole("link", { name: "Event" })
  await event.click()
  await page.getByRole("button", { name: "Keep editing" }).click()
  await expect(page.locator("#new-pwa-check-list")).toContainText("Fit the hinges")
  await event.click()
  await page.getByRole("button", { name: "Discard entry" }).click()
  await expect(page.locator("#new-pwa-start")).toBeVisible()
  expect(page.url()).not.toContain("hinges")
})
