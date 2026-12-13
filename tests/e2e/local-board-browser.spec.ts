import { once } from "node:events"
import { rm } from "node:fs/promises"
import { expect, test, type Page } from "@playwright/test"
import { spawn } from "../helpers/isolated-process"
import { standaloneHousehold, web } from "../helpers/standalone-household"

test("two browsers share a Board only after an owner grants access", async ({ browser }) => {
  const { origin, env, folder, code, password } = await standaloneHousehold()
  const app = spawn(process.execPath, ["scripts/serve.mjs"], { cwd: web, env, stdio: ["ignore", "ignore", "inherit"] })
  const owner = await browser.newPage()
  const invited = await browser.newPage()
  const redeem = async (page: Page, handle: string, value: string) => {
    await page.goto(origin + "/sign-in?use=code")
    const form = page.locator("form[data-session-form=redeem]")
    await form.locator("[name=handle]").fill(handle)
    await form.locator("[name=displayName]").fill(handle)
    await form.locator("[name=code]").fill(value)
    await form.locator("[name=password]").fill(password)
    await form.locator("button[type=submit]").click()
    await expect(page).toHaveURL(origin + "/boards")
  }
  try {
    await expect.poll(() => fetch(origin + "/api/health").then(res => res.status).catch(() => 0)).toBe(200)
    await redeem(owner, "alex", code)
    await owner.goto(origin + "/settings#people")
    const invite = owner.locator("form[data-session-form=invite]")
    await expect(invite).toBeVisible()
    await invite.locator("[name=handle]").fill("sam")
    await invite.locator("[name=password]").fill(password)
    await invite.locator("button").click()
    const result = invite.getByRole("status")
    await expect(result).toHaveText(/Share this code/)
    const invitation = (await result.textContent())!.trim().split(" ").at(-1)!
    await redeem(invited, "sam", invitation)
    const updateFeature = (page: Page) => page.evaluate(async () => (await fetch("/api/features", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ feature: "nfc", enabled: false }),
    })).status)
    expect(await updateFeature(invited)).toBe(403)
    expect(await updateFeature(owner)).toBe(200)
    const board = origin + "/api/boards/household"
    expect((await invited.request.get(board)).status()).toBe(404)
    const names = await owner.evaluate(async () => {
      const response = await fetch("/api/users/custom", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Sam" }) })
      return response.status
    })
    expect(names).toBe(201)
    await owner.reload()
    await owner.locator("#people summary").filter({ hasText: "@sam" }).click()
    const link = owner.locator("form[data-session-form=assignee]:visible")
    await link.locator("select").selectOption({ label: "Sam" })
    await link.locator("[name=password]").fill(password)
    await link.locator("button").click()
    await expect(link.getByRole("status")).toHaveText("Assignee linked.")
    expect((await invited.request.get(board)).status()).toBe(404)
    await owner.goto(origin + "/boards/household?view=groups#settings")
    const member = owner.locator('form[data-board-form=member]').filter({ hasText: "Add a person" })
    await expect(member).toBeVisible()
    await member.locator("select[name=memberId]").selectOption({ label: "sam (@sam)" })
    await member.locator("select[name=role]").selectOption("member")
    await member.locator("button[type=submit]").click()
    await expect.poll(async () => (await invited.request.get(board)).status()).toBe(200)
    await invited.goto(origin + "/boards/household")
    for (const resource of ["custom-fields", "saved-filters"]) {
      expect(await invited.evaluate(async name => (await fetch("/api/" + name)).status, resource)).toBe(200)
    }
    const users = await invited.evaluate(() => fetch("/api/users").then(r => r.json()))
    expect(users.users).toContainEqual(expect.objectContaining({ display_name: "Sam (@sam)" }))
    const task = await invited.evaluate(() => fetch("/api/tasks", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Meet Alex" })
    }).then(r => r.json()))
    expect(task.title).toBe("Meet Alex")
    await invited.goto(origin + "/today?open=" + task.id)
    await expect(invited.locator("#td-title")).toHaveValue("Meet Alex")
    await invited.locator("#td-comment-input").fill("Hi @alex")
    await expect(invited.getByRole("option", { name: "alex (@alex)" })).toBeVisible()
    await invited.keyboard.press("Escape")
    await invited.locator("#td-pin-action").click()
    await expect(invited.locator("#td-pin-action")).toHaveAttribute("aria-pressed", "true")
    await invited.goto(origin + "/boards/household")
    await invited.locator("#kanban-bar-new-task").click()
    await invited.locator("#new-task-title-input").fill("Private draft")
    await invited.locator("#nt-draft-toggle").click()
    await invited.locator("#nt-draft-save").click()
    await expect(invited.locator("#nt-draft-status")).toHaveText("Draft saved.")
  } finally {
    await owner.close()
    await invited.close()
    if (app.exitCode === null && app.signalCode === null) {
      const ended = once(app, "exit")
      app.kill()
      await ended
    }
    await rm(folder, { recursive: true, force: true })
  }
})
