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
    let savedId: string
    await page.route("**/api/tasks", async route => {
      const saved = await route.fetch()
      expect(saved.status()).toBe(201)
      savedId = (await saved.json()).id
      await route.fulfill({ status: 201, json: {} })
    }, { times: 1 })
    await input.press("Enter")
    await expect(page.getByText("Could not confirm the save. Check the Board before trying again.", { exact: true })).toBeVisible()
    await expect(input).toHaveValue(title)

    let posts = 0
    await page.route("**/api/tasks", async route => {
      if (route.request().method() !== "POST") return route.continue()
      posts++
      expect(route.request().headers()["x-meitheal-board-id"]).toBe(boardId)
      expect(route.request().postDataJSON()).toMatchObject(placement)
      await expect(submit).toBeDisabled()
      await input.fill("Assemble the desk")
      await input.press("Enter")
      const retry = await route.fetch()
      expect(retry.headers()["idempotency-key-status"]).toBe("cached")
      expect((await retry.json()).id).toBe(savedId)
      await route.fulfill({ response: retry })
    })
    await input.press("Enter")
    await expect(page.locator("#today-due-list").getByText(title, { exact: true })).toBeVisible()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue("Assemble the desk")
    await expect(submit).toBeEnabled()
    expect(posts).toBe(1)
    await page.unroute("**/api/tasks")
  }
})
