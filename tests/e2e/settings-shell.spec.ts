import { expect, test, type Page } from "@playwright/test"
import { shouldSkipBrowserSpecs } from "./_helpers"
import { SETTINGS_SECTION_IDS } from "../../apps/web/src/lib/settings-section-ids"

const sections = [
  ["look-and-feel-settings", "Look & Feel"],
  ["language-time-settings", "Language & Time"],
  ["navigation-settings", "Navigation & Shortcuts"],
  ["tasks-boards-settings", "Tasks & Boards"],
  ["people-notifications-settings", "People & Notifications"],
  ["scoring-settings", "Scoring & Rules"],
  ["ai-agents-settings", "AI & Agent Access"],
  ["connections-settings", "Connected Services"],
  ["app-pwa-settings", "App & Companion"],
  ["backups-reset-settings", "Backups & Reset"],
] as const

async function openSettings(page: Page, fragment = ""): Promise<void> {
  await page.goto(`/settings${fragment}`)
  await expect(page.locator("#settings-panels")).not.toHaveAttribute("inert", "")
  await expect(page.getByRole("heading", { name: "Settings", exact: true, level: 1 })).toBeVisible()
}

async function openSettingsSearch(page: Page) {
  await page.getByRole("button", { name: "Search settings", exact: true }).click()
  const search = page.getByRole("dialog", { name: "Universal Search" })
  await expect(search.getByRole("tab", { name: "Settings", selected: true })).toBeVisible()
  return search
}

test.describe("Settings Shell", () => {
  test.skip(shouldSkipBrowserSpecs(), "Set E2E_BASE_URL to run browser specs")
  test.use({ serviceWorkers: "block" })

  test("all sections use durable links and report the current location", async ({ page }) => {
    await openSettings(page)
    const directory = page.getByRole("navigation", { name: "Sections" })
    for (const [id, label] of sections) {
      const link = directory.getByRole("link", { name: label, exact: true })
      await expect(link).toHaveAttribute("href", `#${id}`)
      await link.click()
      await expect(page).toHaveURL(new RegExp(`#${id}$`))
      await expect(page.getByRole("heading", { name: label, exact: true, level: 2 })).toBeFocused()
      await expect(link).toHaveAttribute("aria-current", "location")
      await expect(page.locator("[data-settings-shell-section]:visible")).toHaveCount(1)
    }
    await page.goBack()
    await expect(directory.getByRole("link", { name: "App & Companion" })).toHaveAttribute("aria-current", "location")
    await page.goForward()
    await expect(directory.getByRole("link", { name: "Backups & Reset" })).toHaveAttribute("aria-current", "location")
  })

  test("legacy settings hash aliases route to the new single-job sections", async ({ page }) => {
    const aliases = [
      ["personal-settings", "look-and-feel-settings", "Look & Feel"],
      ["general-settings", "navigation-settings", "Navigation & Shortcuts"],
      ["workflow-settings", "tasks-boards-settings", "Tasks & Boards"],
      ["users-settings", "people-notifications-settings", "People & Notifications"],
      ["rules-lenses-settings", "scoring-settings", "Scoring & Rules"],
      ["automation-ai-settings", "ai-agents-settings", "AI & Agent Access"],
      ["integrations-settings", "connections-settings", "Connected Services"],
      ["danger-zone-settings", "backups-reset-settings", "Backups & Reset"],
    ] as const
    for (const [legacyId, canonicalId, label] of aliases) {
      await openSettings(page, `#${legacyId}`)
      await expect(page.locator(`#${canonicalId}`)).toBeVisible()
      await expect(page.locator(`[data-settings-nav="${canonicalId}"]`).first()).toHaveAttribute("aria-current", "location")
      await expect(page.getByRole("heading", { name: label, exact: true, level: 2 })).toBeVisible()
    }
    await openSettings(page, "#appearance-settings")
    await expect(page.locator("#look-and-feel-settings")).toBeVisible()
    await expect(page.getByRole("heading", { name: "Look & Feel", exact: true, level: 2 })).toBeFocused()
  })

  test("agent handoff shows its current status and links to Review", async ({ page }) => {
    await openSettings(page, "#ai-agents-settings")
    await expect(page.getByRole("heading", { name: "Agent handoff", exact: true })).toBeVisible()
    await expect(page.getByText("A current Home Assistant administrator reviews agent proposals before their changes apply.", { exact: true })).toBeVisible()
    await expect(page.getByRole("link", { name: "Open Review" })).toHaveAttribute("href", "/review")
    await expect(page.getByRole("checkbox", { name: "Allow Bot Proposals" })).toHaveCount(0)
  })

  test("search jumps directly to matching anchors", async ({ page }) => {
    await openSettings(page)
    const search = await openSettingsSearch(page)
    const searchInput = search.getByRole("combobox")

    await searchInput.fill("theme")
    await expect(search.locator(".search-hub-item.is-selected .search-hub-item-title")).toHaveText("Theme")

    await searchInput.press("Enter")

    await expect(page).toHaveURL(/#theme-select$/)
    await expect(page.locator("#theme-select")).toBeFocused()
    await expect(page.locator('[data-settings-nav="look-and-feel-settings"]').first()).toHaveAttribute(
      "aria-current",
      "location",
    )
  })

  test("report a problem opens the Help card without leaving Settings", async ({ page }) => {
    await openSettings(page)
    const search = await openSettingsSearch(page)
    const input = search.getByRole("combobox")
    await input.fill("report a problem")
    await expect(search.locator(".search-hub-item.is-selected .search-hub-item-title")).toHaveText("Help & Support")
    await input.press("Enter")
    await expect(page).toHaveURL(/#help-support-card$/)
    await expect(page.locator("#help-support-card")).toBeFocused()
    await expect(page.getByRole("link", { name: "Report a problem", exact: true })).toBeVisible()
  })

  test("dismissing Settings search resets the query and restores launcher focus", async ({ page }) => {
    await openSettings(page)
    const search = await openSettingsSearch(page)
    const searchInput = search.getByRole("combobox")

    await searchInput.fill("companion")
    await expect(search.getByRole("option", { name: /Companion App Links/ })).toBeVisible()

    await searchInput.press("Escape")

    await expect(search).toBeHidden()
    await expect(page.getByRole("button", { name: "Search settings", exact: true })).toBeFocused()
    await openSettingsSearch(page)
    await expect(searchInput).toHaveValue("")
  })

  test("keyboard search navigation highlights results before jumping", async ({ page }) => {
    await openSettings(page)
    const search = await openSettingsSearch(page)
    const searchInput = search.getByRole("combobox")
    const results = search.locator(".search-hub-item")

    await searchInput.fill("companion")
    await expect(results.first()).toContainText("Companion App Links")
    await expect(results.first()).toHaveClass(/is-selected/)

    await searchInput.press("ArrowDown")
    await expect(results.nth(1)).toHaveClass(/is-selected/)
    await searchInput.press("ArrowUp")
    await expect(results.first()).toHaveClass(/is-selected/)

    await searchInput.press("Enter")

    await expect(page).toHaveURL(/#pwa-companion-open$/)
    await expect(page.locator('[data-settings-nav="app-pwa-settings"]').first()).toHaveAttribute(
      "aria-current",
      "location",
    )
  })

  test("the desktop directory can collapse and reopen", async ({ page }) => {
    await openSettings(page)
    const toggle = page.getByRole("button", { name: "Sections" })
    const directory = page.getByRole("navigation", { name: "Sections" })
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(directory).toBeHidden()
    await expect(page.getByRole("heading", { name: "Look & Feel", exact: true })).toBeVisible()
    await toggle.press("Enter")
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(directory.getByRole("link")).toHaveCount(SETTINGS_SECTION_IDS.length)
  })

  test("search opens the destination integration and focuses its control", async ({ page }) => {
    await openSettings(page)
    await page.keyboard.press("/")
    const input = page.locator("#search-hub-input")
    await expect(input).toBeFocused()
    await input.fill("Calendar Sync")
    await page.locator("#search-hub-results").getByRole("option", { name: /Calendar Sync/i }).first().click()
    await expect(page).toHaveURL(/#integration-calendar$/)
    const toggle = page.locator('[aria-controls="integration-calendar-body"]')
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(toggle).toBeFocused()
    await toggle.press("Space")
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(page.locator("#integration-calendar-body")).toHaveAttribute("inert", "")
    await page.keyboard.press("Tab")
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest("#integration-calendar-body")))).toBe(false)
  })

  test("mobile sections are usable with the keyboard at 320px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 })
    await openSettings(page, "#backups-reset-settings")
    const directory = page.getByRole("navigation", { name: "Sections" })
    const current = directory.getByRole("link", { name: "Backups & Reset", exact: true })
    await expect(current).toHaveAttribute("aria-current", "location")
    await expect(current).toBeInViewport()
    await page.evaluate(() => window.scrollTo(0, 240))
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
    await expect(directory).toBeInViewport()
    await expect(directory.getByRole("link")).toHaveCount(SETTINGS_SECTION_IDS.length)
    await current.focus()
    await page.keyboard.press("Shift+Tab")
    const destination = directory.getByRole("link", { name: "App & Companion", exact: true })
    await expect(destination).toBeFocused()
    await expect(destination).toBeInViewport()
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "App & Companion", exact: true })).toBeFocused()
    await expect(destination).toHaveAttribute("aria-current", "location")
    await expect(directory).toBeInViewport()
  })

  test("Webhooks links to AI & Agent Access and App & Companion preserves Companion handoff", async ({ page }) => {
    await openSettings(page, "#connections-settings")
    await page.locator('[aria-controls="integration-webhooks-body"]').click()
    await page.locator("#integration-webhooks-body .callout-link").click()
    await expect(page).toHaveURL(/#ai-agents-settings$/)
    await expect(page.getByRole("heading", { name: "AI & Agent Access", exact: true })).toBeFocused()
    await page.locator('[data-settings-nav="app-pwa-settings"]').click()
    await expect(page.locator('[data-companion-link="app-pwa-settings"]')).toHaveAttribute("href", /homeassistant:\/\/navigate.*\/settings#app-pwa-settings/)
    await expect(page.locator("[data-companion-xcallback-preview]")).toContainText("%2Fsettings%23app-pwa-settings")
  })
})
