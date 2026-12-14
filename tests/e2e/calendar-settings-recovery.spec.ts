import { expect, test } from "@playwright/test"
import { deferred } from "./_helpers"

test.skip(!process.env.E2E_BASE_URL, "Requires a disposable App server")
test.use({ serviceWorkers: "block" })

test("Calendar Settings keeps an incomplete CalDAV draft and HA edits made during a save", async ({ page }) => {
  const submitted: number[] = []
  const release = deferred<void>()
  let profileWrites = 0
  await page.route("**/api/integrations/calendar/status", route => route.fulfill({ json: { calendars: [] } }))
  await page.route("**/api/integrations/calendar/caldav-credentials", route => {
    if (route.request().method() === "POST") profileWrites++
    return route.fulfill({ json: { configured: false } })
  })
  await page.route("**/api/integrations/calendar/sync", async route => {
    const { action, interval_ms } = route.request().postDataJSON()
    expect(action).toBe("configure")
    submitted.push(interval_ms)
    if (submitted.length === 1) await release.promise
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  await page.locator("#caldav-details summary").click()
  const url = page.locator("#caldav-url")
  const interval = page.locator("#cal-sync-interval")
  const save = page.locator("#save-cal")
  await url.fill("https://calendar.example/unfinished")
  await interval.selectOption("60000")
  try {
    await save.click()
    await expect.poll(() => submitted).toEqual([60000])
    await interval.selectOption("900000")
  } finally { release.resolve() }
  await expect(save).toBeEnabled()
  await expect(page.getByText("Home Assistant settings saved. Enter all three CalDAV fields to save the profile.", { exact: true })).toBeVisible()
  await expect(url).toHaveValue("https://calendar.example/unfinished")
  await save.click()
  await expect.poll(() => submitted).toEqual([60000, 900000])
  await expect(save).toBeEnabled()
  await save.click()
  await expect(save).toBeEnabled()
  expect(submitted).toEqual([60000, 900000])
  expect(profileWrites).toBe(0)
})

test("Calendar Settings clears only a submitted password if the account changes during a save", async ({ page }) => {
  const releases = [deferred<void>(), deferred<void>()]
  const accounts: string[] = []
  await page.route("**/api/integrations/calendar/status", route => route.fulfill({ json: { calendars: [] } }))
  await page.route("**/api/integrations/calendar/caldav-credentials", async route => {
    if (route.request().method() === "POST") {
      accounts.push(route.request().postDataJSON().username)
      await releases[accounts.length - 1]?.promise
    }
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  await page.locator("#caldav-details summary").click()
  const save = page.locator("#save-cal")
  const username = page.locator("#caldav-username")
  const password = page.locator("#caldav-password")
  await page.locator("#caldav-url").fill("https://calendar.example/isolated")
  await username.fill("first")
  await password.fill("first-fixture")
  try {
    await save.click()
    await expect.poll(() => accounts).toEqual(["first"])
    await username.fill("second")
  } finally { releases[0].resolve() }
  await expect(save).toBeEnabled()
  await expect(username).toHaveValue("second")
  await expect(password).toHaveValue("")
  await password.fill("second-fixture")
  try {
    await save.click()
    await expect.poll(() => accounts).toEqual(["first", "second"])
    await password.fill("new-fixture")
  } finally { releases[1].resolve() }
  await expect(save).toBeEnabled()
  await expect(password).toHaveValue("new-fixture")
})

test("Calendar Settings saves a profile before status recovers and retries only the read", async ({ page }) => {
  let reads = 0
  const writes: string[] = []
  await page.route("**/api/integrations/calendar/status", route => ++reads <= 2
    ? route.fulfill({ status: 503, json: {} })
    : route.fulfill({ json: { calendars: [{ entity_id: "calendar.school", friendly_name: "School" }] } }))
  await page.route("**/api/integrations/calendar/caldav-credentials", route => {
    if (route.request().method() === "POST") writes.push(route.request().postDataJSON().action)
    return route.fulfill({ json: { ok: true } })
  })
  await page.route("**/api/integrations/calendar/sync", route => {
    writes.push(route.request().postDataJSON().action)
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  const retry = page.locator("#cal-retry")
  await expect(retry).toBeVisible()
  await expect(page.locator("#cal-sync-interval")).toBeDisabled()
  await page.locator("#caldav-details summary").click()
  await page.locator("#caldav-url").fill("https://calendar.example/isolated")
  await page.locator("#caldav-username").fill("test")
  await page.locator("#caldav-password").fill("fixture")
  await page.locator("#save-cal").click()
  await expect(page.locator("#caldav-password")).toHaveValue("")
  await expect(page.locator("#save-cal")).toBeEnabled()
  await expect(page.getByText("Calendar settings saved", { exact: true })).toBeVisible()
  await expect(page.locator("#cal-status")).toHaveText("Status unavailable")
  await retry.click()
  await expect(retry).toBeHidden()
  await expect(page.locator("#cal-sync-interval")).toBeEnabled()
  await expect(page.locator("#cal-entities-list")).toContainText("School")
  expect(writes).toEqual(["save"])
  expect(reads).toBe(3)
})

test("Calendar Settings preserves independent approvals, ignores stale reads and keeps a custom interval", async ({ page }) => {
  const commands: Record<string, unknown>[] = []
  const held = deferred<void>()
  const release = deferred<void>()
  let reads = 0
  await page.route("**/api/integrations/calendar/status", async route => {
    const read = ++reads
    if (read === 2) { held.resolve(); await release.promise }
    if (read === 4) return route.fulfill({ status: 503, json: {} })
    const beforePause = read < 3
    return route.fulfill({ json: {
      calendars: [],
      destinations: [
        { id: "draft", generation: read >= 5 ? 2 : 1, label: "Draft", approvedIntervalMs: 120000 },
        { id: "active", generation: beforePause ? 1 : 2, label: "Active", approvedIntervalMs: beforePause ? 0 : null },
      ],
      sync: { entities: beforePause ? [{
        source: "caldav", bindingId: "active", generation: 1, syncIntervalMs: 0, syncMode: "import",
      }] : [] },
    } })
  })
  await page.route("**/api/integrations/calendar/sync", route => {
    commands.push(route.request().postDataJSON())
    return route.fulfill({ json: {
      ok: true, message: "Finished", unsupportedCollections: 1, collections: [{ id: "shared", name: "Shared" }],
    } })
  })
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  await page.locator("#caldav-details summary").click()
  const controls = page.locator("#caldav-destinations")
  const draft = controls.getByRole("group", { name: /Draft/ })
  const active = controls.getByRole("group", { name: /Active/ })
  const sync = page.locator("#test-cal")
  await expect(draft.locator("[data-action=disable]")).toBeVisible()
  await expect(draft.getByText(/import is not running/)).toBeVisible()
  await draft.locator("[data-action=discover]").click()
  await expect(draft.getByText(/do not support calendar events/)).toBeVisible()
  await draft.getByRole("checkbox", { name: "Shared" }).check()
  await expect(draft.locator("select")).toHaveValue("120000")
  try {
    await sync.click()
    await held.promise
    await active.locator("[data-action=disable]").click()
    await expect(page.locator("#cal-status")).toHaveText("0 registered")
    await expect(sync).toBeDisabled()
  } finally { release.resolve() }
  await expect(sync).not.toHaveAttribute("aria-busy", "true")
  await expect(sync).toBeDisabled()
  await expect(active.locator("[data-action=disable]")).toBeHidden()
  await expect(draft.getByRole("checkbox", { name: "Shared" })).toBeChecked()
  await draft.locator("[data-action=enable]").click()
  await expect(page.locator("#cal-retry")).toBeVisible()
  await expect(controls).toBeHidden()
  await page.locator("#cal-retry").click()
  await expect(draft.locator("[data-action=disable]")).toBeVisible()
  await expect(draft.locator("select")).toBeHidden()
  expect(commands.map(command => command.action)).toEqual(["discover", "sync", "disable", "enable"])
  expect(commands.at(-1)).toMatchObject({ binding_id: "draft", generation: 1, interval_ms: 120000, collections: ["shared"] })
})

test("Calendar Settings shows the export-only source in Irish and leaves inbound sync disabled", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "meitheal-locale", value: "ga", url: baseURL! }])
  await page.route("**/api/integrations/calendar/status", route => route.fulfill({ json: {
    calendars: [{ entity_id: "calendar.work", friendly_name: "Work" }],
    sync: { entities: [{ source: "ha", entityId: "calendar.work", syncMode: "export" }] },
  } }))
  await page.goto("/settings#connections-settings")
  await page.locator("#integration-calendar .integration-card__header").click()
  await expect(page.locator("#cal-sources")).toContainText("Easpórtáil amháin")
  await expect(page.locator("#test-cal")).toBeDisabled()
})

test("a legacy HA interval can be saved when only another preference changes", async ({ page }) => {
  await page.route("**/api/settings", async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), calendar_sync_interval_ms: "30000", calendar_sync_mode: "import" } })
  })
  await page.route("**/api/integrations/calendar/status", route => route.fulfill({ json: { calendars: [] } }))
  const submitted: number[] = []
  await page.route("**/api/integrations/calendar/sync", async route => {
    expect(route.request().postDataJSON().sync_mode).toBe("import")
    submitted.push(route.request().postDataJSON().interval_ms)
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  await expect(page.locator("#cal-sync-interval")).toHaveValue("60000")
  await expect(page.locator("#cal-sync-direction")).toHaveValue("import")
  await page.locator("#cal-manual-push").click()
  await page.locator("#save-cal").click()
  await expect.poll(() => submitted).toEqual([60000])
})

test("the destination limit explains how to retry and retains the selection", async ({ page }) => {
  await page.route("**/api/integrations/calendar/status", route => route.fulfill({ json: {
    calendars: [{ entity_id: "calendar.school", friendly_name: "School" }],
  } }))
  await page.route("**/api/integrations/calendar/sync", route => route.fulfill({
    status: 400, json: { type: "https://meitheal.local/problems/calendar-limit" },
  }))
  await page.goto("/settings#connections-settings")
  await page.getByRole("button", { name: /^Calendar Sync / }).click()
  const toggle = page.locator(".cal-entity-toggle").first()
  await toggle.check()
  await page.locator("#save-cal").click()
  await expect(page.getByText(/Disable an unused destination and save again/).first()).toBeVisible()
  await expect(toggle).toBeChecked()
  await expect(page.locator("#save-cal")).toBeEnabled()
})
