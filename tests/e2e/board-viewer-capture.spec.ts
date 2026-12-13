import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("viewers can open work but only members with permission can add tasks", async ({ household, request, page }) => {
  const { origin } = household
  const headers = await currentBoardWriteHeaders(request, "household", { origin })
  const created = await request.post("/api/boards", { headers, data: { name: "Garden" } })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = await created.json()
  const path = "/boards/" + id
  const api = "/api" + path
  const scoped = await currentBoardWriteHeaders(request, id, { origin })
  const ticket = await request.post(api + "/tickets", { headers: scoped, data: { title: "Trim ivy", placement: {} } })
  expect(ticket.status(), await ticket.text()).toBe(201)
  const grant = async (role: "viewer" | "member") => {
    const response = await request.patch(api, { headers: scoped, data: {
      action: "member", memberId: "fixture-member-two", role, denyCompletion: role === "member",
    } })
    expect(response.status(), await response.text()).toBe(200)
  }
  await grant("viewer")
  await household.context.addCookies([{ name: "feedback-fixture", value: "member-two", url: origin }])
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("test-pins-set")) {
      localStorage.setItem("meitheal-task-nav-prefs", JSON.stringify({ pinned: ["standard"] }))
      sessionStorage.setItem("test-pins-set", "yes")
    }
  })
  const pinned = page.locator('#sidebar-task-types [data-task-nav-pinned-item="standard"]')
  await page.goto(path)
  await expect(page.locator("#kanban-shell")).toHaveAttribute("data-kanban-booted", "true")
  await expect(page.locator("#sidebar-rail-new-task")).toBeDisabled()
  await expect(page.locator("#sidebar-task-types [data-task-creation-toggle]")).toBeHidden()
  await expect(pinned).toBeHidden()
  await expect(page.locator('.unified-bar__new-task-btn[id$="-new-task"], .kanban-add-btn:enabled, .kanban-card .card-more-btn')).toHaveCount(0)
  await page.evaluate(() => {
    const key = "meitheal-workspace-v1:" + document.documentElement.dataset.workspaceScope
    localStorage.setItem(key, JSON.stringify({ capture: "quick" }))
  })
  await page.keyboard.press("n")
  await page.waitForFunction(() => !(window as Window & { __meithealHandledPreloads?: number }).__meithealHandledPreloads)
  await expect(page.locator("#workspace-quick-add, #new-task-overlay.active")).toHaveCount(0)
  await page.locator(".kanban-card .card-open-btn").press("Enter")
  await expect(page.locator("#td-title")).toHaveValue("Trim ivy")

  for (const route of ["/today", "/", "/upcoming"]) {
    await page.goto(route + "?board_id=" + id)
    await expect(page.locator('meta[name="meitheal-task-create"]')).toHaveAttribute("content", "false")
    await expect(page.locator('#quick-add-form, [data-today-archive], [data-empty-action="meitheal:new-task"], .unified-bar__new-task-btn[id$="-new-task"]')).toHaveCount(0)
  }
  await page.goto(path + "?view=calendar&calView=day#calendar")
  await expect(page.locator("#calendar-shell")).toHaveAttribute("data-calendar-ready", "true")
  await expect(page.locator("#cal-mobile-fab, .day-drawer-add, [data-day-view-add]")).toHaveCount(0)

  await grant("member")
  await page.goto(path + "?view=kanban")
  await expect(page.locator("#sidebar-rail-new-task")).toBeEnabled()
  await expect(page.locator("#sidebar-task-types [data-task-creation-toggle]")).toBeVisible()
  await expect(pinned).toBeVisible()
  await expect(page.locator('.swimlane-add-btn[data-status="pending"]').first()).toBeEnabled()
  await expect(page.locator('.swimlane-add-btn[data-status="complete"]').first()).toBeDisabled()
  await page.goto("/today?board_id=" + id)
  await expect(page.locator("#quick-add-input")).toBeEnabled()
  await expect(page.locator("#clear-completed-btn")).toBeVisible()
})
