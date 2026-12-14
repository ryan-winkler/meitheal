import { expect, test } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { shouldSkipBrowserSpecs } from "./_helpers"

test.describe("Timeline on a phone", () => {
  test.skip(shouldSkipBrowserSpecs(), "Requires a disposable App server")
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } })

  test("a tap opens one popup and cancelling a drag restores dates", async ({ page, request, baseURL }) => {
    const headers = await currentBoardWriteHeaders(request, "household", { origin: new URL(baseURL!).origin })
    const ids: string[] = []
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    try {
      for (const [title, due_date] of [["Collect tiles", day(0)], ["Lay tiles", day(2)]]) {
        const response = await request.post("/api/tasks", { headers, data: { title, start_date: day(0), due_date } })
        expect(response.status()).toBe(201)
        ids.push((await response.json()).id)
      }
      const writes: string[] = []
      page.on("request", r => {
        if (r.method() !== "GET" && r.url().includes("/api/tasks/")) writes.push(r.method())
      })
      await page.goto("/tasks?view=timeline&search=tiles#timeline")
      const marker = page.locator(".gantt-today").filter({ hasText: "Today" })
      await expect(marker).toBeVisible()
      const clearOfDates = await marker.evaluate(group => {
        const bounds = group.getBoundingClientRect()
        const dates = group.parentElement!.querySelectorAll(".gantt-header text")
        return dates.length > 0 && [...dates].every(date => {
          const label = date.getBoundingClientRect()
          return label.bottom <= bounds.top || label.top >= bounds.bottom
        })
      })
      expect(clearOfDates).toBe(true)
      const popup = page.locator(".gantt-popup")
      for (const kind of ["milestone", "bar"]) {
        const target = page.locator(`.gantt-${kind}[data-task-id="${ids[kind === "bar" ? 1 : 0]}"]`)
        await target.tap()
        await expect(popup).toHaveCount(1)
        await expect(popup).toContainText(kind === "bar" ? "Lay tiles" : "Collect tiles")
        await page.keyboard.press("Escape")
        await expect(popup).toHaveCount(0)
        const geometry = target.locator(kind === "bar" ? "rect" : "polygon").first()
        const attribute = kind === "bar" ? "x" : "points"
        const original = await geometry.getAttribute(attribute)
        const moved = await target.evaluate((el, attribute) => {
          const shape = el.querySelector(attribute === "x" ? "rect" : "polygon")!
          const send = (type: string, ...positions: number[]) => {
            const touches = positions.map((clientX, identifier) => new Touch({ target: el, identifier, clientX }))
            el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches: touches }))
          }
          send("touchstart", 120)
          send("touchmove", 200)
          const position = shape.getAttribute(attribute)
          if (attribute === "x") send("touchcancel")
          else send("touchstart", 200, 220)
          return position
        }, attribute)
        expect(moved).not.toBe(original)
        await expect(geometry).toHaveAttribute(attribute, original!)
        await expect(page.locator("body")).not.toHaveCSS("cursor", "grabbing")
        await expect(popup).toHaveCount(0)
      }
      expect(writes).toEqual([])
    } finally {
      for (const id of ids) await request.delete("/api/tasks/" + id, { headers, data: {} })
    }
  })
})
