import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("Right now is optional, follows the Board and keeps details off the wall", async ({ household, request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const title = "Private appointment"
  const start = new Date(Date.now() - 3_600_000).toISOString()
  const end = new Date(Date.now() + 3_600_000).toISOString()
  const created = await request.post("/api/tasks", { headers, data: {
    title, task_kind: "calendar_event", start_date: start, end_date: end,
  } })
  expect(created.status(), await created.text()).toBe(201)
  const api = "/api/calendar/right-now"
  const response = await request.get(api, { headers })
  expect(response.status(), await response.text()).toBe(200)
  expect(response.headers()["cache-control"]).toContain("no-store")
  expect(await response.text()).not.toContain(title)
  expect(await response.json()).toMatchObject({ rows: [{ name: "Shared", current: [{ title: "Busy" }] }] })
  expect((await request.get(api)).ok()).toBe(false)
  const stale = await request.get(api + "?details=1", { headers: { ...headers, "x-meitheal-board-session": "0".repeat(64) } })
  expect(stale.ok()).toBe(false)
  expect(await stale.text()).not.toContain(title)
  const wall = await request.get("/today/right-now?board_id=household&details=1&presence=1")
  expect(wall.status()).toBe(200)
  expect(wall.headers()["cache-control"]).toContain("no-store")
  expect(await wall.text()).toContain("Discreet display")
  expect(await wall.text()).not.toContain(title)
  expect(await wall.text()).not.toContain("meitheal-work-actor")

  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto("/today?board_id=household")
  const panel = page.locator("#today-now")
  await expect(panel).not.toHaveAttribute("open")
  await panel.locator("summary").press("Enter")
  await expect(panel).toContainText("Busy")
  await expect(panel).not.toContainText(title)
  await panel.getByLabel("Show names and titles").check()
  await expect(panel).toContainText(title)
  await expect(panel.getByLabel("Show Home or Away")).toBeEnabled()
  await panel.getByLabel("Show names and titles").uncheck()
  await expect(panel).toContainText("Busy")
  await expect(panel).not.toContainText(title)
  await panel.getByRole("link", { name: "Discreet wall display" }).click()
  await expect(page.locator("main")).toContainText("Discreet display")
  await expect(page.locator("main")).not.toContainText(title)
  expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
})
