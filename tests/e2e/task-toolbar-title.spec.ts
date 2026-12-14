import { expect, test } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal browser fixture")
test.use({ colorScheme: "dark", reducedMotion: "reduce", serviceWorkers: "block", viewport: { width: 1024, height: 850 } })

test("Task Details keeps the saved title in view only after the editor scrolls away", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const title = "Collect the groceries"
  const created = await request.post("/api/tasks", { headers, data: { title, task_kind: "shopping_item" } })
  expect(created.status()).toBe(201)
  const { id, ticket_key } = await created.json()
  try {
    await page.goto("/tickets/" + ticket_key)
    const editor = page.locator("#td-title")
    const caption = page.locator("#td-toolbar-title")
    const toolbar = page.locator(".td-toolbar")
    const body = page.locator("#td-loaded-content")
    await expect(editor).toHaveValue(title)
    await expect(editor).toBeEditable()
    await expect(caption).toBeHidden()
    await expect(page.locator("#td-created")).toBeVisible()
    await expect(page.locator("#td-updated")).toBeVisible()
    const original = await toolbar.boundingBox()
    const updated = title + " and return the packaging to the collection point before noon"
    await editor.fill(updated)
    const write = page.waitForResponse(r => r.url().endsWith("/api/tasks/" + id) && r.request().method() === "PUT")
    await editor.press("Tab")
    expect((await write).ok()).toBe(true)
    await page.locator("#td-comment-input").focus()
    await expect(editor).not.toBeInViewport()
    await expect(caption).toBeVisible()
    await expect(caption).toHaveText(updated)
    await expect(caption).toHaveAttribute("aria-hidden", "true")
    await expect(page.locator("#td-comment-input")).toBeFocused()
    await expect(page.locator("#td-id")).toHaveText(ticket_key)
    await expect(page.locator("#td-updated")).toBeHidden()
    await expect(page.locator("#td-toggle-done")).toBeInViewport()
    expect(await toolbar.boundingBox()).toEqual(original)
    await page.setViewportSize({ width: 390, height: 850 })
    await expect(caption).toBeHidden()
    await expect(page.locator("#td-close")).toBeInViewport()
    await page.setViewportSize({ width: 1024, height: 850 })
    await body.evaluate(el => el.scrollTop = 0)
    await expect(caption).toBeEmpty()
    await expect(page.locator("#td-updated")).toBeVisible()
  } finally {
    await request.delete("/api/tasks/" + id, { headers })
  }
})

test("Board task context clears across access checks, ticket switches and denied reads", async ({ request, page }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const create = async (title: string) => {
    const response = await request.post("/api/tasks", { headers, data: { title } })
    expect(response.status()).toBe(201)
    return response.json()
  }
  const first = await create("First ticket in this Board")
  const second = await create("Next ticket in this Board")
  try {
    await page.goto("/boards/household?view=kanban")
    await page.locator(`.kanban-card[data-id="${first.id}"] .card-open-btn`).press("Enter")
    const caption = page.locator("#td-toolbar-title")
    const body = page.locator("#td-loaded-content")
    const scrollDown = async () => {
      // The title gets its value before the inspector replaces the skeleton.
      await expect(body).toBeVisible()
      await body.evaluate(el => el.scrollTop = el.scrollHeight)
      await expect(page.locator("#td-title")).not.toBeInViewport()
    }
    await expect(page.locator("#td-title")).toHaveValue(first.title)
    await scrollDown()
    await expect(caption).toHaveText(first.title)
    await page.evaluate(() => document.dispatchEvent(new Event("meitheal:board-hidden")))
    await expect(caption).toBeEmpty()
    await page.evaluate(() => document.dispatchEvent(new Event("meitheal:board-verified")))
    await expect(caption).toHaveText(first.title)
    await page.evaluate(id => { void window.openTaskDetail?.(id) }, second.id)
    await expect(page.locator("#td-title")).toHaveValue(second.title)
    await expect(caption).toBeEmpty()
    await scrollDown()
    await expect(caption).toHaveText(second.title)
    await page.route("**/api/tasks/" + first.id, route => route.fulfill({ status: 404, json: {} }))
    await page.evaluate(id => { void window.openTaskDetail?.(id) }, first.id)
    await expect(page.locator("#td-load-error")).toBeVisible()
    await expect(caption).toBeEmpty()
    await expect(page.locator("#td-toggle-done")).toBeHidden()

    await page.evaluate(id => { void window.openTaskDetail?.(id) }, second.id)
    await expect(page.locator("#td-title")).toHaveValue(second.title)
    await scrollDown()
    await expect(caption).toHaveText(second.title)
    // Inspect the editor again after scrollDown has waited for the new content.
    await expect(page.locator("#td-title")).toHaveValue(second.title)
    const previous = await caption.evaluate(node => {
      document.dispatchEvent(new CustomEvent("meitheal:board-revoked"))
      return node.textContent
    })
    expect(previous).toBe("")
    await expect(caption).toHaveCount(0)
  } finally {
    for (const task of [first, second]) await request.delete("/api/tasks/" + task.id, { headers })
  }
})

test.describe("Narrow Task Details", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 800 } })

  test("the full key and all six toolbar actions fit before and after scrolling", async ({ request, page }) => {
    const headers = await currentBoardWriteHeaders(request, "household", {})
    const title = "Collect the groceries"
    const created = await request.post("/api/tasks", { headers, data: { title, task_kind: "shopping_item" } })
    expect(created.status()).toBe(201)
    const { id } = await created.json()
    try {
      // Use a realistic key without allocating thousands of tickets.
      await page.route("**/api/tasks/MTH-12345", async route => {
        const response = await route.fetch({ url: new URL("/api/tasks/" + id, route.request().url()).href })
        await route.fulfill({ response, json: { ...await response.json(), ticket_key: "MTH-12345", ticket_number: 12345 } })
      })
      await page.goto("/tickets/MTH-12345")
      await expect(page.locator("#td-title")).toHaveValue(title)
      await expect(page.locator("#td-title")).toBeEditable()
      const key = page.locator("#td-id")
      const actions = page.locator(".td-toolbar__top button")
      const checkToolbar = async () => {
        await expect(key).toHaveText("MTH-12345")
        await expect(key).toBeInViewport({ ratio: 1 })
        await expect(actions).toHaveCount(6)
        const bounds = await key.boundingBox()
        expect(bounds!.x + bounds!.width).toBeLessThan((await actions.first().boundingBox())!.x)
        for (const action of await actions.all()) {
          await expect(action).toBeInViewport({ ratio: 1 })
          await action.tap({ trial: true })
        }
        return bounds
      }
      const top = await checkToolbar()
      await page.locator("#td-comment-input").tap()
      await expect(page.locator("#td-title")).not.toBeInViewport()
      expect(await checkToolbar()).toEqual(top)
      await page.locator("#td-close").tap()
      await expect(page.locator("#task-detail-overlay")).toBeHidden()
    } finally {
      await request.delete("/api/tasks/" + id, { headers })
    }
  })
})
