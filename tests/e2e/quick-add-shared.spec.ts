import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { expect, test } from "@playwright/test"
import { calendarToday } from "../../apps/web/src/lib/date"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { launchPinBrowser, startCoreFixture } from "../scripts/task-pins-fixture"
import { shouldSkipBrowserSpecs } from "./_helpers"

function shiftDay(day: string, days: number) {
  const date = new Date(day + "T00:00:00Z")
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

test.describe("Quick add reads the same shorthand on the Dashboard and Today", () => {
  test.skip(shouldSkipBrowserSpecs(), "Set E2E_BASE_URL to run browser specs")
  test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable Meitheal fixture")
  test.use({ timezoneId: "Europe/Dublin" })

  for (const surface of [
    { path: "/", input: "#quick-title", defaultDue: null },
    { path: "/today", input: "#quick-add-input", defaultDue: "today" },
  ] as const) {
    test(`${surface.path} parses date, priority and labels`, async ({ page, request, baseURL }) => {
      const headers = { origin: new URL(baseURL!).origin }
      const today = calendarToday("Europe/Dublin")
      const title = `Call the plumber ${randomUUID().slice(0, 6)}`
      const ids: string[] = []
      try {
        await page.goto(surface.path)
        for (const [text, due] of [
          [`${title} tomorrow p1 #repair`, shiftDay(today, 1)],
          [`${title} plain`, surface.defaultDue ? today : null],
        ] as const) {
          const created = page.waitForResponse(r => new URL(r.url()).pathname === "/api/tasks" && r.request().method() === "POST")
          // Today reloads its list after a create; the Dashboard refreshes the queue in place.
          const reloaded = surface.defaultDue ? page.waitForEvent("load") : null
          await page.locator(surface.input).fill(text)
          await page.locator(surface.input).press("Enter")
          expect((await created).status()).toBe(201)
          // Today reloads after a create, so read the saved task back from the list instead of the response body.
          const list = await (await request.get("/api/tasks?sort=created_at&order=desc&limit=20")).json()
          const task = (Array.isArray(list) ? list : list.tasks).find((row: { id: string; title: string }) =>
            row.title.startsWith(title) && !ids.includes(row.id))
          expect(task, `saved task for "${text}"`).toBeTruthy()
          ids.push(task.id)
          if (text.endsWith("#repair")) {
            expect(task).toMatchObject({ title, due_date: due, priority: 1 })
            expect(JSON.parse(task.labels)).toEqual(["repair"])
          } else {
            expect(task.due_date ?? null).toBe(due)
          }
          await reloaded
        }
      } finally {
        for (const id of ids) await request.delete(`/api/tasks/${id}`, { headers })
      }
    })
  }
})

test("Dashboard links to the confirmed Board task through ingress and protects newer drafts", async () => {
  test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires disposable HTTPS ingress")
  const work = await mkdtemp(join(tmpdir(), "meitheal-dashboard-"))
  const child = startCoreFixture(work)
  child.stdout?.resume()
  child.stderr?.resume()
  let browser
  try {
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    const origin = `https://127.0.0.1:${info.port}`
    const app = origin + info.configuredPath
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: {}, serviceWorkers: "block" })
    await context.addCookies([{ name: "feedback-fixture", value: "admin", url: origin }])
    const page = await context.newPage()
    const headers = await currentBoardWriteHeaders(context.request, "household", { origin, "sec-fetch-site": "same-origin" }, app)
    const created = await context.request.post(app + "/api/boards", { headers, data: { name: "Workshop" } })
    expect(created.status(), await created.text()).toBe(201)
    const { id } = await created.json()
    const scoped = await currentBoardWriteHeaders(context.request, id, { origin, "sec-fetch-site": "same-origin" }, app)
    const project = await context.request.post(app + "/api/projects", { headers: scoped, data: { title: "Shelves" } })
    expect(project.status(), await project.text()).toBe(201)
    const projectId = (await project.json()).id
    await page.goto(app + "/?board_id=" + id + "&project_id=" + projectId + "#dashboard-capture")
    const input = page.locator("#quick-title")
    const link = page.locator("#dashboard-capture-result a")
    const submit = page.locator('#quick-add-form button[type="submit"]')
    await input.fill("Measure shelves")
    for (const invalid of [
      { status: 503, json: { error: "Unavailable" } },
      { status: 201, json: {} },
      { status: 201, json: { id: "other", board_id: "household" } },
    ]) {
      await page.route("**/api/tasks", route => route.fulfill(invalid), { times: 1 })
      const failed = page.waitForResponse(r => r.url() === app + "/api/tasks" && r.request().method() === "POST")
      await input.press("Enter")
      await failed
      await expect(submit).toBeEnabled()
      await expect(link).toHaveCount(0)
      await expect(input).toHaveValue("Measure shelves")
      await expect(page.locator("#dashboard-stat-open-count")).toHaveText("0")
    }

    let posts = 0
    await page.route("**/api/tasks", async route => {
      posts++
      expect(route.request().postDataJSON().project_id).toBe(projectId)
      await expect(submit).toBeDisabled()
      await input.fill("Cut timber")
      await input.press("Enter")
      await route.continue()
    })
    const response = page.waitForResponse(r => r.url() === app + "/api/tasks" && r.request().method() === "POST")
    await input.press("Enter")
    const saved = await response
    expect(saved.status(), await saved.text()).toBe(201)
    const task = await saved.json()
    await expect(link).toHaveAttribute("href", app + "/tickets/" + task.ticket_key + "?board_id=" + id)
    await expect(link).toContainText("Measure shelves")
    await expect(input).toHaveValue("Cut timber")
    await expect(input).toBeFocused()
    await expect(page.locator("#dashboard-stat-open-count")).toHaveText("1")
    await expect(page.locator('#task-list .kanban-card[data-id="' + task.id + '"]')).toHaveCount(1)
    expect(posts).toBe(1)

    const dashboard = page.url()
    await link.press("Enter")
    await expect(page.locator("#td-title")).toHaveValue("Measure shelves")
    await page.keyboard.press("Escape")
    await expect(link).toBeFocused()
    await expect(page).toHaveURL(dashboard)
    await expect(input).toHaveValue("Cut timber")
    await page.unroute("**/api/tasks")
    await page.route("**/api/tasks", async route => {
      const result = await route.fetch()
      const { id } = await result.json()
      await route.fulfill({ response: result, json: { id } })
    }, { times: 1 })
    await page.route("**/*dashboardQueueRefresh*", route => route.fulfill({ status: 503 }))
    const refresh = page.waitForResponse(r => r.url().includes("dashboardQueueRefresh"))
    const minimal = page.waitForResponse(r => r.url() === app + "/api/tasks" && r.request().method() === "POST")
    await input.press("Enter")
    const fallback = await (await minimal).json()
    const refreshResult = await refresh
    expect(refreshResult.status()).toBe(503)
    expect(new URL(refreshResult.url()).searchParams.get("project_id")).toBe(projectId)
    await expect(link).toHaveAttribute("href", app + "/tickets/" + fallback.id + "?board_id=" + id)
    await expect(page.locator("#dashboard-stat-open-count")).toHaveText("1")
    await expect(link).toContainText("Cut timber")
    await link.press("Enter")
    await expect(page.locator("#task-detail-overlay")).toBeVisible()
    await expect(page.locator("#td-title")).toHaveValue("Cut timber")
  } finally {
    await browser?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit")
      child.kill()
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
})

test.describe("Quick Add dialog", () => {
  test.skip(shouldSkipBrowserSpecs(), "Requires a local browser fixture")
  test.use({ serviceWorkers: "block", reducedMotion: "reduce" })

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("meitheal-workspace-v1:browser", JSON.stringify({ capture: "quick" })))
    await page.goto("/?view=dashboard")
    await page.locator("#dashboard-bar-new-task").click()
    await expect(page.locator("#workspace-quick-title")).toBeFocused()
    await expect(page.locator("#workspace-quick-add-subtitle")).toHaveText("Board: Household")
  })

  test("help keeps the draft, restores focus and passes a shopping example into the full form", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 660 })
    const modal = page.locator("#workspace-quick-add")
    const input = modal.getByRole("textbox")
    const toggle = modal.getByRole("button", { name: "Quick add examples" })
    const guide = modal.getByRole("dialog", { name: "Quick add examples" })
    const shopping = guide.getByRole("button", { name: /shopping: 2x milk/ })
    await input.fill("Keep the shelf measurements")
    await toggle.press("Enter")
    await expect(guide.getByRole("button", { name: "Close quick add guide" })).toBeFocused()
    await expect(shopping).toBeDisabled()
    expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true)
    await page.keyboard.press("Escape")
    await expect(toggle).toBeFocused()
    await expect(input).toHaveValue("Keep the shelf measurements")
    await page.keyboard.press("Escape")
    await expect(modal).toHaveCount(0)
    await expect(page.locator("#qa-help-popover-workspace-quick-title")).toHaveCount(0)
    await page.locator("#dashboard-bar-new-task").click()
    await toggle.click()
    await shopping.click()
    await expect(input).toHaveValue("shopping: 2x milk, eggs, sourdough")
    await expect(input).toBeFocused()
    await modal.getByRole("button", { name: "Open full task form" }).click()
    await expect(page.locator("#new-task-title-input")).toHaveValue("Shopping")
    await expect(page.locator("#nt-shopping-items-list > li")).toHaveCount(3)
    await expect(page.getByRole("spinbutton", { name: "Quantity for milk" })).toHaveValue("2")
  })

  test("the full form receives the date, priority and tags shown in the preview", async ({ page }) => {
    await page.locator("#workspace-quick-title").fill("Fit a shelf 2031-07-14 !! #repairs")
    await expect(page.locator("[data-quick-add-preview]")).toContainText("Due 2031-07-14 · P1 · #repairs")
    await page.locator("[data-quick-add-full]").click()
    await expect(page.locator("#new-task-title-input")).toHaveValue("Fit a shelf")
    await expect(page.locator("#nt-contextual-due")).toHaveValue("2031-07-14")
    await expect(page.locator("#new-task-priority")).toHaveValue("1")
    await expect(page.locator("#new-task-label-picker-value")).toHaveValue('["repairs"]')
  })

  for (const [label, json] of [["missing ID", {}], ["wrong Board", { id: "other", board_id: "another" }]] as const) {
    test(`an unconfirmed response with ${label} keeps text available for copying`, async ({ page }) => {
      await page.route("**/api/tasks", route => route.fulfill({ status: 201, json }))
      const input = page.locator("#workspace-quick-title")
      await input.fill("Pick up the parcel")
      await input.press("Enter")
      await expect(page.locator("[data-quick-add-error]")).toContainText("Check your tasks")
      await expect(input).toHaveValue("Pick up the parcel")
      await expect(input).not.toBeEditable()
      await expect(page.locator("[data-quick-add-full]")).toBeDisabled()
      await page.locator("[data-quick-add-cancel]").click()
      await expect(input).toHaveCount(0)
    })
  }
})
