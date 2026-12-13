import type { ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium, expect, test, type Browser, type Page } from "@playwright/test"
import type { TaskDraftSnapshot } from "../../apps/web/src/lib/task-draft-state"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { launchPinBrowser, startCoreFixture } from "../scripts/task-pins-fixture"

test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires the built App and the HTTPS ingress fixture")

async function withBrowser(
  run: (browser: Browser, origin: string, prefix: string, child: ChildProcess, restart: () => Promise<void>) => Promise<void>,
  backForwardCache = false,
) {
  const work = await mkdtemp(join(tmpdir(), "meitheal-draft-browser-"))
  let child: ChildProcess | undefined
  let browser: Browser | undefined
  try {
    child = startCoreFixture(work)
    child.stdout?.resume()
    child.stderr?.resume()
    const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
    browser = await launchPinBrowser(work, backForwardCache)
    async function restart() {
      const exited = once(child!, "exit", { signal: AbortSignal.timeout(3_000) })
      child!.kill("SIGKILL")
      await exited
      child = startCoreFixture(work, false, info.port)
      child.stdout?.resume()
      child.stderr?.resume()
      const [ready] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
      expect(ready).toEqual(info)
    }
    await run(browser, `https://127.0.0.1:${info.port}`, info.configuredPath, child, restart)
  } finally {
    await browser?.close()
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit", { signal: AbortSignal.timeout(3_000) })
      child.kill("SIGKILL")
      await closed
    }
    await rm(work, { recursive: true, force: true })
  }
}

async function ownerPage(browser: Browser, origin: string, owner: string, timezoneId?: string) {
  const context = await browser.newContext({
    extraHTTPHeaders: {}, reducedMotion: "reduce", serviceWorkers: "block", ignoreHTTPSErrors: true,
    viewport: { width: 320, height: 700 }, hasTouch: true, isMobile: true,
    ...(timezoneId ? { timezoneId } : {}),
  })
  await context.addCookies([{ name: "feedback-fixture", value: owner, url: origin }])
  const page = await context.newPage()
  page.setDefaultTimeout(5_000)
  return page
}

async function openCapture(page: Page) {
  await page.bringToFront()
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  await expect(page.locator("#new-task-title-input")).toBeFocused()
}

async function draftOperationMarkers(page: Page) {
  return page.evaluate(() => Object.keys(sessionStorage)
    .filter(key => key.startsWith("meitheal-draft-operation:"))
    .map(key => sessionStorage.getItem(key)))
}

function draftAction(page: Page, name: string) {
  return page.locator("#new-task-overlay").getByRole("button", { name, exact: true })
}

test("save, resume, edit and publish a private capture with keyboard and a narrow viewport", async () => {
  await withBrowser(async (browser, origin, prefix) => {
    const page = await ownerPage(browser, origin, "member")
    const requests: string[] = []
    let editorAssets = 0
    page.on("request", request => {
      const pathname = new URL(request.url()).pathname
      if (pathname === prefix + "/api/task-drafts") requests.push(request.method())
      if (/task-draft-controller[.-]/.test(pathname)) editorAssets++
    })
    await page.goto(origin + prefix + "/today")
    expect(editorAssets).toBe(0)
    await openCapture(page)
    expect(requests).toEqual([])
    await expect.poll(() => editorAssets).toBe(1)
    const title = page.locator("#new-task-title-input")
    const sentinel = "Private capture " + "界".repeat(120)
    const label = "unpublished-draft-label"
    await page.locator('[data-kind="checklist"]').click()
    await title.fill(sentinel)
    await page.getByRole("tab", { name: "Markdown", exact: true }).click()
    await page.locator("#new-task-desc-input").fill("<b>Supplies</b> and a long note")
    await page.locator("#nt-checklist-builder-input").fill("Pack raincoat\nFill flask")
    await page.locator("#nt-options > summary").click()
    await page.locator("#new-task-label-picker-input").fill(label)
    await page.locator("#new-task-label-picker-input").press("Enter")
    await expect(page.locator("#new-task-label-picker-selected")).toContainText(label)
    await draftAction(page, "Draft").click()
    await draftAction(page, "Save draft").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")
    await expect(draftAction(page, "Publish draft")).toBeEnabled()

    const other = await ownerPage(browser, origin, "member-two")
    await other.goto(origin + prefix + "/fixture")
    const shared = await other.evaluate(async prefix => {
      const [tasks, labels] = await Promise.all([fetch(prefix + "/api/tasks"), fetch(prefix + "/api/labels")])
      return { tasks: await tasks.text(), labels: await labels.text(), statuses: [tasks.status, labels.status] }
    }, prefix)
    expect(shared.statuses).toEqual([200, 200])
    expect(shared.tasks).not.toContain("Private capture")
    expect(shared.labels).not.toContain(label)
    await other.close()

    await page.bringToFront()
    await page.reload()
    await openCapture(page)
    await expect(title).toHaveValue("")
    await draftAction(page, "Draft").click()
    await expect(draftAction(page, "Resume draft")).toBeVisible()
    await title.fill("Unsaved replacement")
    await draftAction(page, "Resume draft").click()
    await expect(draftAction(page, "Keep editing")).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(draftAction(page, "Resume draft")).toBeFocused()
    await expect(title).toHaveValue("Unsaved replacement")
    await draftAction(page, "Resume draft").click()
    await draftAction(page, "Confirm").click()
    await expect(title).toHaveValue(sentinel)
    await expect(title).toBeFocused()
    await expect(page.locator("#new-task-desc-input")).toHaveValue("<b>Supplies</b> and a long note")
    await expect(page.locator("#nt-checklist-builder-input")).toHaveValue("Pack raincoat\nFill flask")
    await expect(page.locator("#new-task-label-picker-selected")).toContainText(label)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    await title.fill("Published edited capture")
    await page.locator("#nt-checklist-builder-input").press("Control+Enter")
    await expect(page.locator("#nt-draft-status")).toContainText("MTH-1 was published.")
    await expect(draftAction(page, "Open task")).toBeFocused()
    await draftAction(page, "Open task").press("Enter")
    await expect(page.locator("#task-detail-overlay")).toHaveClass(/active/)
    const final = await page.evaluate(async prefix => {
      const result = await fetch(prefix + "/api/tasks/MTH-1")
      return result.json()
    }, prefix)
    expect(final).toMatchObject({ title: "Published edited capture", task_kind: "checklist" })
    expect(JSON.parse(final.checklists)).toMatchObject([{ text: "Pack raincoat" }, { text: "Fill flask" }])
    expect(JSON.parse(final.labels)).toContain(label)
  })
})

test("a lost publication acknowledgement resolves once after app restart and reload", async () => {
  await withBrowser(async (browser, origin, prefix, child, restart) => {
    const page = await ownerPage(browser, origin, "member")
    await page.goto(origin + prefix + "/today")
    await openCapture(page)
    const title = page.locator("#new-task-title-input")
    await title.fill("Lost acknowledgement synthetic capture")
    await draftAction(page, "Draft").click()
    await draftAction(page, "Save draft").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")

    const armed = once(child, "message", { signal: AbortSignal.timeout(3_000) })
    child.send({ type: "drop-draft-receipt" })
    expect((await armed)[0]).toEqual({ droppingDraftReceipt: true })
    const outcome = once(child, "message", { signal: AbortSignal.timeout(5_000) })
    await draftAction(page, "Publish draft").click()
    expect((await outcome)[0]).toEqual({ draftReceiptStatus: 201 })
    await expect(page.locator("#nt-draft-status")).toContainText("could not confirm")
    const markers = await draftOperationMarkers(page)
    expect(markers).toHaveLength(1)
    const [marker] = markers
    expect(marker).toContain("attemptId")
    expect(marker).not.toContain("Lost acknowledgement")
    expect(marker).not.toContain("context")

    const sessionMeta = page.locator('meta[name="meitheal-work-session"]')
    const priorSession = await sessionMeta.getAttribute("content")
    expect(Boolean(priorSession)).toBe(true)

    await page.context().addCookies([{ name: "feedback-fixture", value: "member-two", url: origin }])
    await page.reload()
    await openCapture(page)
    await draftAction(page, "Draft").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("No saved draft yet.")
    await expect(draftAction(page, "Open task")).toBeHidden()
    expect(await draftOperationMarkers(page)).toEqual(markers)

    await page.context().addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    await restart()
    await page.reload()
    const currentSession = await sessionMeta.getAttribute("content")
    expect(Boolean(currentSession && currentSession !== priorSession), "App restart rotated the Board request proof").toBe(true)
    await openCapture(page)
    await expect(page.locator("#nt-draft-status")).toContainText("MTH-1 was published.")
    await expect(draftAction(page, "Open task")).toBeFocused()
    expect(await draftOperationMarkers(page)).toEqual([])
    const listed = await page.evaluate(async prefix => await (await fetch(prefix + "/api/tasks")).json(), prefix)
    expect(listed.total).toBe(1)
    expect(listed.tasks[0].title).toBe("Lost acknowledgement synthetic capture")
  })
})

test("shopping, custom fields and files respect the saved snapshot boundary", async () => {
  await withBrowser(async (browser, origin, prefix) => {
    const page = await ownerPage(browser, origin, "member")
    await page.goto(origin + prefix + "/today")
    await openCapture(page)
    await page.locator('[data-kind="shopping_item"]').click()
    const title = page.locator("#new-task-title-input")
    await title.fill("Shopping draft")
    const queued = page.locator("#nt-shopping-item-input")
    const category = page.locator("#nt-shopping-category")
    await category.selectOption("produce")
    await queued.fill("Apple")
    await queued.press("Enter")
    await category.selectOption("pantry")
    await queued.fill("Apple")
    await queued.press("Enter")
    const appleRows = page.locator(".nt-shop-row").filter({ has: page.getByRole("button", { name: "Remove Apple", exact: true }) })
    await appleRows.filter({ has: page.locator('option[value="pantry"]:checked') })
      .getByRole("button", { name: "Remove Apple", exact: true }).click()
    await category.selectOption("dairy")
    await queued.fill("Milk")

    await page.locator("#nt-toggle-layout").click()
    const layout = page.locator("#nt-layout-panel")
    await layout.getByRole("tab", { name: "Shopping", exact: true }).click()
    const metadata = layout.locator('[data-layout-item="metadata"]')
    await metadata.locator("summary").click()
    await metadata.locator('[data-layout-item="custom-fields"] [data-layout-toggle-vis]').click()
    await page.locator("#nt-toggle-layout").click()

    async function addField(type: string) {
      await page.locator("#nt-add-custom-field-btn").click()
      await page.locator(`[data-field-type="${type}"].nt-add-field-type`).click()
    }
    await page.locator("#nt-options > summary").click()
    await addField("url")
    await page.locator('.nt-custom-field-entry[data-field-type="url"] input').fill("https://example.test/supplies")
    await addField("checkbox")
    const checkbox = page.locator('.nt-custom-field-entry[data-field-type="checkbox"]')
    await checkbox.locator('[type="text"]').fill("Bring bags")
    await checkbox.locator('[type="checkbox"]').check()
    await expect(page.locator('.nt-add-field-type[data-field-type="attachment"]')).toHaveCount(0)
    // Keep the defensive file boundary covered even though creation no longer offers an unsupported attachment action.
    await page.evaluate(() => {
      const file = document.createElement("input")
      file.id = "draft-file-boundary-probe"
      file.type = "file"
      file.className = "sr-only"
      document.getElementById("new-task-form")!.append(file)
    })
    await page.locator("#draft-file-boundary-probe").setInputFiles({
      name: "draft-file-must-not-persist.txt", mimeType: "text/plain", buffer: Buffer.from("fixture only"),
    })
    await draftAction(page, "Draft").click()
    await draftAction(page, "Save draft").click()
    await expect(page.locator("#nt-draft-status")).toContainText("Remove the selected file")
    await page.locator("#draft-file-boundary-probe").evaluate(element => element.remove())
    await draftAction(page, "Save draft").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")

    await page.reload()
    await openCapture(page)
    await draftAction(page, "Draft").click()
    await draftAction(page, "Resume draft").click()
    await expect(title).toHaveValue("Shopping draft")
    await expect(appleRows).toHaveCount(1)
    await expect(appleRows.getByRole("combobox", { name: "Category for Apple" })).toHaveValue("produce")
    await expect(queued).toHaveValue("Milk")
    await expect(checkbox.locator('[type="checkbox"]')).toBeChecked()
    await expect(checkbox.locator('[type="text"]')).toHaveValue("Bring bags")
    await expect(page.locator('.nt-custom-field-entry[data-field-type="url"] input')).toHaveValue("https://example.test/supplies")
    const quantity = page.locator("#nt-shopping-qty")
    await quantity.fill("1000")
    await queued.press("Control+Enter")
    await expect(page.locator("#nt-capture-validation")).toHaveText("Enter a quantity from 1 to 999.")
    await quantity.fill("2")
    await queued.press("Control+Enter")
    await expect(page.locator("#nt-draft-status")).toContainText("MTH-1 was published.")
    const task = await page.evaluate(async prefix => await (await fetch(prefix + "/api/tasks/MTH-1")).json(), prefix)
    expect(JSON.parse(task.custom_fields)).toMatchObject({
      items: [{ name: "Apple", category: "produce", qty: 1 }, { name: "Milk", category: "dairy", qty: 2 }],
      fields: [{ type: "url", value: "https://example.test/supplies" }, { type: "checkbox", label: "Bring bags", checked: true }],
    })
  })
})

test("history opens a fresh composer and verifies the account before exposing its saved draft", async () => {
  test.skip(!existsSync(process.env.MEITHEAL_BFCACHE_CHROMIUM ?? chromium.executablePath()), "Requires full Chromium with history cache support")
  await withBrowser(async (browser, origin, prefix) => {
    const page = await ownerPage(browser, origin, "member")
    const draftPath = origin + prefix + "/api/task-drafts"
    await page.route(/\/api\/sse(?:[/?]|$)/, route => route.fulfill({ status: 204 }))
    const response = await page.goto(origin + prefix + "/tasks")
    expect(response?.headers()["cache-control"]).toBe("private, no-store")
    await openCapture(page)
    const title = page.locator("#new-task-title-input")
    await title.fill("History private sentinel")
    await draftAction(page, "Draft").click()
    await draftAction(page, "Save draft").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")
    await title.fill("Unsaved private edit")
    await page.locator("html").evaluate(root => { root.dataset.previousCapture = "true" })
    const tasksUrl = page.url()
    await page.goto(origin + prefix + "/fixture")

    let releaseHead = () => {}
    const headHeld = new Promise<void>(resolve => { releaseHead = resolve })
    let headStarted = false
    await page.route(draftPath, async route => {
      if (route.request().method() === "HEAD") {
        headStarted = true
        await headHeld
      }
      await route.continue().catch(() => {})
    })
    try {
      const cdp = await page.context().newCDPSession(page)
      const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory")
      const previous = entries[currentIndex - 1]
      expect(previous?.url).toBe(tasksUrl)
      const documentUrl = new URL(tasksUrl)
      documentUrl.hash = ""
      // The restored workspace can reload before the Back command commits.
      const [restored] = await Promise.all([
        page.waitForResponse(response => response.url() === documentUrl.href && response.request().isNavigationRequest()),
        cdp.send("Page.navigateToHistoryEntry", { entryId: previous!.id }),
      ])
      expect(restored.status()).toBe(200)
      await expect(page).toHaveURL(url => url.pathname === prefix + "/tasks")
      await expect(page.locator("html")).not.toHaveAttribute("data-previous-capture", "true")
      await expect(title).toBeHidden()
      await openCapture(page)
      await expect(title).toHaveValue("")
      await draftAction(page, "Draft").click()
      await expect.poll(() => headStarted).toBe(true)
      await expect(title).toHaveValue("")
      await expect(draftAction(page, "Resume draft")).toBeHidden()
      await expect(draftAction(page, "Publish draft")).toBeHidden()
    } finally {
      releaseHead()
    }
    await expect(draftAction(page, "Resume draft")).toBeVisible()
    await draftAction(page, "Resume draft").click()
    await expect(title).toHaveValue("History private sentinel")
    await expect(draftAction(page, "Publish draft")).toBeEnabled()
  }, true)
})

test("an older controlling worker withholds draft requests until explicit update", async () => {
  await withBrowser(async (browser, origin, prefix, child) => {
    const context = await browser.newContext({ extraHTTPHeaders: {}, reducedMotion: "reduce" })
    await context.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    const page = await context.newPage()
    const old = once(child, "message", { signal: AbortSignal.timeout(3_000) })
    child.send({ type: "fixture-worker", old: true })
    await old
    await page.goto(origin + prefix + "/fixture")
    await page.evaluate(async prefix => {
      await navigator.serviceWorker.register(prefix + "/sw.js", { scope: prefix + "/" })
    }, prefix)
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated")
    const encodedDraft = origin + prefix + "/api/%2574ask-drafts/"
    await page.evaluate(async url => {
      const cache = await caches.open("meitheal-api-v0.0.1")
      await cache.put(url, new Response("stale private fixture"))
    }, encodedDraft)
    const requests: string[] = []
    page.on("request", request => {
      if (new URL(request.url()).pathname === prefix + "/api/task-drafts") requests.push(request.method())
    })
    await page.goto(origin + prefix + "/today")
    await openCapture(page)
    await draftAction(page, "Draft").click()
    await expect(draftAction(page, "Activate app update")).toBeVisible()
    expect(requests).toEqual([])
    const current = once(child, "message", { signal: AbortSignal.timeout(3_000) })
    child.send({ type: "fixture-worker", old: false })
    await current
    await draftAction(page, "Activate app update").click()
    await expect(page.locator("#nt-draft-status")).toContainText(/Activating|activated/)
    await expect.poll(async () => await page.evaluate(async url => Boolean(await caches.match(url)), encodedDraft)).toBe(false)
    await draftAction(page, "Check for saved draft").click()
    await expect(draftAction(page, "Save draft")).toBeVisible()
    expect(requests).toEqual(["POST", "HEAD"])
  })
})

test("account switch during a simulated focus change clears the old draft before a clean capture", async () => {
  await withBrowser(async (browser, origin, prefix) => {
    const page = await ownerPage(browser, origin, "member")
    await page.goto(origin + prefix + "/today")
    await openCapture(page)
    const title = page.locator("#new-task-title-input")
    await title.fill("Other owner saved private draft")
    await draftAction(page, "Draft").click()
    await draftAction(page, "Save draft").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")
    await title.fill("Other owner unsaved private edit")

    await page.evaluate(() => window.dispatchEvent(new Event("blur")))
    await expect(title).toHaveValue("")
    await expect(draftAction(page, "Publish draft")).toBeDisabled()
    await page.context().addCookies([{ name: "feedback-fixture", value: "member-two", url: origin }])
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(page.locator("#new-task-overlay")).toHaveCount(0)
    await expect(title).toHaveCount(0)
    await page.getByRole("button", { name: "Refresh Board", exact: true }).click()
    await openCapture(page)
    await expect(title).toHaveValue("")
    await expect(draftAction(page, "Create Task")).toBeEnabled()
    await title.fill("Independent ordinary capture")
    await draftAction(page, "More create options").click()
    await page.getByRole("menuitemradio", { name: "Open created task", exact: true }).click()
    await draftAction(page, "Create Task").click()
    await expect(page.locator("#new-task-overlay")).not.toHaveClass(/active/)
    const detail = page.getByRole("dialog", { name: "Task detail: Independent ordinary capture" })
    await expect(detail).toBeVisible()
    const shared = await page.evaluate(async prefix => await (await fetch(prefix + "/api/tasks")).json(), prefix)
    expect(shared.total).toBe(1)
    expect(shared.tasks[0].title).toBe("Independent ordinary capture")
    expect(new URL(page.url()).pathname).toBe(prefix + "/tickets/" + shared.tasks[0].ticket_key)
    await detail.getByRole("button", { name: "Close detail" }).click()
    await expect(detail).toBeHidden()

    await page.context().addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
    await page.reload()
    await openCapture(page)
    await draftAction(page, "Draft").click()
    await draftAction(page, "Resume draft").click()
    await expect(title).toHaveValue("Other owner saved private draft")
    await draftAction(page, "Discard draft").click()
    await draftAction(page, "Confirm").click()
    await expect(page.locator("#nt-draft-status")).toHaveText("Draft discarded.")
    await expect(title).toBeFocused()
  })
})


for (const due of ["2026-12-13T15:26:32.456+05:30", "2026-12-13"]) {
  test(`legacy draft preserves ${due.includes("T") ? "timed" : "date-only"} due, priority 5 and custom recurrence through save and publication`, async () => {
    await withBrowser(async (browser, origin, prefix) => {
      const page = await ownerPage(browser, origin, "member", "America/New_York")
      await page.goto(origin + prefix + "/fixture")
      const snapshot: TaskDraftSnapshot = {
        version: 1, title: "Legacy title\nSecond line", description: "Original description", taskKind: "calendar_event",
        status: "active", priority: 5, due, labels: [], newLabels: [], assignedTo: "", goal: "",
        recurrence: due.includes("T") ? "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE" : "FREQ=MONTHLY;BYDAY=-1MO",
        ...(!due.includes("T") ? { recurrenceAnchor: "completion_date" as const } : {}), isRoutine: false,
        checklist: { items: [], input: "" }, shopping: { items: [], input: "", quantity: "1", category: "" },
        event: { start: "2026-12-12T14:25:31.123+05:30", end: "2026-12-12T15:25:31.987+05:30", location: "", allDay: false, calendar: "" },
        fields: [],
      }
      // Seed a prior valid snapshot through the real guarded API, independently of current form choices.
      const boardHeaders = await currentBoardWriteHeaders(page.request, "household", { origin }, origin + prefix)
      const seeded = await page.evaluate(async ({ prefix, snapshot, boardHeaders }) => {
        const path = prefix + "/api/task-drafts"
        const transport = { mode: "same-origin", referrerPolicy: "same-origin", cache: "no-store", redirect: "error" } as const
        const read = await fetch(path, { ...transport, method: "POST", headers: { ...boardHeaders, "content-type": "application/json" }, body: JSON.stringify({ action: "read" }) })
        if (read.status !== 200) throw new Error(`Draft read failed: ${read.status}`)
        const state = await read.json()
        const verified = await fetch(path, { ...transport, method: "HEAD", headers: { ...boardHeaders, "X-Meitheal-Draft-Context": state.context } })
        if (verified.status !== 204) throw new Error(`Draft lease verification failed: ${verified.status}`)
        const saved = await fetch(path, {
          ...transport, method: "PUT", headers: { ...boardHeaders, "content-type": "application/json", "X-Meitheal-Draft-Context": state.context },
          body: JSON.stringify({ action: "save", expected: null, attemptId: crypto.randomUUID(), snapshot }),
        })
        return { status: saved.status, body: await saved.json() }
      }, { prefix, snapshot, boardHeaders })
      expect(seeded.status).toBe(200)
      expect(seeded.body.draft.snapshot).toEqual(snapshot)
      await page.goto(origin + prefix + "/today")
      await openCapture(page)
      await draftAction(page, "Draft").click()
      await draftAction(page, "Resume draft").click()
      await expect(page.locator("#new-task-title-input")).toHaveValue(snapshot.title)
      expect(await page.locator("#new-task-title-input").evaluate(element => element.scrollHeight <= element.clientHeight)).toBe(true)
      await expect(page.locator("#new-task-priority")).toHaveValue("5")
      await expect(page.locator("#new-task-recurrence")).toHaveValue(snapshot.recurrence)
      await expect(page.locator("#nt-contextual-due")).toHaveValue(snapshot.due)
      await expect(page.locator("#nt-event-start")).toHaveValue("2026-12-12T03:55:31.123")
      await expect(page.locator("#nt-event-end")).toHaveValue("2026-12-12T04:55:31.987")
      const edited = { ...snapshot, description: "Edited unrelated description" }
      await page.getByRole("tab", { name: "Markdown", exact: true }).click()
      await page.locator("#new-task-desc-input").fill(edited.description)
      await draftAction(page, "Save draft").click()
      await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")
      const persisted = await page.evaluate(async ({ prefix, boardHeaders }) => {
        const response = await fetch(prefix + "/api/task-drafts", {
          mode: "same-origin", referrerPolicy: "same-origin", cache: "no-store", redirect: "error",
          method: "POST", headers: { ...boardHeaders, "content-type": "application/json" }, body: JSON.stringify({ action: "read" }),
        })
        if (response.status !== 200) throw new Error(`Draft readback failed: ${response.status}`)
        return (await response.json()).draft.snapshot
      }, { prefix, boardHeaders })
      expect(persisted).toEqual(edited)
      await page.reload()
      await openCapture(page)
      await draftAction(page, "Draft").click()
      await draftAction(page, "Resume draft").click()
      await expect(page.locator("#new-task-title-input")).toHaveValue(snapshot.title)
      await expect(page.locator("#new-task-priority")).toHaveValue("5")
      await expect(page.locator("#new-task-recurrence")).toHaveValue(snapshot.recurrence)
      const sent = page.waitForResponse(response => response.url() === origin + prefix + "/api/task-drafts"
        && response.request().method() === "PUT" && response.request().postDataJSON()?.action === "publish")
      await draftAction(page, "Publish draft").click()
      const published = await sent
      expect(published.status()).toBe(201)
      const publication = published.request().postDataJSON().task
      expect(publication).toMatchObject({
        title: snapshot.title, description: edited.description, priority: 5, recurrence_rule: snapshot.recurrence,
        due_date: due, start_date: snapshot.event.start, end_date: snapshot.event.end,
      })
      const task = await page.evaluate(async prefix => await (await fetch(prefix + "/api/tasks/MTH-1")).json(), prefix)
      expect(task).toMatchObject({ title: snapshot.title, description: edited.description, priority: 5,
        recurrence_rule: snapshot.recurrence, recurrence_anchor: snapshot.recurrenceAnchor ?? "due_date", due_date: due, start_date: snapshot.event.start, end_date: snapshot.event.end })
    })
  })
}
