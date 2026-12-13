import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("Eisenhower capture keeps Board placement and other drafts through an interrupted save", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const board = await request.post("/api/boards", { headers, data: { name: "Workshop" } })
  expect(board.status(), await board.text()).toBe(201)
  const boardId = (await board.json()).id
  const scoped = await currentBoardWriteHeaders(request, boardId, { origin: household.origin })
  const area = await request.post("/api/areas", { headers: scoped, data: { name: "Garage" } })
  expect(area.status(), await area.text()).toBe(201)
  const areaId = (await area.json()).id
  const project = await request.post("/api/projects", { headers: scoped, data: { title: "Shelves", area_id: areaId } })
  expect(project.status(), await project.text()).toBe(201)
  const projectId = (await project.json()).id
  const input = page.locator('[data-quadrant-capture="schedule"]')
  const other = page.locator('[data-quadrant-capture="delegate"]')
  const placements: Record<string, string>[] = [{ project_id: projectId }, { area_id: areaId }]
  for (const placement of placements) {
    await page.goto("/eisenhower?" + new URLSearchParams({ board_id: boardId, ...placement }))
    await expect(page.locator("[data-quadrant-tabs-ready]")).toBeAttached()
    const mobile = Boolean(placement.area_id)
    if (mobile) {
      await page.setViewportSize({ width: 320, height: 740 })
      await page.getByRole("tab", { name: /Delegate/ }).click()
      await other.fill("Draft in another quadrant")
      await page.getByRole("tab", { name: /Schedule/ }).click()
    }
    const title = placement.project_id ? "Cut wood" : "Check the hinges"
    const attempts: string[] = []
    const tasks: string[] = []
    await page.route("**/api/tasks", async route => {
      if (route.request().method() !== "POST") return route.continue()
      expect(route.request().headers()["x-meitheal-board-id"]).toBe(boardId)
      expect(route.request().postDataJSON()).toMatchObject({ title, urgency: 1, importance: 5, ...placement })
      attempts.push(route.request().headers()["idempotency-key"]!)
      await expect(input).not.toBeEditable()
      if (attempts.length === 1) await input.dispatchEvent("keydown", { key: "Enter" })
      const response = await route.fetch()
      expect(response.status(), await response.text()).toBe(201)
      expect(response.headers()["idempotency-key-status"]).toBe(attempts.length === 1 ? "processed" : "cached")
      tasks.push((await response.json()).id)
      if (attempts.length === 1) return route.fulfill({ status: 201, json: {} })
      if (!mobile) await other.fill("Draft in another quadrant")
      await route.fulfill({ response })
    })
    await input.fill(title)
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true })
    await input.dispatchEvent("keydown", { key: "Enter", repeat: true })
    await expect(input).toBeEditable()
    await input.press("Enter")
    await expect(input).toBeEditable()
    await expect(input).toHaveValue(title)
    expect(attempts).toHaveLength(1)
    await input.press("Enter")
    await expect(page.locator('[data-drop-zone="schedule"]').getByText(title, { exact: true })).toBeVisible()
    await expect(input).toHaveValue("")
    await expect(other).toHaveValue("Draft in another quadrant")
    await expect(mobile ? input : other).toBeFocused()
    expect(tasks).toEqual([expect.any(String), tasks[0]])
    expect(attempts).toEqual([expect.any(String), attempts[0]])
    await page.unroute("**/api/tasks")
  }
})
