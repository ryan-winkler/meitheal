import { expect, test } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

test.skip(!process.env.E2E_BASE_URL, "Requires a disposable App server")
test.use({ reducedMotion: "reduce", serviceWorkers: "block" })

test("history navigation cancels a custom rule before another ticket can receive it", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const create = async (title: string) => {
    const response = await request.post("/api/tasks", { headers, data: { title } })
    expect(response.status()).toBe(201)
    return response.json()
  }
  const first = await create("First schedule")
  const second = await create("Second schedule")
  const writes: string[] = []
  page.on("request", r => {
    if (r.method() === "PUT" && r.url().includes("/api/tasks/")) writes.push(new URL(r.url()).pathname)
  })
  try {
    await page.goto("/boards/household?view=kanban")
    await page.locator(`.kanban-card[data-id="${first.id}"] .card-open-btn`).press("Enter")
    const repeat = page.locator("#td-recurrence")
    await expect(page.locator("#td-title")).toHaveValue("First schedule")
    await expect(repeat).toBeEnabled()
    // Opening another ticket replaces the drawer entry. Keep the first
    // entry for Back, including the Board session that owns this drawer.
    await page.evaluate(id => {
      history.pushState(history.state, "")
      return window.openTaskDetail?.(id)
    }, second.id)
    await expect(page.locator("#td-title")).toHaveValue("Second schedule")
    await expect(repeat).toBeEnabled()
    await repeat.selectOption("__custom__")
    const dialog = page.locator("#custom-recurrence-overlay")
    await expect(dialog).toBeVisible()
    await page.locator("#cr-interval").fill("3")
    await page.goBack()
    await expect(page.locator("#td-loaded-content")).toBeVisible()
    await expect(page.locator("#td-title")).toHaveValue("First schedule")
    await expect(dialog).toBeHidden()
    await expect(repeat).toHaveValue("")
    expect(writes).toEqual([])
  } finally {
    for (const task of [first, second]) await request.delete("/api/tasks/" + task.id, { headers })
  }
})
