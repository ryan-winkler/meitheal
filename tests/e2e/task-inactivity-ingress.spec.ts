import type { ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, test, type Browser, type Request, type Route } from "@playwright/test"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { launchPinBrowser, pinRequest, startCoreFixture } from "../scripts/task-pins-fixture"

const noStore = "private, no-store"
const path = "/api/task-inactivity"
const requestBody = { action: "preview", areaId: null, page: 1, filter: "all" }

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Run with MEITHEAL_TEST_BROWSER=1 and a built web app")

test("rejects API aliases and cross-site JSON before loading any data", async ({ request }) => {
  const result = await request.get(path)
  expect(result.status()).toBe(405)
  expect(result.headers()).toMatchObject({ allow: "POST", "cache-control": noStore })
  for (const alias of ["/api//task-inactivity", "/api/%2574ask-inactivity/", "/api/task-inactivity/", "/%2569nactivity/"]) {
    const response = await request.get(alias, { maxRedirects: 0 })
    expect(response.status(), alias).toBe(404)
    expect(response.headers()["cache-control"], alias).toBe(noStore)
  }
  expect((await request.get(path + "?unexpected=1")).status()).toBe(400)
  const denied = await request.post(path, {
    data: requestBody, headers: { origin: "https://other.example", "sec-fetch-site": "cross-site", "sec-fetch-mode": "same-origin" },
  })
  expect(denied.status()).toBe(403)
  expect(denied.headers()["cache-control"]).toBe(noStore)
  const base = new URL(denied.url()).origin
  const missingMetadata = await request.post(path, {
    data: requestBody, headers: { origin: base, referer: base + "/inactivity" },
  })
  expect(missingMetadata.status()).toBe(403)
})

test("group admin previews and saves through HTTPS ingress, while revoked readers and offline state clear", async () => {
  const work = await mkdtemp(join(tmpdir(), "meitheal-inactivity-ingress-"))
  let child: ChildProcess | undefined
  let browser: Browser | undefined
  const logs: string[] = []
  let releaseDenial: (() => void) | undefined
  let releaseSuccess: (() => void) | undefined
  try {
    child = startCoreFixture(work)
    child.stdout?.on("data", value => logs.push(String(value)))
    child.stderr?.on("data", value => logs.push(String(value)))
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    const groupAdminReady = once(child, "message", { signal: AbortSignal.timeout(3_000) })
    child.send({ type: "fixture-core", user: "admin", isOwner: false })
    expect(await groupAdminReady).toEqual([{ coreChanged: true }])
    const origin = `https://127.0.0.1:${info.port}`
    const prefix: string = info.configuredPath
    const api = prefix + path
    const fetchIntercepted = (route: Route) => route.fetch({
      headers: { ...route.request().headers(), "sec-fetch-site": "same-origin", "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty" },
    })
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: {}, serviceWorkers: "block", viewport: { width: 320, height: 740 }, reducedMotion: "reduce" })
    await context.setExtraHTTPHeaders({})
    const setOwner = (value: string) => context.addCookies([{ name: "feedback-fixture", value, url: origin }])
    await setOwner("admin")
    const page = await context.newPage()
    page.on("pageerror", error => logs.push("Browser error: " + error.message))
    page.on("requestfailed", request => logs.push("Browser request failed: " + request.method() + " " + new URL(request.url()).pathname + " " + request.failure()?.errorText + "\n"))
    page.on("response", response => {
      const route = new URL(response.url()).pathname
      if (route.endsWith(path) || response.status() >= 400) logs.push(`Browser HTTP ${response.status()} ${route}\n`)
    })
    const base = origin + prefix + "/inactivity"
    await page.goto(origin + prefix + "/tasks?area=default#kanban")
    const openBoardActions = async () => {
      const toggle = page.getByRole("button", { name: "Board actions", exact: true })
      if (await toggle.isVisible()) await toggle.click()
    }
    await openBoardActions()
    await page.getByRole("link", { name: "Deferred", exact: true }).click()
    const queue = page.locator("[data-deferred-root]")
    const queueArea = queue.getByRole("combobox", { name: "Area", exact: true })
    await expect(page).toHaveURL(origin + prefix + "/deferred?board_id=household&area=default")
    await expect(queueArea).toHaveValue("default")
    await expect(queue.locator("form")).toHaveAttribute("action", prefix + "/deferred")
    await queueArea.selectOption({ label: "All areas" })
    await queue.getByRole("button", { name: "Apply area" }).click()
    await expect(page).toHaveURL(origin + prefix + "/deferred?board_id=household&area=")
    await expect(queueArea).toHaveValue("")
    await queue.getByRole("navigation", { name: "Task lifecycle views" }).getByRole("link", { name: "Back to Tasks" }).click()
    await expect(page).toHaveURL(origin + prefix + "/boards/household?area=#kanban")

    await page.goto(origin + prefix + "/tasks?area=default#kanban")
    await openBoardActions()
    await page.getByRole("link", { name: "Inactivity", exact: true }).click()
    await expect(page).toHaveURL(base + "?board_id=household&area=default")
    await expect(page.getByRole("combobox", { name: "Area", exact: true })).toHaveValue("default")
    await expect(page.getByRole("navigation", { name: "Task lifecycle views" }).getByRole("link", { name: "Back to Tasks" })).toHaveAttribute("href", origin + prefix + "/boards/household?area=default")
    await page.getByRole("navigation", { name: "Task lifecycle views" }).getByRole("link", { name: "Back to Tasks" }).click()
    await expect(page).toHaveURL(url => url.pathname === prefix + "/boards/household" && url.searchParams.get("area") === "default")
    await page.goto(base)
    const content = page.locator("[data-inactivity-content]")
    const rows = page.locator("[data-inactivity-rows]")
    const status = page.locator("[data-inactivity-status]")
    const save = page.getByRole("button", { name: "Save policy" })
    const mode = page.getByLabel("Proposed policy")
    const days = page.getByLabel("Elapsed days")
    await expect(content).toBeVisible()
    await expect(page.getByText("Inactivity is off for this scope.")).toBeVisible()
    await expect(save).toBeDisabled()

    const title = "Synthetic task " + "Éireعربي".repeat(36)
    const marker = "private-area-inactivity-sentinel"
    const db = new DatabaseSync(join(work, "pins.db"))
    try {
      db.exec("PRAGMA busy_timeout = 3000")
      const then = Date.now() - 2 * 86_400_000
      db.prepare("INSERT INTO areas (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(marker, marker, then, then)
      db.prepare(`INSERT INTO tasks (id, title, request_id, idempotency_key, area_id, status, created_at, updated_at)
        VALUES ('browser-card', ?, 'inactivity-browser', 'inactivity-browser', 'default', 'pending', ?, ?)`).run(title, then, then)
    } finally {
      db.close()
    }

    const { cache, shell } = await page.evaluate(async () => {
      const raw = await fetch(location.pathname + "?open=browser-card", { cache: "no-store" })
      return { cache: raw.headers.get("cache-control"), shell: await raw.text() }
    })
    expect(cache).toBe(noStore)
    expect(shell.includes(marker)).toBe(false)
    expect(shell).not.toContain('data-task-id="browser-card"')
    expect(shell.includes(title)).toBe(false)

    const before = await pinRequest(page, api, "POST", requestBody)
    expect(before).toMatchObject({ status: 200, cache: noStore, body: { canSave: true, policy: { days: 0, revision: null } } })
    const crossMode = await page.evaluate(async ({ api, requestBody }) => {
      const response = await fetch(api, {
        method: "POST", mode: "cors", headers: { "content-type": "application/json" }, body: JSON.stringify(requestBody),
      })
      return response.status
    }, { api, requestBody })
    expect(crossMode).toBe(403)

    await mode.selectOption("interval")
    await days.fill("1")
    await expect(save).toBeDisabled()
    await page.getByRole("button", { name: "Preview change" }).click()
    await expect(rows.getByText(title, { exact: true })).toBeVisible()
    await expect(rows.getByText("Ready to defer", { exact: false })).toBeVisible()
    await expect(save).toBeEnabled()
    await expect(page.getByRole("heading", { name: "Preview" })).toBeFocused()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    await expect(rows.getByRole("link", { name: "Details" })).toHaveAttribute("href", prefix + "/tickets/browser-card")

    const competingSave = {
      action: "save", areaId: null, days: 3, expectedRevision: null, expectedDefaultRevision: null,
      areaGeneration: null, expectedAreaCatalogRevision: before.body.areaCatalogRevision,
    }
    expect((await pinRequest(page, api, "POST", competingSave)).status).toBe(200)
    await save.click()
    await expect(status).toHaveText("The policy or Area changed. Preview the change again before saving.")
    await expect(save).toBeDisabled()
    await page.getByRole("button", { name: "Preview change" }).click()
    await expect(save).toBeEnabled()
    await save.click()
    await expect(status).toHaveText("Inactivity policy saved.")
    await expect(rows.getByText(title, { exact: true })).toBeVisible()

    await days.fill("2")
    await page.getByRole("button", { name: "Preview change" }).click()
    await expect(save).toBeEnabled()
    const demoted = once(child, "message", { signal: AbortSignal.timeout(3_000) })
    child.send({ type: "fixture-core", user: "admin", groupIds: ["system-users"] })
    await demoted
    await page.evaluate(() => { document.documentElement.dataset.inactivityDocument = "original" })
    await save.click()
    await expect(status).toHaveText("Your browser account could not access this action.")
    await expect(content).toBeHidden()
    await expect(rows.locator("li")).toHaveCount(0)
    await expect(page.locator("html")).toHaveAttribute("data-inactivity-document", "original")
    expect(await page.evaluate(() => sessionStorage.getItem("meitheal-ingress-reload"))).toBeNull()
    const restored = once(child, "message", { signal: AbortSignal.timeout(3_000) })
    child.send({ type: "fixture-core", user: "admin", groupIds: ["system-admin"] })
    await restored

    await setOwner("member")
    await page.reload()
    await expect(rows.getByText(title, { exact: true })).toBeVisible()
    await expect(save).toBeHidden()
    expect((await pinRequest(page, api, "POST", competingSave)).status).toBe(403)
    const changed = once(child, "message", { signal: AbortSignal.timeout(3000) })
    child.send({ type: "fixture-core", user: "member", active: false })
    await changed
    expect((await pinRequest(page, api, "POST", requestBody)).status).toBe(403)
    expect((await pinRequest(page, api, "POST", { action: "board", ids: ["browser-card"] })).status).toBe(403)
    await page.locator("[data-inactivity-filter]").selectOption("ready")
    await expect(status).toHaveText("Your browser account could not access this action.")
    await expect(content).toBeHidden()
    await expect(rows.locator("li")).toHaveCount(0)

    await setOwner("admin")
    await page.reload()
    await expect(rows.getByText(title, { exact: true })).toBeVisible()
    await expect(days).toHaveValue("1")
    await context.setOffline(true)
    await expect(content).toBeHidden()
    await expect(rows.locator("li")).toHaveCount(0)
    const verification = page.getByRole("button", { name: "Retry verification" })
    await expect(verification).toBeVisible()
    await expect(days).toHaveCount(0)
    await context.setOffline(false)
    await expect(verification).toBeHidden()
    await expect(page.locator('input[name="days"]')).toHaveValue("30")
    await page.getByRole("button", { name: "Try again" }).click()
    await expect(rows.getByText(title, { exact: true })).toBeVisible()
    await rows.getByRole("link", { name: "Details" }).click()
    await expect(page.locator("#task-detail-overlay")).toHaveClass(/active/)
    await expect(page.locator("#td-deferral-action")).toBeVisible()
    await page.goBack()
    await expect(rows.getByText(title, { exact: true })).toBeVisible()

    const offScope = await pinRequest(page, api, "POST", { ...requestBody, areaId: marker })
    expect(offScope.status).toBe(200)
    expect((await pinRequest(page, api, "POST", {
      action: "save", areaId: marker, days: 0, expectedRevision: offScope.body.policy.revision,
      expectedDefaultRevision: offScope.body.defaultPolicy.revision, areaGeneration: offScope.body.areaGeneration,
      expectedAreaCatalogRevision: null,
    })).status).toBe(200)
    const kanban = origin + prefix + "/tasks?view=kanban"
    await page.goto(kanban + "&area=default#kanban")
    await page.locator("#area-selector-trigger").click()
    await page.locator(`#area-selector-dropdown [data-area-id="${marker}"]`).click()
    await expect(page).toHaveURL(url => url.searchParams.get("area") === marker)
    await page.evaluate(() => localStorage.setItem("meitheal-kanban-card-density", "compact"))
    let boardRequests = 0
    page.on("request", request => {
      if (new URL(request.url()).pathname === api && request.postDataJSON()?.action === "board") boardRequests++
    })
    await page.goto(kanban + "#kanban")
    await expect(page).toHaveURL(url => url.pathname === prefix + "/tasks" && url.searchParams.get("area") === marker)
    await expect(page.locator("#kanban-board")).toHaveAttribute("data-inactivity-enabled", "false")
    expect(boardRequests).toBe(0)

    await page.goto(kanban + "&area=default#kanban")
    const board = page.locator("#kanban-board")
    await expect(board).toHaveClass(/density-compact/)
    await expect(board.locator('[data-inactivity-cue]')).toHaveText("Ready to defer")
    await context.setOffline(true)
    await expect(board.locator("[data-inactivity-cue]")).toHaveCount(0)
    await context.setOffline(false)

    const setMemberActive = async (active: boolean) => {
      const response = once(child!, "message", { signal: AbortSignal.timeout(3000) })
      child!.send({ type: "fixture-core", user: "member", active })
      await response
    }
    await setMemberActive(true)
    for (const owner of ["admin", "admin", "member"]) {
      await setOwner(owner)
      const headers = await currentBoardWriteHeaders(page.request, "household", { origin }, origin + prefix)
      const added = await pinRequest(page, prefix + "/api/tasks/browser-card/comments", "POST", { content: "A verified household comment" }, undefined, headers)
      expect(added.status).toBe(201)
      expect(added.body).not.toHaveProperty("inactivity_spike_human")
      expect(added.body).not.toHaveProperty("owner_key")
    }
    const spike = new DatabaseSync(join(work, "pins.db"))
    try {
      const recorded = spike.prepare("SELECT last_activity_spike_at FROM tasks WHERE id = 'browser-card'").get()
      expect(recorded?.last_activity_spike_at).toEqual(expect.any(Number))
      const old = Date.now() - 20 * 86_400_000
      spike.exec("PRAGMA busy_timeout = 3000")
      spike.prepare("UPDATE comments SET created_at = ? WHERE task_id = 'browser-card'").run(new Date(old).toISOString())
      spike.prepare("UPDATE tasks SET created_at = ?, updated_at = ?, inactivity_touched_at = ?, last_activity_spike_at = ? WHERE id = 'browser-card'")
        .run(old, old, old, old)
      const addCard = spike.prepare(`INSERT INTO tasks
        (id,title,request_id,idempotency_key,area_id,status,parent_id,created_at,updated_at,last_activity_spike_at)
        VALUES (?, ?, ?, ?, 'default', 'pending', ?, ?, ?, ?)`)
      addCard.run("stall-child", "Stalled child", "stall-child", "stall-child", "browser-card", old, old, old)
      addCard.run("stall-peer", "Stalled peer", "stall-peer", "stall-peer", null, old, old, old)
      addCard.run("stall-color", "Stalled color", "stall-color", "stall-color", null, old, old, old)
      spike.prepare(`INSERT INTO tasks
        (id,title,request_id,idempotency_key,area_id,status,created_at,updated_at,last_activity_spike_at)
        VALUES ('stall-blocked','Stalled blocked','stall-blocked','stall-blocked','default','active',?,?,?)`)
        .run(old, old, old)
      spike.prepare(`INSERT INTO task_links (id,source_task_id,target_task_id,link_type,created_at)
        VALUES ('stall-blocker','browser-card','stall-blocked','blocks',?)`).run(old)
    } finally {
      spike.close()
    }
    await page.goto(base + "?filter=stalled")
    await expect(rows.getByText(title, { exact: true })).toBeVisible()
    await expect(rows.getByRole("listitem").filter({ hasText: title }).locator("p")).toContainText("Stalled")
    let legacyRejections = 0
    const legacyServer = async (route: Route) => {
      const body = route.request().postDataJSON()
      if (body?.action === "preview" && body.filter === "stalled") {
        legacyRejections++
        await route.fulfill({ status: 400, json: {} })
        return
      }
      const response = await fetchIntercepted(route)
      expect(response.status()).toBe(200)
      const data = await response.json()
      if (body?.action === "preview") {
        for (const task of data.tasks) delete task.stall_since
      }
      if (body?.action === "board") delete data.stalled
      await route.fulfill({ response, json: data })
    }
    await page.route("**" + api, legacyServer)
    await page.goto(base + "?filter=stalled")
    await expect(status).toHaveText("Stalled is unavailable on this version. Showing current inactivity.")
    await expect(page.locator("[data-inactivity-filter]")).toHaveValue("all")
    await expect(rows.getByText(title, { exact: true })).toBeVisible()
    expect(legacyRejections).toBe(1)
    await page.goto(kanban + "&area=default#kanban")
    await expect(page.locator('.kanban-card[data-id="browser-card"] [data-inactivity-cue]')).toHaveText("Ready to defer")
    await page.unroute("**" + api, legacyServer)
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("meitheal:inactivity-task-changed")))
    const cues = page.locator('.kanban-card[data-id="browser-card"] [data-inactivity-cue]')
    await expect(cues).toHaveText(["Ready to defer", "Stalled"])
    expect(await cues.first().evaluate(cue => Number.parseFloat(getComputedStyle(cue.parentElement!).columnGap))).toBeGreaterThan(0)
    const childCues = page.locator('.kanban-card[data-id="stall-child"] [data-inactivity-cue]')
    const peerCues = page.locator('.kanban-card[data-id="stall-peer"] [data-inactivity-cue]')
    await expect(childCues).toHaveText(["Ready to defer", "Stalled"])
    const blockedCues = page.locator('.kanban-card[data-id="stall-blocked"] [data-inactivity-cue]')
    await expect(blockedCues).toHaveText("Stalled")
    const colorCard = page.locator('.kanban-card[data-id="stall-color"]')
    const colorCues = colorCard.locator("[data-inactivity-cue]")
    await expect(colorCues).toHaveText(["Ready to defer", "Stalled"])
    // A successful color write refreshes board rows; it must retain the document and peer cues.
    await page.evaluate(() => document.documentElement.setAttribute("data-fixture-board-document", "true"))
    await colorCard.getByRole("button", { name: "Set color for: Stalled color", exact: true }).click()
    const swatch = page.getByRole("radio", { name: "Set color: Red", exact: true })
    await expect(swatch).toBeVisible()
    const colorBounds = await swatch.boundingBox()
    expect(colorBounds?.width).toBeGreaterThanOrEqual(44)
    expect(colorBounds?.height).toBeGreaterThanOrEqual(44)
    const popoverBounds = await page.getByRole("dialog", { name: "Card Color", exact: true }).boundingBox()
    expect(popoverBounds?.x).toBeGreaterThanOrEqual(0)
    expect(popoverBounds!.x + popoverBounds!.width).toBeLessThanOrEqual(320)
    expect(popoverBounds?.y).toBeGreaterThanOrEqual(0)
    const colorSaved = page.waitForResponse(response =>
      new URL(response.url()).pathname === prefix + "/api/tasks/stall-color" &&
      response.request().method() === "PUT" && response.ok())
    await page.getByRole("radio", { name: "Set color: Red", exact: true }).click()
    await colorSaved
    await expect(colorCues).toHaveText("Closing soon")
    await expect(peerCues).toHaveText(["Ready to defer", "Stalled"])
    await expect(page.locator("html")).toHaveAttribute("data-fixture-board-document", "true")
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-fixture-board-document", "true")
      window.openTaskDetail?.("browser-card")
    })
    const modal = page.locator("#task-detail-overlay")
    await expect(modal).toHaveClass(/active/)
    await expect(modal.locator("#td-deferral-action")).toBeVisible()
    await expect(modal.locator("#td-deferral-action")).toBeEnabled()
    const completed = page.waitForResponse(response =>
      new URL(response.url()).pathname === prefix + "/api/tasks/browser-card" &&
      response.request().method() === "PUT" && response.ok())
    await modal.locator("#td-status").selectOption("complete")
    await completed
    await expect(page.locator('.kanban-column[data-status="complete"] .kanban-card[data-id="browser-card"]')).toBeAttached()
    await expect(childCues).toHaveCount(0)
    await expect(blockedCues).toHaveText(["Ready to defer", "Stalled"])
    await expect(peerCues).toHaveText(["Ready to defer", "Stalled"])
    await expect(page.locator("html")).toHaveAttribute("data-fixture-board-document", "true")
    const isPeerRefresh = (request: Request) => {
      if (request.method() !== "POST" || new URL(request.url()).pathname !== api) return false
      const body = request.postDataJSON()
      return body?.action === "board" && body.ids?.length === 1 && body.ids[0] === "stall-peer"
    }
    const holdDenial = new Promise<void>(resolve => { releaseDenial = resolve })
    let held = false
    const delayOneDenial = async (route: Route) => {
      if (!isPeerRefresh(route.request()) || held) return route.continue()
      held = true
      await holdDenial
      await route.fulfill({ status: 403, json: {} })
    }
    await page.route("**" + api, delayOneDenial)
    const invalidatePeer = () => page.evaluate(() => window.dispatchEvent(new CustomEvent(
      "meitheal:inactivity-task-changed", { detail: "stall-peer" })))
    await invalidatePeer()
    await expect.poll(() => held).toBe(true)
    await invalidatePeer()
    await expect(peerCues).toHaveText(["Ready to defer", "Stalled"])
    const olderDenial = page.waitForResponse(response =>
      isPeerRefresh(response.request()) && response.status() === 403, { timeout: 5_000 })
    releaseDenial!()
    await olderDenial
    await expect(peerCues).toHaveCount(0)
    await page.unroute("**" + api, delayOneDenial)
    await invalidatePeer()
    await expect(peerCues).toHaveText(["Ready to defer", "Stalled"])
    const holdSuccess = new Promise<void>(resolve => { releaseSuccess = resolve })
    let capturedSuccess = false
    let staleSuccessFinished = false
    const denyWithSuccessPending = async (route: Route) => {
      if (!isPeerRefresh(route.request())) return route.continue()
      if (capturedSuccess) {
        await route.fulfill({ status: 403, json: {} })
        return
      }
      const response = await fetchIntercepted(route)
      capturedSuccess = true
      await holdSuccess
      try {
        await route.fulfill({ response })
      } finally {
        staleSuccessFinished = true
      }
    }
    await page.route("**" + api, denyWithSuccessPending)
    await invalidatePeer()
    await expect.poll(() => capturedSuccess).toBe(true)
    const denialBeforeSuccess = page.waitForResponse(response =>
      isPeerRefresh(response.request()) && response.status() === 403, { timeout: 5_000 })
    await invalidatePeer()
    await denialBeforeSuccess
    await expect(peerCues).toHaveCount(0)
    releaseSuccess!()
    await expect.poll(() => staleSuccessFinished).toBe(true)
    await expect(peerCues).toHaveCount(0)
    await page.unroute("**" + api, denyWithSuccessPending)
    await invalidatePeer()
    await expect(peerCues).toHaveText(["Ready to defer", "Stalled"])
    await setMemberActive(false)
    const rejected = page.waitForResponse(response =>
      new URL(response.url()).pathname === api && response.status() === 403, { timeout: 5_000 })
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await rejected
    await expect(peerCues).toHaveCount(0)
  } catch (error) {
    console.error(logs.slice(-12).join(""))
    throw error
  } finally {
    releaseDenial?.()
    releaseSuccess?.()
    await browser?.close()
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit", { signal: AbortSignal.timeout(3000) })
      child.kill("SIGKILL")
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
})

test("a legacy GET-only worker can cache only the empty shell", async () => {
  const work = await mkdtemp(join(tmpdir(), "meitheal-inactivity-worker-"))
  let child: ChildProcess | undefined
  let browser: Browser | undefined
  try {
    const legacy = join(work, "old-worker.js")
    await writeFile(legacy, `
      self.addEventListener("install", () => self.skipWaiting())
      self.addEventListener("activate", event => event.waitUntil(self.clients.claim()))
      self.addEventListener("fetch", event => {
        if (event.request.method !== "GET" || !new URL(event.request.url).pathname.endsWith("/inactivity")) return
        event.respondWith((async () => {
          const cache = await caches.open("meitheal-nav-vfixture")
          const response = await fetch(event.request)
          if (response.ok) await cache.put(event.request, response.clone())
          return response
        })())
      })`)
    const previous = process.env.MEITHEAL_PIN_LEGACY_WORKER
    process.env.MEITHEAL_PIN_LEGACY_WORKER = legacy
    try {
      child = startCoreFixture(work)
    } finally {
      if (previous === undefined) delete process.env.MEITHEAL_PIN_LEGACY_WORKER
      else process.env.MEITHEAL_PIN_LEGACY_WORKER = previous
    }
    child.stdout?.resume()
    child.stderr?.resume()
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10000) })
    const oldWorker = once(child, "message", { signal: AbortSignal.timeout(3000) })
    child.send({ type: "fixture-worker", old: true })
    await oldWorker
    const origin = `https://127.0.0.1:${info.port}`
    const prefix: string = info.configuredPath
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ extraHTTPHeaders: {}, reducedMotion: "reduce" })
    await context.setExtraHTTPHeaders({})
    await context.addCookies([{ name: "feedback-fixture", value: "admin", url: origin }])
    const page = await context.newPage()
    await page.goto(origin + prefix + "/fixture")
    await page.evaluate(async prefix => {
      await navigator.serviceWorker.register(prefix + "/sw.js", { scope: prefix + "/" })
    }, prefix)
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))

    await page.goto(origin + prefix + "/inactivity")
    await expect(page.getByText("Inactivity is off for this scope.")).toBeVisible()
    const db = new DatabaseSync(join(work, "pins.db"))
    const sentinel = "Offline preview synthetic sentinel"
    try {
      const then = Date.now() - 2 * 86_400_000
      db.prepare(`INSERT INTO tasks (id, title, request_id, idempotency_key, area_id, status, created_at, updated_at)
        VALUES ('worker-task', ?, 'worker-task', 'worker-task', 'default', 'pending', ?, ?)`).run(sentinel, then, then)
    } finally {
      db.close()
    }
    await page.getByLabel("Proposed policy").selectOption("interval")
    await page.getByLabel("Elapsed days").fill("1")
    await page.getByRole("button", { name: "Preview change" }).click()
    await expect(page.getByText(sentinel)).toBeVisible()
    const stored = await page.evaluate(async () => {
      const shell = await caches.match(location.href)
      const keys = (await Promise.all((await caches.keys()).map(async name => (await caches.open(name)).keys()))).flat()
      return { html: await shell?.text(), paths: keys.map(entry => new URL(entry.url).pathname) }
    })
    expect(typeof stored.html).toBe("string")
    expect(stored.html?.includes(sentinel)).toBe(false)
    expect(stored.paths.some(value => value.endsWith(path))).toBe(false)
    await context.setOffline(true)
    await expect(page.getByText(sentinel)).toHaveCount(0)
  } finally {
    await browser?.close()
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit", { signal: AbortSignal.timeout(3000) })
      child.kill("SIGKILL")
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
})

test("Deferred keeps the named Board through Area filtering, Details and Back to Tasks", async () => {
  const work = await mkdtemp(join(tmpdir(), "meitheal-deferred-board-"))
  const child = startCoreFixture(work)
  child.stdout?.resume()
  child.stderr?.resume()
  let browser: Browser | undefined
  try {
    const [fixture] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    const origin = `https://127.0.0.1:${fixture.port}`
    const root = origin + fixture.configuredPath
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: {}, serviceWorkers: "block" })
    await context.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    const householdProof = await currentBoardWriteHeaders(context.request, "household", { origin }, root)
    const board = await context.request.post(root + "/api/boards", {
      headers: householdProof, data: { name: "Deferred work Board", ticketPrefix: "WORK" },
    })
    expect(board.status(), await board.text()).toBe(201)
    const { id: boardId } = await board.json()
    const headers = await currentBoardWriteHeaders(context.request, boardId, { origin }, root)
    const area = await context.request.post(root + "/api/areas", { headers, data: { name: "Board workshop" } })
    expect(area.status(), await area.text()).toBe(201)
    const { id: areaId } = await area.json()
    const task = await context.request.post(root + "/api/tasks", {
      headers, data: { title: "Deferred workshop task", area_id: areaId, status: "pending" },
    })
    expect(task.status(), await task.text()).toBe(201)
    const { id, task_version: version, ticket_key: key } = await task.json()
    const deferred = await context.request.patch(root + "/api/tasks/" + id + "/deferral", {
      headers, data: { deferred: true, updated_at: version, deferral_revision: null },
    })
    expect(deferred.status(), await deferred.text()).toBe(200)

    const page = await context.newPage()
    // Explicit Household links must win over the current user's preferred Board.
    const db = new DatabaseSync(join(work, "pins.db"))
    try {
      db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
        .run("capture-board-preferences", JSON.stringify({ "ha_user:fixture-member": boardId }), Date.now())
    } finally { db.close() }
    const selected = page.locator('meta[name="meitheal-work-board"]')
    await page.goto(root + "/deferred")
    await expect(selected).toHaveAttribute("content", boardId)
    await page.goto(root + "/inactivity?board_id=household")
    const lifecycle = page.getByRole("navigation", { name: "Task lifecycle views" })
    await lifecycle.getByRole("link", { name: "Deferred" }).click()
    await expect(selected).toHaveAttribute("content", "household")
    await page.getByRole("button", { name: "Apply area" }).click()
    await expect(page).toHaveURL(root + "/deferred?board_id=household&area=")
    await expect(lifecycle.getByRole("link", { name: "Inactivity" })).toHaveAttribute("href", fixture.configuredPath + "/inactivity?board_id=household")
    await lifecycle.getByRole("link", { name: "Back to Tasks" }).click()
    await expect(selected).toHaveAttribute("content", "household")

    const queuePath = `/deferred?board_id=${boardId}`
    const policyPath = `/inactivity?board_id=${boardId}`
    const tabs = page.getByRole("navigation", { name: "Task lifecycle views" })
    const areaPicker = page.locator("[data-inactivity-area]")
    await page.goto(root + policyPath + "&filter=ready")
    await expect(page.getByText(/approved Inactivity rules source/)).toBeVisible()
    await areaPicker.selectOption(areaId)
    await expect(tabs.getByRole("link", { name: "Inactivity" })).toHaveAttribute("href", root + policyPath + "&area=" + areaId)
    const deferredTab = tabs.getByRole("link", { name: /Deferred/ })
    await expect(deferredTab).toHaveAttribute("href", root + queuePath + "&area=" + areaId)
    await page.route("**/api/task-inactivity", route => route.fulfill({ status: 503 }), { times: 1 })
    await areaPicker.selectOption("")
    await expect(page.locator("[data-inactivity-retry]")).toBeVisible()
    await expect(page.locator("[data-inactivity-content]")).toBeHidden()
    await expect(deferredTab).toHaveAttribute("href", root + queuePath + "&area=" + areaId)
    await page.locator("[data-inactivity-retry]").click()
    await expect(deferredTab).toHaveAttribute("href", root + queuePath)
    await expect(tabs.getByRole("link", { name: "Inactivity" })).toHaveAttribute("href", root + policyPath)
    await expect(tabs.getByRole("link", { name: "Back to Tasks" })).toHaveAttribute("href", root + "/boards/" + boardId + "?area=")
    await page.goto(root + "/boards/" + boardId + "?area=" + areaId)
    await expect(page.locator("#kanban-shell")).toHaveAttribute("data-kanban-booted", "true")
    await page.locator("[data-area-selector]").evaluate((element, id) => {
      const key = element.getAttribute("data-area-storage-key")
      if (!key) throw new Error("Missing Board preference key")
      localStorage.setItem(key, JSON.stringify({ areaId: id, areaName: "Board workshop" }))
    }, areaId)
    await page.goto(root + policyPath + "&area=missing")
    await expect(page.locator("[data-inactivity-status]")).toContainText("This Area is no longer available")
    await expect(deferredTab).toHaveAttribute("href", root + queuePath)
    await deferredTab.click()
    await tabs.getByRole("link", { name: "Back to Tasks" }).click()
    await expect(page).toHaveURL(root + "/boards/" + boardId + "?area=#kanban")
    await expect(page.locator("#kanban-shell")).toHaveAttribute("data-kanban-booted", "true")
    await expect(page.locator("#area-selector-trigger")).toHaveAttribute("data-selected-area-id", "")
    await page.goto(root + policyPath)
    await areaPicker.selectOption(areaId)
    await expect(deferredTab).toHaveAttribute("href", root + queuePath + "&area=" + areaId)
    await deferredTab.click()
    await expect(page).toHaveURL(root + queuePath + "&area=" + areaId)
    await expect(page.getByRole("combobox", { name: "Area", exact: true })).toHaveValue(areaId)

    await page.goto(root + queuePath)
    await page.getByRole("combobox", { name: "Area", exact: true }).selectOption(areaId)
    await page.getByRole("button", { name: "Apply area" }).click()
    await expect(page).toHaveURL(root + queuePath + "&area=" + areaId)
    const row = page.locator(`[data-deferred-card="${id}"]`)
    await expect(row.getByRole("heading")).toHaveText("Deferred workshop task")
    expect(key).toMatch(/^WORK-[0-9]+$/)
    await expect(row.getByText(key, { exact: true })).toBeVisible()
    const details = row.getByRole("link", { name: "Details" })
    await expect(details).toHaveAttribute("href", fixture.configuredPath + queuePath + "&area=" + areaId + "&open=" + id)
    await details.click()
    await expect(page.locator("#td-title")).toHaveValue("Deferred workshop task")
    await page.getByRole("button", { name: "Close detail" }).click()
    await page.getByRole("navigation", { name: "Task lifecycle views" }).getByRole("link", { name: "Back to Tasks" }).click()
    await expect(page).toHaveURL(root + `/boards/${boardId}?area=${areaId}#kanban`)
  } finally {
    await browser?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit", { signal: AbortSignal.timeout(3_000) })
      child.kill("SIGKILL")
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
})

test("the current worker scrubs cached inactivity pages and API aliases", async () => {
  const work = await mkdtemp(join(tmpdir(), "meitheal-inactivity-worker-scrub-"))
  let child: ChildProcess | undefined
  let browser: Browser | undefined
  try {
    child = startCoreFixture(work)
    child.stdout?.resume()
    child.stderr?.resume()
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    const origin = `https://127.0.0.1:${info.port}`
    const prefix: string = info.configuredPath
    const variants = [
      prefix + "/inactivity?area=synthetic",
      prefix + "/%2569nactivity/?area=synthetic",
      prefix + path,
      prefix + "/api/%2574ask-inactivity/",
    ]
    const ordinary = prefix + "/ordinary-cache-fixture.css"
    browser = await launchPinBrowser(work)
    const context = await browser.newContext({ extraHTTPHeaders: {} })
    await context.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    const page = await context.newPage()
    expect((await page.goto(origin + prefix + "/fixture"))?.status()).toBe(200)

    const version = await page.evaluate(async prefix => {
      const response = await fetch(prefix + "/version.json")
      return (await response.json()).version as string
    }, prefix)
    expect(version).toBeTruthy()
    const cacheNames = ["api", "nav", "precache", "static"].map(kind => `meitheal-${kind}-v${version}`)
    await page.route(origin + ordinary, route => route.fulfill({
      contentType: "text/css",
      headers: { date: new Date().toUTCString() },
      body: "Ordinary offline payload",
    }))
    await page.evaluate(async ({ cacheNames, variants, ordinary }) => {
      const headers = { date: new Date().toUTCString() }
      const stylesheet = await fetch(ordinary)
      if (!stylesheet.ok || stylesheet.type !== "basic") throw new Error("Ordinary cache fixture requires a same-origin HTTP response")
      for (const name of cacheNames) {
        const cache = await caches.open(name)
        for (const url of variants) await cache.put(url, new Response("Stale inactivity payload", { headers }))
        await cache.put(ordinary, stylesheet.clone())
      }
    }, { cacheNames, variants, ordinary })
    await page.unroute(origin + ordinary)

    await page.evaluate(async prefix => {
      await navigator.serviceWorker.register(prefix + "/sw.js", { scope: prefix + "/" })
    }, prefix)
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated")
    const cached = await page.evaluate(async ({ cacheNames, variants, ordinary }) => {
      return Promise.all(cacheNames.map(async name => {
        const cache = await caches.open(name)
        return Promise.all([...variants, ordinary].map(async url => Boolean(await cache.match(url))))
      }))
    }, { cacheNames, variants, ordinary })
    expect(cached).toEqual(cacheNames.map(() => [false, false, false, false, true]))

    await context.setOffline(true)
    const offline = await page.evaluate(async ({ variants, ordinary }) => {
      const read = async (url: string) => {
        const response = await fetch(url)
        return { status: response.status, cache: response.headers.get("cache-control"), text: await response.text() }
      }
      return Promise.all([...variants, ordinary].map(read))
    }, { variants, ordinary })
    for (const read of offline.slice(0, 4)) {
      expect(read).toMatchObject({ status: 503, cache: noStore })
      expect(read.text).not.toContain("Stale inactivity payload")
    }
    expect(offline[4]).toMatchObject({ status: 200, text: "Ordinary offline payload" })
  } finally {
    await browser?.close()
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit", { signal: AbortSignal.timeout(3000) })
      child.kill("SIGKILL")
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
})
