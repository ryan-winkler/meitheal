import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"
import { execFileSync, fork } from "../helpers/isolated-process"

const web = fileURLToPath(new URL("../../apps/web", import.meta.url))
const fixture = fileURLToPath(new URL("../scripts/feedback-ingress-fixture.mjs", import.meta.url))

for (const ingress of [true, false]) {
  const mode = ingress ? "Home Assistant" : "local operator"
  test(mode + " can pause this browser without a password and keep drafts across tabs", async ({ browser }) => {
    const work = await mkdtemp(join(tmpdir(), "meitheal-browser-pause-"))
    const env = {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      MEITHEAL_DB_URL: "file:" + join(work, "meitheal.db"),
      ...(ingress
        ? { MEITHEAL_ACTIVE_MEMBER_FIXTURE: "1", SUPERVISOR_TOKEN: "synthetic-pause-test" }
        : { MEITHEAL_TEST_LOOPBACK_OPERATOR: "1" }),
    }
    const context = await browser.newContext({ extraHTTPHeaders: {}, serviceWorkers: "block", reducedMotion: "reduce" })
    let server: ReturnType<typeof fork> | undefined
    try {
      execFileSync(process.execPath, ["scripts/migrate.mjs"], { cwd: web, env })
      const child = fork(fixture, { cwd: web, env, stdio: ["ignore", "ignore", "inherit", "ipc"] })
      server = child
      const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
      const origin = "http://127.0.0.1:" + info.port
      const entry = origin + (ingress ? info.configuredPath : "")
      if (ingress) await context.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])

      const settings = await context.newPage()
      await settings.goto(entry + "/settings#sign-in")
      const duration = settings.getByLabel("Pause Meitheal after")
      const save = settings.getByRole("button", { name: "Save timer" })
      const warning = settings.locator("#browser-pause-confirm")
      await expect(duration).toBeVisible()
      await expect(duration).toHaveValue("unlimited")
      await expect(duration.locator("option")).toHaveText(["12 hours", "1 day", "7 days", "30 days", "90 days", "365 days", "Unlimited"])
      await expect(settings.locator("#sign-in input[type=password]")).toHaveCount(0)
      const key = await settings.evaluate(() => "meitheal:browser-pause:" + document.documentElement.dataset.workspaceScope)
      const saved = () => settings.evaluate(key => localStorage.getItem(key), key)

      await duration.selectOption({ label: "12 hours" })
      await save.click()
      await expect(warning.getByRole("button", { name: "Cancel" })).toBeFocused()
      await expect(warning).toContainText("12 hours")
      await expect(warning).toContainText("this device only")
      await expect(warning).toContainText(ingress ? "cannot extend your Home Assistant session" : "host controls local access")
      await settings.keyboard.press("Escape")
      await expect(save).toBeFocused()
      expect(await saved()).toBeNull()

      const before = Date.now()
      await save.click()
      await warning.getByRole("button", { name: "Confirm timer" }).click()
      await expect(save).toBeFocused()
      const initial = await saved()
      const { deadline } = JSON.parse(initial!)
      expect(deadline).toBeGreaterThanOrEqual(before + 43_200_000)
      expect(deadline).toBeLessThanOrEqual(Date.now() + 43_200_000)
      await settings.reload()
      await expect(duration).toHaveValue("0.5")
      expect(await saved()).toBe(initial)

      const draft = await context.newPage()
      await draft.goto(entry + "/new")
      await draft.locator("#new-pwa-title").fill("Unsaved work")
      // Bring the fixed deadline forward. The editor must react to the storage event.
      await settings.evaluate(key => {
        localStorage.setItem(key, JSON.stringify({ days: 0.5, deadline: Date.now() + 250 }))
      }, key)
      await settings.reload()
      await expect(draft.locator("#browser-pause")).toBeVisible()
      await expect(settings.locator("#browser-pause")).toBeVisible()
      await draft.locator("#browser-pause button").click()
      await expect(draft.locator("#new-pwa-title")).toHaveValue("Unsaved work")
      await expect(settings.locator("#browser-pause")).toBeHidden()
      expect(JSON.parse((await saved())!).deadline).toBeGreaterThan(deadline)

      if (ingress) {
        await draft.close()
        await context.addCookies([{ name: "feedback-fixture", value: "member-two", url: origin }])
        await settings.reload()
        await expect(duration).toHaveValue("unlimited")
        await expect(settings.locator("#browser-pause-status")).toHaveText("No scheduled pause.")
        expect(await saved()).not.toBeNull()
      } else {
        await duration.selectOption("unlimited")
        await save.click()
        await warning.getByRole("button", { name: "Confirm timer" }).click()
        expect(await saved()).toBeNull()
      }
    } finally {
      await context.close()
      if (server && server.exitCode === null && server.signalCode === null) {
        const exited = once(server, "exit")
        server.kill()
        await exited
      }
      await rm(work, { recursive: true, force: true })
    }
  })
}
