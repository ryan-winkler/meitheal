import { expect } from "@playwright/test"
import { test } from "../helpers/stored-assignee-fixture"
import { deferred } from "./_helpers"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal fixture")

test("the composer replaces a selection once and never reacts or sends on insertion", async ({
  assigneeFixture: { page, request, headers },
}) => {
  const task = await request.post("/api/tasks", { headers, data: { title: "Shopping" } })
  expect(task.status()).toBe(201)
  const { ticket_key } = await task.json()
  let writes = 0
  page.on("request", req => {
    if (req.method() !== "GET" && /\/(comments|reactions)(\?|$)/.test(req.url())) writes++
  })
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/tickets/${ticket_key}`)
  const trigger = page.getByRole("button", { name: "Insert emoji" })
  const input = page.locator("#td-comment-input")
  const picker = page.locator("#td-comment-emoji")
  await input.fill("Get eggs today")
  await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(4, 8))
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(picker.getByRole("button").first()).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await expect(input).toHaveValue("Get eggs today")
  await trigger.press("Enter")
  await picker.getByRole("button", { name: "Alarm" }).click()
  await expect(input).toHaveValue("Get ⏰ today")
  await expect(input).toBeFocused()
  expect(await input.evaluate((field: HTMLTextAreaElement) => field.selectionStart)).toBe(5)
  await input.fill("a".repeat(4999))
  await input.press("End")
  await trigger.click()
  await picker.getByRole("button", { name: "Thumbs up" }).click()
  await expect(input).toHaveValue("a".repeat(4999))
  await expect(page.locator("#td-comment-error")).toBeVisible()
  await input.fill("Milk")
  await expect(page.locator("#td-comment-error")).toBeHidden()
  await trigger.click()
  await input.click()
  await expect(picker).toBeHidden()
  await trigger.click()
  await page.evaluate(() => {
    document.dispatchEvent(new Event("meitheal:board-hidden"))
    document.dispatchEvent(new Event("meitheal:board-verified"))
  })
  await expect(picker).toBeHidden()
  await trigger.click()
  await picker.getByRole("button", { name: "Heart" }).click()
  await expect(input).toHaveValue(/❤️/)
  expect(writes).toBe(0)
})

test("verification restores the discussion and never retries an interrupted comment", async ({
  assigneeFixture: { page, request, headers },
}) => {
  const task = await request.post("/api/tasks", { headers, data: { title: "Groceries" } })
  expect(task.status()).toBe(201)
  const { id, ticket_key } = await task.json()
  await page.goto(`/tickets/${ticket_key}`)
  const input = page.locator("#td-comment-input")
  const send = page.locator("#td-comment-submit")
  await input.fill("One bag")
  await send.click()
  await expect(page.locator("#td-comments")).toContainText("One bag")
  const pending = deferred<void>()
  let posts = 0
  await page.route(`**/api/tasks/${id}/comments`, async route => {
    if (route.request().method() !== "POST") return route.continue()
    posts++
    await pending.promise
    await route.abort().catch(() => {})
  })
  try {
    await input.fill("Save for later")
    await send.click()
    await expect.poll(() => posts).toBe(1)
    await page.evaluate(() => {
      document.dispatchEvent(new Event("meitheal:board-hidden"))
      document.dispatchEvent(new Event("meitheal:board-verified"))
    })
    await expect(send).toBeEnabled()
    await expect(input).toHaveValue("Save for later")
    await expect(page.locator("#td-comment-error")).toContainText("before sending again")
    for (const kind of ["task", "comment"]) {
      const panel = page.locator(`[data-reaction-panel="${kind}"]`)
      await panel.locator("summary").click()
      await expect(panel.locator("[data-reaction-form]")).toBeVisible()
      await panel.locator('[data-reaction-emoji="👍"]').click()
      await expect(panel.locator('[data-reaction-emoji="👍"]')).toHaveAttribute("aria-pressed", "true")
    }
    expect(posts).toBe(1)
  } finally {
    pending.resolve()
  }
})
