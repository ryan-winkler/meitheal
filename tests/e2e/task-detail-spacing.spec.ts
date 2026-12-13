import { expect } from "@playwright/test"
import { test } from "../helpers/stored-assignee-fixture"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal fixture")

test("event details follow the open ticket and the header stays reachable on a phone", async ({
  assigneeFixture: { page, request, headers },
}) => {
  const ordinary = await request.post("/api/tasks", { headers, data: { title: "Shopping", task_kind: "shopping_item" } })
  const place = await request.post("/api/tasks", { headers, data: { title: "Meet up", custom_fields: { location: "Library" } } })
  expect(ordinary.status()).toBe(201)
  expect(place.status()).toBe(201)
  const { id, ticket_key } = await ordinary.json()
  let writes = 0
  page.on("request", req => {
    if (req.method() !== "GET" && req.url().includes(`/api/tasks/${id}`)) writes++
  })
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/tickets/${ticket_key}`)
  await expect(page.locator("#td-title")).toHaveValue("Shopping")
  const details = page.locator("#td-event-schedule")
  const location = page.locator("#td-event-location")
  await expect(location).toBeHidden()
  await expect(page.locator("#td-labels")).toBeHidden()
  await details.locator("summary").click()
  await expect(location).toBeVisible()
  await details.locator("summary").click()
  await expect(location).toBeHidden()
  await page.locator("#td-section-comments").evaluate(node => node.scrollIntoView())
  await expect(page.locator("#td-close")).toBeInViewport()
  await expect(page.locator("#td-comment-input")).toBeInViewport()
  expect(await page.locator("#td-loaded-content").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  expect(writes).toBe(0)
  await page.evaluate(id => window.openTaskDetail?.(id), (await place.json()).id)
  await expect(location).toBeVisible()
  await expect(location).toHaveValue("Library")
  await page.evaluate(id => window.openTaskDetail?.(id), id)
  await expect(page.locator("#td-title")).toHaveValue("Shopping")
  await expect(location).toBeHidden()
})

for (const rich of [false, true]) {
  test(`blank description stays editable with ${rich ? "HugeRTE" : "the local fallback"}`, async ({
    assigneeFixture: { page, request, headers },
  }) => {
    const task = await request.post("/api/tasks", { headers, data: { title: "Describe this" } })
    expect(task.status()).toBe(201)
    await page.goto("/tasks")
    if (rich) await page.addScriptTag({ url: "/vendor/hugerte/hugerte.min.js" })
    await expect.poll(() => page.evaluate(() => typeof window.openTaskDetail)).toBe("function")
    await page.evaluate(id => window.openTaskDetail?.(id), (await task.json()).id)
    const container = page.locator("#td-desc-edit-container")
    const surface = container.locator(rich ? ".tox.tox-hugerte" : ".md-visual-fallback")
    if (rich) await expect(container.locator("iframe")).toBeVisible()
    await expect(surface).toHaveCSS("height", "96px")
    await container.getByRole("tab", { name: "Preview" }).click()
    await page.locator("#td-close").focus()
    await container.getByRole("tab", { name: "Visual" }).click()
    await expect(surface).toBeVisible()
    await expect.poll(() => surface.evaluate(node => node.clientHeight)).toBeGreaterThan(96)
    await container.getByRole("tab", { name: "Markdown" }).click()
    await page.locator("#td-description").fill("Keep this draft")
    await page.locator("#td-close").focus()
    await expect(page.locator("#td-description")).toHaveValue("Keep this draft")
  })
}
