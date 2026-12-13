import { request as httpRequest } from "node:http"
import { expect, test } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

test.skip(!process.env.E2E_BASE_URL, "Requires a disposable App server")
test.use({ serviceWorkers: "block" })

test("Calendar Settings saves CalDAV through the current Board session", async ({ page, request }) => {
  test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the disposable App fixture")
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  await page.locator("#caldav-details summary").click()
  await page.locator("#caldav-url").fill("https://calendar.example/dav")
  await page.locator("#caldav-username").fill("fixture-calendar")
  await page.locator("#caldav-password").fill("fixture-only-password")
  const saved = page.waitForResponse(response =>
    response.request().method() === "POST" &&
    new URL(response.url()).pathname.endsWith("/api/integrations/calendar/caldav-credentials"),
  )
  await page.locator("#save-cal").click()
  const receipt = await saved
  expect(receipt.status()).toBe(200)
  expect(receipt.request().headers()["x-meitheal-board-id"]).toBe("household")
  const persisted = await request.get("/api/integrations/calendar/caldav-credentials")
  expect(await persisted.json()).toEqual({
    ok: true, configured: true, url: "https://calendar.example/dav", username: "fixture-calendar",
  })
})

test("To-do selection hydrates JSON arrays and legacy single entity IDs", async ({ page }) => {
  let saved: unknown = '["todo.shopping","todo.household"]'
  let syncEnabled: unknown
  await page.route("**/api/settings", async route => {
    if (route.request().method() !== "GET") return route.continue()
    const response = await route.fetch()
    return route.fulfill({ response, json: { ...await response.json(), todo_entities: saved, todo_sync_enabled: syncEnabled } })
  })
  await page.route("**/api/todo", route => route.fulfill({ json: { ok: true, entities: [
    { entity_id: "todo.shopping", friendly_name: "Shopping", state: "2", sync: null },
    { entity_id: "todo.household", friendly_name: "Household", state: "1", sync: null },
  ] } }))
  await page.goto("/settings#integrations-settings")
  await expect(page.locator('.todo-entity-toggle:checked')).toHaveCount(2)
  saved = "todo.household"
  await page.reload()
  await expect(page.locator('.todo-entity-toggle:checked')).toHaveCount(1)
  await expect(page.locator('.todo-entity-toggle[value="todo.household"]')).toBeChecked()
  for (const value of ["null", null, "[]"]) {
    saved = value
    await page.reload()
    await expect(page.locator('.todo-entity-toggle:checked')).toHaveCount(value === "[]" ? 0 : 1)
    if (value !== "[]") await expect(page.locator('.todo-entity-toggle[value="todo.shopping"]')).toBeChecked()
  }
  for (const value of [false, "false"]) {
    saved = "null"
    syncEnabled = value
    await page.reload()
    await expect(page.locator("#todo-enabled")).not.toBeChecked()
    await expect(page.locator('.todo-entity-toggle[value="todo.shopping"]')).toBeChecked()
  }
})

test("Task AI handoff explains an invalid saved URL without opening a provider", async ({ page, request, context, baseURL }) => {
  const headers = await currentBoardWriteHeaders(request, "household", {})
  const created = await request.post("/api/tasks", { headers, data: { title: "Invalid AI URL fixture" } })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  let opens = 0
  page.on("popup", () => opens++)
  await page.route("**/api/ha/assist", route => route.fulfill({ status: 503, json: { error: "Unavailable" } }))
  let provider: unknown = "custom"
  let providerFailure = false
  await page.addInitScript(() => {
    const state = window as unknown as { handoffUrls: string[] }
    state.handoffUrls = []
    window.open = url => { state.handoffUrls.push(String(url)); return null }
  })
  const handoffs = () => page.evaluate(() => (window as unknown as { handoffUrls: string[] }).handoffUrls)
  let configured: unknown = "javascript:alert(1)"
  await page.route(url => url.pathname.endsWith("/api/settings") && url.searchParams.get("key") === "ai-provider" && url.searchParams.get("handoff") === "1", route => route.fulfill(providerFailure ? { status: 503, json: { error: "Fixture unavailable" } } : { json: { key: "ai-provider", value: provider, canUseAssist: provider === "ha_llm", url: provider === "custom" ? configured : "https://chatgpt.com/" } }))
  try {
    await page.goto(`/tickets/${id}`)
    await expect(page.locator("#td-title")).toHaveValue("Invalid AI URL fixture")
    for (const value of ["javascript:alert(1)", "", null, undefined]) {
      configured = value
      await page.locator("#td-ask-ai").click()
      await expect(page.getByText("The saved AI URL is invalid. Open Settings → Automation & AI to correct it.", { exact: true })).toBeVisible()
      expect(opens).toBe(0)
      expect(await handoffs()).toEqual([])
      await page.locator(".toast-dismiss").last().click()
      await expect(page.locator(".toast")).toHaveCount(0)
    }
    configured = ""
    await page.evaluate(() => localStorage.setItem("meitheal-locale", "ga"))
    await context.addCookies([{ name: "meitheal-locale", value: "ga", url: baseURL! }])
    await page.goto(`/tickets/${id}`)
    await page.locator("#td-ask-ai").click()
    await expect(page.getByText("Tá an URL IS sábháilte neamhbhailí. Oscail Socruithe → Automation & AI chun é a cheartú.", { exact: true })).toBeVisible()
    expect(opens).toBe(0)
    expect(await handoffs()).toEqual([])
    await page.locator(".toast-dismiss").last().click()
    await expect(page.locator(".toast")).toHaveCount(0)
    providerFailure = true
    await page.locator("#td-ask-ai").click()
    await expect(page.getByText("Níorbh fhéidir soláthraí bailí IS a léamh. Seiceáil Socruithe → Automation & AI agus bain triail eile as.", { exact: true })).toBeVisible()
    expect(await handoffs()).toEqual([])
    await page.locator(".toast-dismiss").last().click()
    await expect(page.locator(".toast")).toHaveCount(0)
    providerFailure = false
    provider = "ha_llm"
    await page.locator("#td-ask-ai").click()
    await expect(page.getByText("Níl Assist Home Assistant ar fáil. Athcheangail é agus bain triail eile as.", { exact: true })).toBeVisible()
    expect(await handoffs()).toEqual([])
    await page.locator(".toast-dismiss").last().click()
    await expect(page.locator(".toast")).toHaveCount(0)
    provider = null
    await page.locator("#td-ask-ai").click()
    await expect(page.getByRole("link", { name: "Oscail an soláthraí" })).toHaveAttribute("href", "https://chatgpt.com/")
    await page.locator("#confirm-cancel").click()
    await expect(page.locator("#meitheal-confirm-overlay")).toHaveCount(0)
    provider = "custom"
    configured = "http://127.0.0.1:4999/"
    await page.locator("#td-ask-ai").click()
    await expect(page.getByRole("link", { name: "Oscail an soláthraí" })).toHaveAttribute("href", "http://127.0.0.1:4999/")
    await expect(page.getByRole("link", { name: "Oscail an soláthraí" })).toHaveAttribute("rel", "noopener noreferrer")
    expect(await handoffs()).toEqual([])
  } finally {
    expect((await request.delete(`/api/tasks/${id}`, { headers, data: {} })).status()).toBe(204)
  }
})


test("Saturday week starts apply immediately after a regional Settings save", async ({ page, request }) => {
  const previous = (await (await request.get("/api/settings?key=week_start")).json()).value ?? "monday"
  try {
    expect((await request.put("/api/settings", { data: { key: "week_start", value: "saturday" } })).status()).toBe(200)
    await page.goto("/tasks?view=calendar#calendar")
    const firstDay = page.locator("#tasks-view-calendar .cal-header").first()
    await expect(firstDay.locator(".cal-header__full")).toHaveText("Sat")
    await expect(firstDay.locator(".cal-header__short")).toHaveText("S")
  } finally {
    expect((await request.put("/api/settings", { data: { key: "week_start", value: previous } })).status()).toBe(200)
  }
})


test("standalone handoff settings reject untrusted peers and forged household identity", async ({ request, baseURL }) => {
  for (const key of ["ai-provider", "ai-custom-url"]) {
    expect((await request.get(`/api/settings?key=${key}`)).status()).toBe(200)
    for (const identity of [{}, { "x-ingress-path": "/forged", "x-remote-user-id": "fake-household", "x-remote-user-groups": "system-admin" }]) {
      const status = await new Promise<number>((resolve, reject) => {
        // A second loopback address exercises an actual peer outside the local-admin allowlist.
        const probe = httpRequest(new URL(`/api/settings?key=${key}`, baseURL!), {
          localAddress: "127.0.0.2", headers: { host: "untrusted.example", ...identity },
        }, response => {
          response.resume()
          response.on("end", () => resolve(response.statusCode ?? 0))
        })
        probe.on("error", reject)
        probe.setTimeout(3000, () => probe.destroy(new Error("Standalone probe timed out")))
        probe.end()
      })
      expect(status).toBe(403)
    }
  }
})

test("Calendar Settings imports only checked CalDAV collections and keeps HA setup separate", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const commands: Record<string, unknown>[] = []
  let active = false
  let unsupportedRule = false
  let generation = 1
  const destination = "family-test"
  await page.route("**/api/integrations/calendar/status", async route => {
    expect(route.request().headers()["x-meitheal-board-id"]).toBe("household")
    await route.fulfill({ json: {
      calendars: [{ entity_id: "calendar.school", friendly_name: "School" }, { entity_id: "calendar.sport", friendly_name: "Sport" }],
      destinations: [{ id: destination, generation, label: "Family" }],
      sync: { entities: active ? [{
        source: "caldav", bindingId: destination, generation, syncIntervalMs: 0, syncMode: "import",
        lastSuccessAt: null, committed: unsupportedRule ? 1 : null, unsupportedRule,
        lastSyncError: unsupportedRule ? "Unsupported calendar rule" : null,
      }] : [] },
    } })
  })
  await page.route("**/api/integrations/calendar/sync", async route => {
    const command = route.request().postDataJSON()
    commands.push(command)
    if (command.action === "sync") {
      unsupportedRule = !unsupportedRule
      return unsupportedRule
        ? route.fulfill({ status: 502, json: { ok: false, partial: true, message: "Calendar sync incomplete" } })
        : route.fulfill({ json: { ok: true, message: "Calendar sync complete" } })
    }
    if (command.action === "enable" || command.action === "disable") {
      active = command.action === "enable"
      generation++
    }
    await route.fulfill({ json: { ok: true, collections: [{ id: "shared", name: "Shared" }, { id: "office", name: "Office" }] } })
  })
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  await page.locator("#caldav-details summary").click()
  const controls = page.locator("#caldav-destinations")
  await controls.getByRole("button", { name: "Choose collections" }).click()
  await expect(controls.locator("input:checked")).toHaveCount(0)
  await controls.getByRole("checkbox", { name: "Shared" }).check()
  await controls.locator("[data-action=enable]").click()
  await expect(page.locator("#cal-sources")).toContainText("Manual only")
  expect(commands).toMatchObject([
    { action: "discover", binding_id: destination, generation: 1 },
    { action: "enable", binding_id: destination, generation: 1, interval_ms: 0, collections: ["shared"] },
  ])
  const sources = page.locator("#cal-sources")
  const sync = sources.getByRole("button", { name: /Sync now/i })
  await sync.click()
  await expect(sources).toContainText("Manual only · 1 saved · Incomplete")
  await expect(sources).toContainText("Only explicit dates are available")
  await expect(page.locator("#cal-sync-result")).toContainText("Calendar sync incomplete")
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await sync.click()
  await expect(sources).not.toContainText("Only explicit dates are available")
  await expect(page.locator("#cal-sync-result")).toHaveText("Calendar sync complete")
  const beforeHA = commands.length
  const profiles: string[] = []
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/calendar/caldav-credentials")) profiles.push(r.method())
  })
  await page.locator("#cal-enable-all").click()
  await page.locator("#cal-sync-interval").selectOption("0")
  await page.locator("#save-cal").click()
  await expect.poll(() => commands.at(-1)).toMatchObject({
    action: "configure", entities: ["calendar.school", "calendar.sport"], interval_ms: 0,
  })
  await expect(page.locator("#save-cal")).toBeEnabled()
  expect(commands.at(-1)).not.toHaveProperty("entity_id")
  expect(commands.slice(beforeHA).map(command => command.action)).toEqual(["configure"])
  expect(profiles).toEqual([])
  await expect(page.locator("#cal-sources")).toContainText("Manual only")
  await expect(page.locator("#cal-status")).toHaveText("1 registered")
  await controls.locator("[data-action=disable]").click()
  await expect(page.locator("#cal-status")).toHaveText("0 registered")
  expect(commands.at(-1)).toMatchObject({ action: "disable", binding_id: destination, generation: 2 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
