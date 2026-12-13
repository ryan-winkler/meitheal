import { once } from "node:events"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { openDatabaseForStartup } from "../../apps/web/scripts/database-client.mjs"
import { browserCookie, endBrowserSessions, issueBrowserSession, readBrowserSession, validDuration } from "../../apps/web/src/domains/auth/browser-sessions"
import { redeemLocalCode } from "../../apps/web/src/domains/auth/local-accounts"
import { spawn } from "../helpers/isolated-process"
import { standaloneHousehold, web as cwd } from "../helpers/standalone-household"

const day = 86400_000

// This spec launches a separate origin. Keep the browser's real Origin header.
test.use({ extraHTTPHeaders: {} })

test("fixed expiry, renewable unlimited cookies and revocation use the same server record", async () => {
  const { env, folder, password, code } = await standaloneHousehold()
  const db = await openDatabaseForStartup(env.MEITHEAL_DB_URL, { markerPath: env.MEITHEAL_BOARD_GRANT_PATH })
  try {
    const person = await redeemLocalCode(db, code, "alex", "Alex", password)
    const start = Date.now()
    for (const duration of ["browser", "1", "7", "30", "90", "365"] as const) {
      const secret = await issueBrowserSession(db, person, duration, undefined, start)
      const expiry = start + (duration === "browser" ? 0.5 : Number(duration)) * day
      expect((await readBrowserSession(db, secret!, expiry - 1))?.account.expiresAt).toBe(expiry)
      expect(await readBrowserSession(db, secret!, expiry)).toBeNull()
    }
    expect(browserCookie(true, "value", "365")).toContain("Max-Age=31536000")
    expect(browserCookie(true, "value", "browser")).not.toContain("Max-Age")
    expect(browserCookie(true, "value", "unlimited")).toContain("__Host-meitheal=value; Path=/; HttpOnly; SameSite=Lax; Secure")
    for (const invalid of ["0", 365, "forever", "constructor", null]) expect(validDuration(invalid)).toBe(false)
    const secret = await issueBrowserSession(db, person, "unlimited", undefined, start)
    const later = await readBrowserSession(db, secret!, start + 800 * day)
    expect(later?.account.expiresAt).toBeNull()
    expect(later?.renew).toBe(true)
    await endBrowserSessions(db, later!.account, "logout-others")
    const after = { ...person, authVersion: person.authVersion + 1 }
    expect(await issueBrowserSession(db, after, "365", undefined, Date.now(), start)).toBeNull()
    await endBrowserSessions(db, later!.account, "logout")
    expect(await issueBrowserSession(db, after, "365", undefined, Date.now(), start)).toBeNull()
    expect(await readBrowserSession(db, secret!)).toBeNull()
    expect(await issueBrowserSession(db, person, "365", later!.account.sessionId)).toBeNull()
  } finally { db.close(); await rm(folder, { recursive: true, force: true }) }
})

test("standalone owner changes session length and signs out across tabs", async ({ browser }) => {
  const { folder, env, origin, password, code } = await standaloneHousehold()
  const app = spawn(process.execPath, ["scripts/serve.mjs"], { cwd, env, stdio: ["ignore", "ignore", "inherit"] })
  const browserContext = await browser.newContext({ viewport: { width: 360, height: 760 } })
  try {
    await expect.poll(async () => fetch(origin + "/api/health").then(res => res.status).catch(() => 0)).toBe(200)
    const page = await browserContext.newPage()
    expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
    const probe = await page.request.post(origin + "/api/mcp")
    expect(probe.status()).toBe(401)
    expect(probe.headers()["www-authenticate"]).toBe("Bearer")
    const startSession = (source: string, duration: string) => page.request.post(origin + "/api/auth/session", {
      headers: { origin: source }, data: { action: "redeem", handle: "alex", code, displayName: "Alex", password, duration },
    })
    expect((await startSession("https://other.invalid", "365")).status()).toBe(403)
    expect((await startSession(origin, "forever")).status()).toBe(400)
    await page.goto(origin + "/boards")
    await expect(page).toHaveURL(origin + "/sign-in")
    if (process.env.SESSION_EVIDENCE) await page.screenshot({ path: join(process.env.SESSION_EVIDENCE, "sign-in.png") })
    await page.getByText("Use a setup", { exact: false }).click()
    await page.locator("[name=handle]").fill("alex")
    await page.locator("[name=code]").fill(code)
    await page.locator("[name=displayName]").fill("Alex")
    await page.locator("[name=password]").fill(password)
    await page.locator("[name=duration]").selectOption("365")
    await page.locator("button[type=submit]").click()
    await expect(page).toHaveURL(origin + "/boards")
    const first = (await browserContext.cookies()).find(c => c.name === "meitheal-dev")!
    expect(first.httpOnly).toBe(true)
    expect(first.expires * 1000).toBeGreaterThan(Date.now() + 364 * day)
    const old = await page.locator("html").getAttribute("data-browser-session")
    expect(old).toBeTruthy()
    const other = await browserContext.newPage()
    // Even a device clock ahead of the cookie deadline must not trigger a sign-in loop.
    await other.clock.setFixedTime(new Date(Date.now() + 370 * day))
    await other.goto(origin + "/settings#sign-in")
    expect(Number(await other.locator("html").getAttribute("data-browser-remaining"))).toBeGreaterThan(364 * day)
    const form = other.locator("form[data-session-form=duration]")
    await expect(form).toBeVisible()
    await form.locator("select").selectOption("unlimited")
    if (process.env.SESSION_EVIDENCE) await other.screenshot({ path: join(process.env.SESSION_EVIDENCE, "settings.png") })
    await form.locator("input").fill(password)
    await form.locator("button").click()
    await expect(other.locator("html")).not.toHaveAttribute("data-browser-session", old!)
    await expect(form.locator("select")).toHaveValue("unlimited")
    const stale = await other.request.post(origin + "/api/auth/session", {
      headers: { origin, "x-meitheal-browser": old! }, data: { action: "logout" },
    })
    expect(stale.status()).toBe(401)
    expect((await other.request.get(origin + "/api/auth/session")).status()).toBe(200)
    await other.getByRole("button", { name: "Sign out everywhere", exact: true }).click()
    await expect(other).toHaveURL(origin + "/sign-in")
    await expect(page).toHaveURL(origin + "/sign-in")
    expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
    await page.goto(origin + "/boards/household?next=https://other.invalid")
    await expect(page).toHaveURL(origin + "/sign-in")
    await page.locator("[name=handle]").fill("alex")
    await page.locator("[name=password]").fill(password)
    await page.locator("button[type=submit]").click()
    await expect(page).toHaveURL(url => url.origin === origin && url.pathname === "/boards/household" && !url.searchParams.has("next"))
  } finally {
    await browserContext.close()
    if (app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit")
      app.kill()
      await exited
    }
    await rm(folder, { recursive: true, force: true })
  }
})
