import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("a task shortcut keeps its Board through a kind change and opens the saved ticket inside ingress", async ({ household, request, page }) => {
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
