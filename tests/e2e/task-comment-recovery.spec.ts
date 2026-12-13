import { execFileSync, fork } from "../helpers/isolated-process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"

const web = fileURLToPath(new URL("../../apps/web", import.meta.url))
const fixture = fileURLToPath(new URL("../scripts/feedback-ingress-fixture.mjs", import.meta.url))

test("a comment edit survives a failed refresh only for its owner", async ({ browser }) => {
  test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires a built app and the ingress fixture")
  test.slow()
  const work = await mkdtemp(join(tmpdir(), "meitheal-comment-recovery-"))
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    SUPERVISOR_TOKEN: "reaction-ui-fixture-only",
    MEITHEAL_ACTIVE_MEMBER_FIXTURE: "1",
    MEITHEAL_DB_URL: `file:${join(work, "meitheal.db")}`,
  }
  const owner = await browser.newContext({ extraHTTPHeaders: {}, serviceWorkers: "block", reducedMotion: "reduce" })
  let server: ReturnType<typeof fork> | undefined
  try {
    execFileSync(process.execPath, ["scripts/migrate.mjs"], { cwd: web, env })
    const child = fork(fixture, { cwd: web, env, stdio: ["ignore", "ignore", "inherit", "ipc"] })
    server = child
    const [info] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10_000) }),
      once(child, "exit").then(([code]) => { throw new Error(`Ingress fixture exited with ${code}`) }),
    ])
    const origin = `http://127.0.0.1:${info.port}`
    const entry = origin + info.configuredPath
    await owner.addCookies([{ name: "feedback-fixture", value: "admin", url: origin }])
    const headers = await currentBoardWriteHeaders(owner.request, "household", { origin, "sec-fetch-site": "same-origin" }, entry)

    const title = "Reaction interaction fixture"
    const task = await owner.request.post(entry + "/api/tasks", { headers, data: { title, status: "active" } })
    expect(task.status()).toBe(201)
    const { id } = await task.json()
    const taskApi = `${entry}/api/tasks/${id}`

    const created = await owner.request.post(taskApi + "/comments", { headers, data: { content: "Remember the list" } })
    expect(created.status()).toBe(201)
    const page = await owner.newPage()
    const comment = (await created.json()).id
    await page.route(taskApi + "/comments", route => route.fulfill({ status: 503 }), { times: 1 })
    await page.goto(`${entry}/tasks?open=${id}&comment=${comment}`)
    const linkStatus = page.locator("#td-comment-link-status")
    await expect(linkStatus).toBeFocused()
    await expect(linkStatus).not.toBeEmpty()
    const verify = () => page.evaluate(() => {
      document.dispatchEvent(new Event("meitheal:board-hidden"))
      document.dispatchEvent(new Event("meitheal:board-verified"))
    })
    await verify()
    await expect(page.locator(`#td-comment-${comment}`)).toBeFocused()
    await page.route(taskApi + "/comments", route => route.fulfill({ status: 503 }), { times: 1 })
    await page.reload()
    await expect(linkStatus).toBeFocused()
    await page.locator("#td-retry-comments").press("Enter")
    await expect(page.locator(`#td-comment-${comment}`)).toBeFocused()
    await expect(linkStatus).toBeEmpty()
    await page.locator("[data-comment-edit]").click()
    const editor = page.locator("[data-comment-editor] textarea")
    await editor.fill("Unsent edit")
    await page.route(taskApi + "/comments", route => route.fulfill({ status: 503 }), { times: 1 })
    await verify()
    await expect(page.locator("#td-comments")).toBeHidden()
    await expect(page.locator("#td-comment-submit")).toBeDisabled()
    await page.locator("#td-retry-comments").click()
    await expect(page.locator("#td-comments")).toBeVisible()
    await expect(editor).toHaveValue("Unsent edit")
    await expect(page.locator("#td-comments article")).toHaveCount(1)
    await page.route(taskApi + "/comments", async route => {
      const response = await route.fetch()
      const data = await response.json()
      data.comments[0].can_manage = false
      await route.fulfill({ response, json: data })
    }, { times: 1 })
    await verify()
    await expect(editor).toHaveCount(0)
    await expect(page.locator("#td-comments")).toHaveText(/Remember the list/)
  } finally {
    await owner.close()
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit")
      server.kill()
      await exited
    }
    await rm(work, { recursive: true, force: true })
  }
})
