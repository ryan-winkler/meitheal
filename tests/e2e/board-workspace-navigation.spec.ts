import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test as base, type BrowserContext, type Page } from "@playwright/test"
import { boardNavigationLinks, readBoardNavigationContext } from "../../apps/web/src/lib/board-workspace"
import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { shouldSkipBrowserSpecs } from "./_helpers"
import { launchPinBrowser, startCoreFixture } from "../scripts/task-pins-fixture"

base("Board navigation preserves placement and never maps a named workspace to Household", () => {
  const context = readBoardNavigationContext(new URL("https://example.test/boards/work?project=lighting&from=study&view=groups&section=goals"))!
  const links = boardNavigationLinks(context)
  const tasks = new URL(links.tasks, "https://example.test")
  expect(tasks.pathname).toBe("/boards/work")
  expect(tasks.searchParams.get("project")).toBe("lighting")
  expect(tasks.searchParams.get("from")).toBe("study")
  expect(links.planning).toBe("/planning?board_id=work&project_id=lighting&from=study#eisenhower")
  for (const href of [links.dashboard, links.today, links.upcoming, links.planning, links.progress, links.pillars, links.routines]) {
    const url = new URL(href, "https://example.test")
    expect(url.searchParams.get("board_id")).toBe("work")
    expect(url.searchParams.get("project_id")).toBe("lighting")
  }
  for (const href of [links.activity, links.mentionInbox, links.pinned, links.review]) {
    expect(new URL(href, "https://example.test").searchParams.get("board_id")).toBe("work")
  }
  expect(new URL(links.tasks, "https://example.test").searchParams.has("section")).toBe(false)
  expect(new URL(links.progress, "https://example.test").hash).toBe("#goals")
  expect(readBoardNavigationContext(new URL("https://example.test/boards"))).toBeUndefined()
  const household = boardNavigationLinks({ boardId: "household", area: "study", project: "lighting" })
  expect(household.progress).toBe("/progress?board_id=household&project_id=lighting#goals")
})

type Fixture = { page: Page; member: BrowserContext; app: string; origin: string; headers: Record<string, string> }
const test = base.extend<{ boards: Fixture }>({
  boards: async ({}, use) => {
    const work = await mkdtemp(join(tmpdir(), "board-workspace-navigation-"))
    const child = startCoreFixture(work, false, undefined, undefined, work)
    child.stdout?.resume()
    child.stderr?.resume()
    let browser
    try {
      const [fixture] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
      const origin = `https://127.0.0.1:${fixture.port}`
      const app = origin + fixture.configuredPath
      browser = await launchPinBrowser(work)
      const member = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: {}, serviceWorkers: "block" })
      member.setDefaultTimeout(8_000)
      await member.addCookies([{ name: "feedback-fixture", value: "member", url: origin }])
      const directory = await member.request.get(app + "/api/boards")
      expect(directory.status()).toBe(200)
      const headers = { origin, "x-meitheal-board-session": directory.headers()["x-meitheal-board-session"]! }
      await use({ page: await member.newPage(), member, app, origin, headers })
    } finally {
      await browser?.close()
      if (child.exitCode === null) {
        const stopped = once(child, "exit")
        child.kill("SIGTERM")
        await stopped
      }
      await rm(work, { recursive: true, force: true })
    }
  },
})

async function post(fixture: Fixture, path: string, data: object) {
  const response = await fixture.member.request.post(fixture.app + "/api" + path, { headers: fixture.headers, data })
  expect(response.ok(), await response.text()).toBe(true)
  return response.json()
}

async function namedWorkspace(fixture: Fixture) {
  const board = await post(fixture, "/boards", { name: "Workshop" })
  await post(fixture, `/boards/${board.id}/planning`, { action: "area", title: "Study" })
  let planning = await (await fixture.member.request.get(fixture.app + "/api/boards/" + board.id)).json()
  const area = planning.planning.areas[0]
  await post(fixture, `/boards/${board.id}/planning`, { action: "goal", areaId: area.id, title: "Better lighting" })
  planning = await (await fixture.member.request.get(fixture.app + "/api/boards/" + board.id)).json()
  const goal = planning.planning.goals[0]
  await post(fixture, `/boards/${board.id}/planning`, { action: "project", areaId: area.id, goalId: goal.id, title: "Desk light" })
  planning = await (await fixture.member.request.get(fixture.app + "/api/boards/" + board.id)).json()
  const project = planning.planning.projects[0]
  await post(fixture, `/boards/${board.id}/planning`, { action: "routine", areaId: area.id, projectId: project.id, title: "Check desk", cadence: "daily" })
  return { board, area, goal, project }
}

for (const kind of ["Household", "named"] as const) {
  test(`${kind} Board preserves its own Epic ticket, Project Area and keyboard swimlanes`, async ({ boards }) => {
    test.setTimeout(45_000)
    const { page, app } = boards
    const workspace = kind === "named" ? await namedWorkspace(boards) : null
    const boardId: string = workspace?.board.id ?? "household"
    const scoped = { ...boards, headers: { ...boards.headers, "x-meitheal-board-id": boardId } }
    const area = workspace?.area ?? await post(scoped, "/areas", { name: "Study" })
    const project = workspace?.project ?? await post(scoped, "/projects", { title: "Desk light", area_id: area.id })
    const otherArea = await post(scoped, "/areas", { name: "Garden" })
    const epic = await post(scoped, "/tasks", { title: "Restore the study", task_type: "epic", status: "complete" })
    const child = await post(scoped, "/tasks", { title: "Grouping fixture study", parent_id: epic.id, project_id: project.id })
    const other = await post(scoped, "/tasks", { title: "Grouping fixture garden", area_id: otherArea.id })
    expect(epic.ticket_key).toMatch(/^[A-Z0-9]+-\d+$/)
    if (kind === "Household") expect(epic.ticket_key).toMatch(/^MTH-/)
    else expect(epic.ticket_key).not.toMatch(/^MTH-/)

    const search = "Grouping fixture"
    await page.goto(`${app}/boards/${boardId}?${new URLSearchParams({ search, groupBy: "none" })}#kanban`)
    await expect(page.locator("#kanban-shell")).toHaveAttribute("data-kanban-booted", "true")
    await page.locator("#kanban-group-by-dropdown summary").click()
    await page.getByRole("button", { name: "By Epic", exact: true }).click()
    await expect(page).toHaveURL(url => url.searchParams.get("groupBy") === "epic")
    const group = (key: string) => page.locator(`.swimlane-group[data-swimlane-type="${key}"]`).filter({ has: page.locator(".kanban-card") })
    const epicGroup = group(`epic:${epic.id}`)
    const childCard = page.locator(`.kanban-card[data-id="${child.id}"]`)
    const otherCard = page.locator(`.kanban-card[data-id="${other.id}"]`)
    const epicLabel = `${epic.title} (${epic.ticket_key})`
    const heading = epicGroup.locator(".swimlane-header")
    await expect(epicGroup.locator(".swimlane-label")).toHaveText(epicLabel)
    await expect(epicGroup.locator(`.kanban-card[data-id="${child.id}"]`)).toBeVisible()
    await expect(group("epic:none").locator(".swimlane-label")).toHaveText("No Epic")
    await expect(group("epic:none").locator(`.kanban-card[data-id="${other.id}"]`)).toBeVisible()
    await heading.press("Enter")
    await expect(heading).toBeFocused()
    await expect(childCard).toBeHidden()
    await expect(otherCard).toBeVisible()
    await page.reload()
    await expect(heading).toHaveAttribute("aria-expanded", "false")
    await heading.press("Space")
    await expect(childCard).toBeVisible()

    const views = page.getByRole("navigation", { name: "Task views" })
    await views.getByRole("link", { name: "Table", exact: true }).click()
    await expect(page).toHaveURL(url => url.pathname.endsWith(`/boards/${boardId}`) && url.searchParams.get("search") === search)
    await expect(page.locator(`.group-header-row[data-group-key="epic:${epic.id}"] .group-label`)).toHaveText(epicLabel)
    await views.getByRole("link", { name: "Kanban", exact: true }).click()
    await expect(page).toHaveURL(url => url.pathname.endsWith(`/boards/${boardId}`) && url.searchParams.get("groupBy") === "epic" && url.searchParams.get("search") === search)
    await expect(epicGroup.locator(".swimlane-label")).toHaveText(epicLabel)
    await expect(epicGroup.locator(`.kanban-card[data-id="${child.id}"]`)).toBeVisible()
    await page.locator("#kanban-group-by-dropdown summary").click()
    await page.getByRole("button", { name: "By Area", exact: true }).click()
    await expect(group(area.id).locator(`.kanban-card[data-id="${child.id}"]`)).toBeVisible()
    await expect(group(otherArea.id).locator(`.kanban-card[data-id="${other.id}"]`)).toBeVisible()
  })
}

test("a committed Goal share returns a receipt and appears in the receiving Board", async ({ boards }) => {
  const source = await post(boards, "/boards", { name: "Sharing source" })
  const target = await post(boards, "/boards", { name: "Sharing destination" })
  const scoped = (id: string) => ({ ...boards, headers: { ...boards.headers, "x-meitheal-board-id": id } })
  const area = await post(scoped(target.id), "/areas", { name: "Receiving study" })
  const title = "Cross-Board fixture Goal"
  const goal = await post(scoped(source.id), "/goals", { title })
  const change = { action: "goal-share", id: goal.id, enabled: true,
    target: { kind: "area", boardId: target.id, areaId: area.id } }
  const receipt = await post(boards, `/boards/${source.id}/planning`, change)
  expect(receipt).toEqual({ ok: true, accessPending: false })
  const repeated = await post(boards, `/boards/${source.id}/planning`, change)
  expect(repeated).toEqual(receipt)
  const receiving = await boards.member.request.get(`${boards.app}/api/goals?board_id=${target.id}&area_id=${area.id}`)
  expect(receiving.ok()).toBe(true)
  expect((await receiving.json()).goals).toEqual([expect.objectContaining({ id: goal.id, title, shared: true })])
})

test("creating and closing a Board intake return their committed receipts", async ({ boards }) => {
  const board = await post(boards, "/boards", { name: "Receipt Board" })
  const path = `/boards/${board.id}`
  const model = await (await boards.member.request.get(`${boards.app}/api${path}`)).json()
  const lane = model.lanes.find((item: { key: string; id: string }) => item.key === "pending")
  const sender = model.people.find((person: { id: string }) => person.id === "fixture-member-two")
  expect(lane?.id).toBeTruthy()
  expect(sender?.id).toBeTruthy()
  const receipt = await post(boards, `${path}/intakes`, { label: "Fixture intake", laneId: lane.id, senderIds: [sender.id] })
  expect(receipt).toEqual({ id: expect.any(String), accessPending: false })
  const closed = await boards.member.request.patch(`${boards.app}/api${path}/intakes`, {
    headers: boards.headers, data: { id: receipt.id, enabled: false },
  })
  expect(closed.status()).toBe(200)
  expect(await closed.json()).toEqual({ ok: true, accessPending: false })
})

test("repeat capture keeps the chosen Project after a lost reply and starts with a blank title", async ({ boards }) => {
  const { page, app } = boards
  const { board, area, project } = await namedWorkspace(boards)
  await page.goto(app + "/boards/" + board.ticketPrefix)
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  const title = page.locator("#new-task-title-input")
  await expect(title).toBeFocused()
  await title.fill("Ask jo@example.org about Friday #12")
  const group = page.locator("#new-task-area")
  const placement = page.locator("#new-task-project")
  if (!await placement.isVisible()) await page.locator("#nt-options > summary").click()
  await placement.selectOption(project.id)
  await expect(group).toHaveValue(area.id)

  const formatting = page.locator("#nt-format")
  await expect(page.locator("#nt-format-tools")).toBeHidden()
  await formatting.click()
  await expect(page.locator("#nt-format-tools")).toBeVisible()
  await formatting.click()
  const toggle = page.locator("#nt-split-toggle")
  const another = page.locator("#submit-new-task-another")
  await toggle.press("ArrowDown")
  await expect(another).toBeFocused()
  await expect(another.locator("kbd")).toBeVisible()
  await page.keyboard.press("End")
  await expect(page.locator('[data-after-create="open"]')).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(toggle).toBeFocused()

  const saved: { id: string, area_id: string, project_id: string, title: string }[] = []
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    expect(route.request().headers()["x-meitheal-board-id"]).toBe(board.id)
    const result = await route.fetch()
    expect(result.status()).toBe(201)
    saved.push(await result.json())
    if (saved.length === 1) return route.abort("failed")
    return route.fulfill({ response: result })
  })
  await toggle.press("Enter")
  await another.press("Enter")
  await expect(page.locator("#nt-split-menu")).toBeHidden()
  await page.locator("#nt-check-save").click()
  await expect(title).toBeFocused()
  await expect(title).toHaveValue("")
  await expect(placement).toHaveValue(project.id)
  await expect(group).toHaveValue(area.id)
  await title.fill("Fit the shelf")
  await expect(page.locator("#submit-new-task-another")).toBeEnabled()
  await title.press("Control+Shift+Enter")
  await expect(title).toHaveValue("")
  await expect(title).toBeFocused()
  await expect(placement).toHaveValue(project.id)
  expect(saved.map(task => task.title)).toEqual(["Ask jo@example.org about Friday #12", "Fit the shelf"])
  for (const task of saved) expect(task).toMatchObject({ area_id: area.id, project_id: project.id })
  await page.keyboard.press("Escape")
  for (const task of saved) await expect(page.locator(`.kanban-card[data-id="${task.id}"]`)).toHaveCount(1)
})

test("repeat capture recovers on a renamed Board after the connection drops before the reply", async ({ boards }) => {
  const { page, app, origin, member } = boards
  await member.addCookies([{ name: "feedback-fixture", value: "admin", url: origin }])
  const headers = await currentBoardWriteHeaders(member.request, "household", { origin }, app)
  const url = app + "/api/boards/household"
  const { board } = await (await member.request.get(url)).json()
  const renamed = await member.request.patch(url, {
    headers, data: { action: "rename", name: "Church", revision: board.revision },
  })
  expect(renamed.status(), await renamed.text()).toBe(200)
  const area = await post({ ...boards, headers }, "/areas", { name: "Garage" })
  const project = await post({ ...boards, headers }, "/projects", { title: "Storage", area_id: area.id })
  await page.goto(app + "/boards/MTH")
  const overlay = page.locator("#new-task-overlay")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  await expect(page.locator("#nt-capture-board")).toContainText("Church")
  const title = page.locator("#new-task-title-input")
  await title.fill("Label the bins")
  const placement = page.locator("#new-task-project")
  if (!await placement.isVisible()) await page.locator("#nt-options > summary").click()
  await placement.selectOption(project.id)
  let creates = 0
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    creates++
    const result = await route.fetch()
    expect(result.status()).toBe(201)
    await page.evaluate(() => window.dispatchEvent(new Event("offline")))
    await route.abort("failed")
  })
  await expect(page.locator("#submit-new-task-another")).toBeEnabled()
  await title.press("Control+Shift+Enter")
  await expect(overlay).toBeHidden()
  await page.evaluate(() => window.dispatchEvent(new Event("online")))
  await page.locator("#nt-check-save").click()
  await expect(title).toHaveValue("")
  await expect(title).toBeFocused()
  await expect(placement).toHaveValue(project.id)
  expect(creates).toBe(1)
})

test("repeat capture shares a prefill through the HA panel and publishes a draft at phone width", async ({ boards }) => {
  const { page, app, origin, member } = boards
  const { board, area, project } = await namedWorkspace(boards)
  await page.setViewportSize({ width: 320, height: 740 })
  await page.route("**/api/health", route => route.fulfill({ json: { supervisor_reachable: true, addon_slug: "local_meitheal_canary" } }))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => { document.documentElement.dataset.copied = value },
    } })
  })
  await page.goto(app + "/boards/" + board.ticketPrefix + "?search=omit-this#kanban")
  const overlay = page.locator("#new-task-overlay")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.("standard_action", { customFields: { note: "Private template value" } }))
  const title = page.locator("#new-task-title-input")
  await title.fill("Benches & lamps")
  const placement = page.locator("#new-task-project")
  if (!await placement.isVisible()) await page.locator("#nt-options > summary").click()
  await placement.selectOption(project.id)
  await page.locator("#nt-copy-prefill-link").click()
  await expect(page.locator("html")).toHaveAttribute("data-copied", /^https:/)
  const panel = new URL((await page.locator("html").getAttribute("data-copied"))!)
  expect(panel.pathname).toBe("/local_meitheal_canary")
  expect([...panel.searchParams.keys()]).toEqual(["meitheal"])
  const work = new URL(panel.searchParams.get("meitheal")!, origin)
  expect(work.pathname).toBe("/boards/" + board.ticketPrefix)
  expect(work.searchParams.get("title")).toBe("Benches & lamps")
  expect(work.searchParams.get("project_id")).toBe(project.id)
  expect(work.searchParams.get("area_id")).toBe(area.id)
  expect(work.searchParams.has("search")).toBe(false)
  expect(work.searchParams.has("custom_fields")).toBe(false)
  expect(work.hash).toBe("")

  const recipient = await member.newPage()
  await recipient.route(origin + "/local_meitheal_canary**", route => route.fulfill({
    contentType: "text/html",
    body: `<home-assistant><iframe width="1080" height="760" src="${app}/"></iframe></home-assistant>`,
  }))
  await recipient.goto(panel.href)
  const frame = recipient.frameLocator("iframe")
  await expect(frame.locator("#new-task-title-input")).toHaveValue("Benches & lamps")
  await expect(frame.locator("#new-task-project")).toHaveValue(project.id)
  await recipient.close()

  await overlay.getByRole("button", { name: "Draft", exact: true }).click()
  await overlay.getByRole("button", { name: "Save draft", exact: true }).click()
  await expect(page.locator("#nt-draft-status")).toHaveText("Draft saved.")
  await page.locator("#nt-split-toggle").click()
  const menu = page.locator("#nt-split-menu")
  await expect(menu).toBeVisible()
  if (process.env.MEITHEAL_FORM_SCREENSHOT_DIR) {
    await page.screenshot({ path: process.env.MEITHEAL_FORM_SCREENSHOT_DIR + "/publish-menu.png", animations: "disabled" })
  }
  expect(await menu.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  const box = (await menu.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(320)
  await menu.getByRole("menuitem", { name: "Publish and add another" }).click()
  await expect(title).toHaveValue("")
  await expect(title).toBeFocused()
  await expect(placement).toHaveValue(project.id)
  await expect(page.locator("#submit-new-task-another")).toContainText("Create and add another")
})

test("a missing parent needs a decision before opening a separate task", async ({ boards }) => {
  const { page, app } = boards
  const { board } = await namedWorkspace(boards)
  let writes = 0
  page.on("request", request => {
    if (request.method() === "POST" && request.url() === app + "/api/tasks") writes++
  })
  const url = app + "/boards/" + board.ticketPrefix + "?create=1&title=New+lamp&parent_id=unavailable"
  const open = page.getByRole("button", { name: "Open without parent" })
  await page.goto(url)
  await expect(open).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(open).toBeHidden()
  await expect(page.locator("#new-task-overlay")).toBeHidden()
  await page.goto(url)
  await open.click()
  await expect(page.locator("#new-task-title-input")).toHaveValue("New lamp")
  await expect(page.locator("#new-task-parent-id")).toHaveValue("")
  expect(new URL(page.url()).searchParams.has("parent_id")).toBe(false)
  expect(writes).toBe(0)
})

test("repeat capture restores a suspended editor only on its original page", async ({ boards }) => {
  const { page, app } = boards
  const { board, project } = await namedWorkspace(boards)
  await page.goto(app + "/boards/" + board.ticketPrefix)
  const overlay = page.locator("#new-task-overlay")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(projectId => window.openNewTaskModal?.("standard_action", { title: "Keep on this Board", projectId }), project.id)
  const title = page.locator("#new-task-title-input")
  const placement = page.locator("#new-task-project")
  await expect(placement).toHaveValue(project.id)
  await page.evaluate(() => window.openNewTaskModal?.("checklist", { title: "Second list", checklistItems: ["Lamp", "Plug"] }))
  await expect(title).toHaveValue("Second list")
  await expect(page.locator("#nt-checklist-items-container li")).toHaveCount(2)
  await page.keyboard.press("Escape")
  await expect(title).toHaveValue("Keep on this Board")
  await expect(placement).toHaveValue(project.id)
  await expect(title).toBeFocused()
  await page.evaluate(() => window.openNewTaskModal?.("standard_action", { title: "Another task" }))
  await expect(title).toHaveValue("Another task")
  await page.goto(app + "/boards/MTH")
  await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  await expect(title).toHaveValue("")
  await page.keyboard.press("Escape")
  await expect(overlay).toBeHidden()
})

for (const addAnother of [false, true]) {
  test(`repeat capture restores the first editor after a nested save${addAnother ? " and add another" : ""}`, async ({ boards }) => {
    const { page, app, member } = boards
    const { board, area, project } = await namedWorkspace(boards)
    await page.goto(app + "/boards/" + board.ticketPrefix)
    const overlay = page.locator("#new-task-overlay")
    await expect(overlay).toHaveAttribute("data-new-task-controller", "ready")
    const title = page.locator("#new-task-title-input")
    const placement = page.locator("#new-task-project")
    let creates = 0
    let navigations = 0
    page.on("request", request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++
      if (request.method() === "POST" && request.url() === app + "/api/tasks") creates++
    })
    await page.evaluate(projectId => window.openNewTaskModal?.("standard_action", { projectId }), project.id)
    await title.fill("Keep the first task")
    await expect(placement).toHaveValue(project.id)
    await page.evaluate(areaId => window.openNewTaskModal?.("checklist", {
      title: "Check the light", checklistItems: ["Lamp", "Plug"], areaId,
    }), area.id)
    await expect(title).toHaveValue("Check the light")
    await expect(page.locator(addAnother ? "#submit-new-task-another" : "#submit-new-task-btn")).toBeEnabled()
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url() === app + "/api/tasks")
    await title.press(addAnother ? "Control+Shift+Enter" : "Control+Enter")
    const response = await saved
    expect(response.status()).toBe(201)
    const task = await response.json()
    expect(task).toMatchObject({ title: "Check the light", area_id: area.id, project_id: null })
    const headers = response.request().headers()
    expect(headers["x-meitheal-board-id"]).toBe(board.id)
    const receipt = await member.request.get(app + "/api/tasks?captureReceipt=1", { headers: {
      ...boards.headers, "x-meitheal-board-id": board.id,
      "x-meitheal-capture-attempt": headers["x-meitheal-capture-attempt"]!,
    } })
    expect(receipt.status()).toBe(200)
    expect(await receipt.json()).toMatchObject({ id: task.id })
    if (addAnother) {
      await expect(title).toHaveValue("")
      await expect(title).toBeFocused()
      await page.keyboard.press("Escape")
    }
    await expect(title).toHaveValue("Keep the first task")
    await expect(placement).toHaveValue(project.id)
    await expect(title).toBeFocused()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", {
      detail: { action: "child-created" },
    })))
    await title.press("End")
    await page.keyboard.type(" here")
    await expect(title).toHaveValue("Keep the first task here")
    await expect(placement).toHaveValue(project.id)
    expect(navigations).toBe(0)
    await page.keyboard.press("Escape")
    await expect(overlay).toBeHidden()
    await expect(page.locator(`.kanban-card[data-id="${task.id}"]`)).toHaveCount(1)
    expect(creates).toBe(1)
  })
}

test("repeat capture keeps later edits when checking a lost reply", async ({ boards }) => {
  const { page, app } = boards
  await page.goto(app + "/boards/MTH")
  await expect(page.locator("#new-task-overlay")).toHaveAttribute("data-new-task-controller", "ready")
  await page.evaluate(() => window.openNewTaskModal?.())
  const title = page.locator("#new-task-title-input")
  await title.fill("Water the garden")
  let creates = 0
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    creates++
    expect((await route.fetch()).status()).toBe(201)
    return route.abort("failed")
  })
  await expect(page.locator("#submit-new-task-another")).toBeEnabled()
  await title.press("Control+Shift+Enter")
  const check = page.locator("#nt-check-save")
  await expect(check).toBeVisible()
  await title.fill("Water the roses")
  await check.click()
  await expect(check).toHaveText("Open task")
  await expect(page.locator("#nt-create-receipt-status")).toContainText("Copy any later edits")
  await expect(title).toHaveValue("Water the roses")
  await expect(page.locator("#submit-new-task-btn")).toBeDisabled()
  expect(creates).toBe(1)
})

test("Household is a peer Board and every scoped workspace destination retains the selected Board and Project", async ({ boards }, info) => {
  test.setTimeout(90_000)
  const { page, app } = boards
  const { board, project, area } = await namedWorkspace(boards)
  await page.goto(app + "/boards")
  const grid = page.locator(".board-directory-grid")
  await expect(grid.locator(':scope > [data-board-card="household"]')).toHaveCount(1)
  await expect(grid.locator(`:scope > [data-board-card="${board.id}"]`)).toHaveCount(1)
  await expect(page.getByRole("navigation", { name: "Planning", exact: true })).toHaveCount(0)
  const sameSidebarRows = page.locator("[data-sidebar-boards] > [data-named-board-shortcut]")
  await expect(sameSidebarRows).toHaveCount(2)
  for (const id of ["household", board.id]) {
    const row = sameSidebarRows.and(page.locator(`[data-named-board-shortcut="${id}"]`))
    await expect(row.locator(".sidebar-board-row")).toHaveCSS("border-top-width", "0px")
    await expect(row.getByRole("button", { name: /^Areas in / })).toBeVisible()
  }
  await page.screenshot({ path: info.outputPath("one-board-collection.png"), fullPage: true })

  await page.goto(app + `/boards/${board.id}?project=${project.id}&from=${area.id}#kanban`)
  const workspace = page.getByRole("navigation", { name: "Board workspace", exact: true })
  const main = (key: string) => page.locator(`.sidebar [data-page="${key}"]`).first()
  await expect(page.locator("#tasks-submenu-toggle")).toBeVisible()
  for (const key of ["dashboard", "today", "upcoming", "planning", "progress"]) {
    await expect.poll(async () => {
      const href = (await main(key).getAttribute("href"))!
      const url = new URL(href, app)
      return [url.searchParams.get("board_id"), url.searchParams.get("project_id")]
    }).toEqual([board.id, project.id])
  }
  const tasksUrl = new URL((await main("tasks").getAttribute("href"))!, app)
  expect(tasksUrl.pathname).toContain("/boards/" + board.id)
  expect(tasksUrl.searchParams.get("project")).toBe(project.id)
  await workspace.getByRole("link", { name: "Goals", exact: true }).click()
  await expect(page.locator("#goals-tab-root")).toContainText("Better lighting")
  expect(new URL(page.url()).searchParams.get("project_id")).toBe(project.id)
  expect(new URL(page.url()).hash).toBe("#goals")
  await selectProgressRoutines(page)
  await expect(page.locator("#habits-shell")).toContainText("Check desk")
  expect(new URL(page.url()).searchParams.get("project_id")).toBe(project.id)
  await main("planning").click()
  await expect(page).toHaveURL(url => url.pathname.endsWith("/planning") && url.hash === "#eisenhower" &&
    url.searchParams.get("board_id") === board.id && url.searchParams.get("project_id") === project.id)
  await page.locator(".planning-context-bar").getByRole("link", { name: /^Back to / }).click()
  await expect(page.locator("#kanban-shell")).toHaveAttribute("data-kanban-booted", "true")
  // View shortcuts may switch in place or reload; poll the address instead of waiting for a load event.
  const inProjectView = (view: string) => expect(page).toHaveURL(url => url.pathname.endsWith("/boards/" + board.id) &&
    url.searchParams.get("project") === project.id && (url.searchParams.get("view") === view || url.hash === "#" + view))
  await page.keyboard.press("c")
  await inProjectView("calendar")
  // Calendar is a full page load; its view shortcuts bind once the page has loaded.
  await page.waitForLoadState("load")
  // On Calendar, T jumps to today; the Tasks-page view key 2 opens Table.
  await page.keyboard.press("2")
  await inProjectView("table")
  await page.keyboard.press("?")
  await expect(page.locator("#shortcut-modal")).toBeVisible()
  await expect(page.locator('#shortcut-modal [data-shortcut-scope="tasks"]')).toHaveText([
    "Kanban view", "Table view", "Calendar view", "Timeline view",
  ])
  await page.keyboard.press("Escape")
  await page.keyboard.press("n")
  const title = page.locator("#new-task-title-input")
  await expect(title).toBeVisible()
  await title.fill("Project keyboard capture")
  await page.locator("#nt-split-toggle").click()
  await page.locator('[data-after-create="open"]').click()
  const written = page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname.endsWith("/api/tasks"))
  await page.locator("#submit-new-task-btn").click()
  const receipt = await written
  expect(receipt.status()).toBe(201)
  expect(await receipt.json()).toMatchObject({ title: "Project keyboard capture", area_id: area.id, project_id: project.id })
  const inspector = page.getByRole("dialog", { name: "Task detail: Project keyboard capture", exact: true })
  await expect(inspector).toBeVisible()
  await inspector.getByRole("button", { name: "Close detail", exact: true }).press("Enter")
  await expect(inspector).toBeHidden()
  await page.locator('[data-named-board-shortcut="household"]').getByRole("link", { name: "Household", exact: true }).click()
  await expect(page).toHaveURL(url => url.pathname.endsWith("/boards/household"))
  await expect(page.locator("#tasks-submenu-toggle")).toBeVisible()
  await expect.poll(async () => new URL((await main("today").getAttribute("href"))!, app).searchParams.get("board_id")).toBe("household")
  await main("planning").click()
  await expect(page).toHaveURL(app + "/planning?board_id=household#eisenhower")
  await page.goto(app + `/boards/${board.id}?project=${project.id}#kanban`)
  await expect(page.locator("#tasks-submenu-toggle")).toBeVisible()
  await page.reload()
  await expect.poll(async () => new URL((await main("progress").getAttribute("href"))!, app).searchParams.get("board_id")).toBe(board.id)
})

async function selectProgressRoutines(page: Page) {
  const tab = page.locator("#progress-bar-tabs").getByRole("link", { name: "Routines", exact: true })
  if (await tab.isVisible()) await tab.click()
  else {
    await page.locator("#progress-bar-switcher-btn").click()
    await page.getByRole("menuitem", { name: "Routines", exact: true }).click()
  }
}

test("Household Goals and Routines consume the Area scope and scoped navigation stays usable on phones and navbar", async ({ boards }, info) => {
  test.setTimeout(90_000)
  const { page, app } = boards
  const area = await post(boards, "/areas", { name: "Study" })
  const otherArea = await post(boards, "/areas", { name: "Garden" })
  await post(boards, "/goals", { title: "Study goal", area_id: area.id })
  await post(boards, "/goals", { title: "Garden goal", area_id: otherArea.id })
  await post(boards, "/habits", { name: "Study routine", area_id: area.id })
  await post(boards, "/habits", { name: "Garden routine", area_id: otherArea.id })
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 780 })
    await page.goto(app + `/boards/household?area=${area.id}#kanban`)
    const workspace = page.getByRole("navigation", { name: "Board workspace", exact: true })
    expect(new URL((await page.locator('#mobile-tab-bar [data-page="tasks"]').getAttribute("href"))!, app).searchParams.get("area")).toBe(area.id)
    await workspace.getByRole("link", { name: "Goals", exact: true }).click()
    await expect(page.locator("#goals-tab-root")).toContainText("Study goal")
    await expect(page.locator("#goals-tab-root")).not.toContainText("Garden goal")
    expect(new URL(page.url()).searchParams.get("area_id")).toBe(area.id)
    await selectProgressRoutines(page)
    await expect(page.locator("#habits-shell")).toContainText("Study routine")
    await expect(page.locator("#habits-shell")).not.toContainText("Garden routine")
    expect(new URL(page.url()).searchParams.get("area_id")).toBe(area.id)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.screenshot({ path: info.outputPath(`scoped-routines-${width}.png`), fullPage: true })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.evaluate(() => localStorage.setItem("meitheal-appearance", JSON.stringify({ navigation: "navbar" })))
  await page.reload()
  await expect(page.locator("html")).toHaveAttribute("data-appearance-navigation", "navbar")
  await page.getByRole("link", { name: /^Back to Household/ }).click()
  await expect(page.getByRole("navigation", { name: "Board workspace", exact: true })).toBeVisible()
  expect(new URL(page.url()).searchParams.get("area")).toBe(area.id)
})


base("real Household Astro swaps retain the sidebar and update its scoped destinations", async ({ page, request, baseURL }) => {
  base.skip(shouldSkipBrowserSpecs(), "Requires the direct local Astro app")
  const headers = await currentBoardWriteHeaders(request, "household", { origin: new URL(baseURL!).origin })
  const response = await request.post("/api/areas", { headers, data: { name: "Direct study" } })
  expect(response.status()).toBe(201)
  const area = await response.json()
  await page.goto(`/boards/household?area=${area.id}#kanban`)
  await page.locator("#sidebar").evaluate(node => { node.dataset.continuityProbe = "retained" })
  await page.evaluate(() => {
    const state = window as typeof window & { boardNavigationSwaps?: number }
    state.boardNavigationSwaps = 0
    document.addEventListener("astro:after-swap", () => { state.boardNavigationSwaps!++ })
  })
  await page.getByRole("navigation", { name: "Board workspace", exact: true }).getByRole("link", { name: "Goals", exact: true }).click()
  await expect(page.locator("#goals-tab-root")).toHaveAttribute("data-area-id", area.id)
  await expect(page.locator("#sidebar")).toHaveAttribute("data-continuity-probe", "retained")
  expect(await page.evaluate(() => (window as typeof window & { boardNavigationSwaps?: number }).boardNavigationSwaps)).toBeGreaterThan(0)
  const main = (key: string) => page.locator(`.sidebar [data-page="${key}"]`).first()
  expect(new URL((await main("tasks").getAttribute("href"))!, baseURL).searchParams.get("area")).toBe(area.id)
  await main("tasks").click()
  await expect(page.locator("#kanban-shell")).toHaveAttribute("data-kanban-booted", "true")
  await expect(page.locator("#sidebar")).toHaveAttribute("data-continuity-probe", "retained")
  await main("planning").click()
  expect(new URL(page.url()).searchParams.get("area")).toBe(area.id)
  await expect(page.locator("#sidebar")).toHaveAttribute("data-continuity-probe", "retained")
  await main("progress").click()
  await expect(page.locator("#goals-tab-root")).toHaveAttribute("data-area-id", area.id)
  await expect(page.locator("#sidebar")).toHaveAttribute("data-continuity-probe", "retained")
})

test("Board bookmarks keep the same authorized task across two key changes", async ({ boards }) => {
  const { page, app, member, headers, origin } = boards
  const { id } = await post(boards, "/boards", { name: "Household repairs", ticketPrefix: "HOME" })
  const scoped = { ...boards, headers: { ...headers, "x-meitheal-board-id": id } }
  const task = await post(scoped, "/tasks", { title: "Choose the kitchen paint" })
  expect(task.ticket_key).toBe("HOME-1")
  const change = async (ticketPrefix: string, expectedStatus = 200) => {
    const url = app + "/api/boards/" + id
    const { board } = await (await member.request.get(url)).json()
    const result = await member.request.patch(url, {
      headers: scoped.headers, data: { action: "ticket-prefix", ticketPrefix, revision: board.revision },
    })
    expect(result.status(), await result.text()).toBe(expectedStatus)
  }
  await change("HOUSE")
  await change("PAINT")
  const newTask = await post(scoped, "/tasks", { title: "Paint the hall" })
  expect(newTask.ticket_key).toBe("PAINT-2")
  const duplicate = await member.request.post(app + "/api/boards", { headers, data: { name: "Elsewhere", ticketPrefix: "home" } })
  expect(duplicate.status()).toBe(409)
  const other = await post(boards, "/boards", { name: "Home" })
  expect(other.ticketPrefix).not.toBe("HOME")
  await change(other.ticketPrefix, 409)

  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }))
  await page.route("**/api/health", route => route.fulfill({ json: { supervisor_reachable: true, addon_slug: "local_meitheal_canary" } }))
  await page.goto(app + "/boards")
  await page.getByRole("button", { name: "Copy link to Household repairs" }).press("Enter")
  const manual = page.getByLabel("Link to Household repairs", { exact: true })
  await expect(manual).toBeFocused()
  await expect(manual).toHaveValue(origin + "/local_meitheal_canary?meitheal=/boards/PAINT")
  await expect(page.locator(`[data-board-card="${id}"] .board-name`)).toHaveAttribute("href", new URL(app).pathname + "/boards/PAINT")
  for (const address of ["HOME", "house", "PAINT", id]) {
    const response = await page.goto(app + "/boards/" + address)
    expect(response?.status(), address).toBe(200)
    await expect(page.locator('meta[name="meitheal-work-board"]')).toHaveAttribute("content", id)
    await expect(page.locator(`.kanban-card[data-id="${task.id}"]`).first()).toBeVisible()
    await expect.poll(async () => new URL((await page.locator('#sidebar [data-page="today"]').first().getAttribute("href"))!, app).searchParams.get("board_id")).toBe(id)
  }
  for (const path of ["/tickets/home-001", "/t/HOUSE-1", "/home-1", "/tickets/PAINT-1"]) {
    await page.goto(app + path)
    await expect(page.locator("#td-title")).toHaveValue(task.title)
    await expect(page).toHaveURL(app + "/tickets/PAINT-1")
  }
  const old = await member.request.get(app + "/tickets/HOME-1?comment=7", { maxRedirects: 0 })
  expect(old.headers().location).toBe(new URL(app).pathname + "/tickets/PAINT-1?comment=7")
  expect(old.headers()["cache-control"]).toContain("no-store")
  for (const path of ["/tickets/HOME-2", "/boards/HOME?board_id=household", "/tickets/HOME-1?board=household",
    `/boards/HOME?board=${id}&board=${id}`, "/tickets/HOME-1?board_id="]) {
    const response = await member.request.get(app + path, { maxRedirects: 0 })
    expect(response.status(), path).toBe(404)
    expect(response.headers().location).toBeUndefined()
  }
  await member.addCookies([{ name: "feedback-fixture", value: "member-two", url: origin }])
  for (const path of ["/boards/HOME", "/tickets/HOME-1"]) {
    const response = await member.request.get(app + path, { maxRedirects: 0 })
    expect(response.status()).toBe(404)
    expect(response.headers().location).toBeUndefined()
    expect(await response.text()).not.toContain(task.title)
  }
})
