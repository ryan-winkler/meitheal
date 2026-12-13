import { randomUUID } from "node:crypto"
import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("checklist conversion checks the saved order and commits the child and removal once", async ({ household, request }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const first = { id: "desk", text: "Measure", done: false }
  const second = { id: "door", text: "Measure", done: false }
  const before = JSON.stringify([first, second])
  const created = await request.post("/api/tasks", { headers, data: { title: "Work", checklists: before, task_type: "epic" } })
  expect(created.status(), await created.text()).toBe(201)
  const parent = await created.json()
  const path = "/api/tasks/" + parent.id
  const read = async () => (await request.get(path, { headers })).json()
  const children = async () => (await (await request.get("/api/tasks?parent_id=" + parent.id, { headers })).json()).tasks
  const key = randomUUID()
  const convert = (expected: string, index: number, title = first.text) => request.post("/api/tasks", {
    headers: { ...headers, "Idempotency-Key": key },
    data: { title, parent_id: parent.id, task_type: "story", checklist_step: { expected, index } },
  })
  const changed = JSON.stringify([second, first])
  const reordered = await request.put(path, { headers, data: { checklists: changed, expected_checklists: before } })
  expect(reordered.status(), await reordered.text()).toBe(200)
  expect((await convert(before, 0)).status()).toBe(409)
  expect((await convert(changed, 1, "Something else")).status()).toBe(400)
  expect(await children()).toHaveLength(0)
  expect((await read()).checklists).toBe(changed)
  const saved = await convert(changed, 1)
  expect(saved.status(), await saved.text()).toBe(201)
  const child = await saved.json()
  expect(child.parent_id).toBe(parent.id)
  expect((await read()).checklists).toBe(JSON.stringify([second]))
  const repeated = await convert(changed, 1)
  expect(repeated.status()).toBe(201)
  expect(repeated.headers()["idempotency-key-status"]).toBe("cached")
  expect((await repeated.json()).id).toBe(child.id)
  expect((await convert(changed, 0)).status()).toBe(409)
  expect(await children()).toHaveLength(1)
  expect((await read()).checklists).toBe(JSON.stringify([second]))
})

test("inline child creation ignores double activation and recovers the first save", async ({ page, request, household }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const parent = await request.post("/api/tasks", { headers, data: { title: "Sort tools", task_type: "epic" } })
  expect(parent.status()).toBe(201)
  const { id } = await parent.json()
  const children = new Set<string>()
  await page.goto("/tasks")
  await page.locator(`.kanban-card[data-id="${id}"] .card-open-btn`).click()
  await expect(page.locator("#task-detail-overlay")).toHaveAttribute("data-open-task-id", id)
  const input = page.locator("#td-add-subtask-input")
  const add = page.locator("#td-add-subtask-submit")
  await page.locator("#td-add-subtask-btn").click()
  await input.fill("Find the drill")
  let requests = 0
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue()
    requests++
    const result = await route.fetch()
    expect(result.status()).toBe(201)
    children.add((await result.json()).id)
    if (requests === 1) return route.fulfill({ status: 201, json: {} })
    await route.fulfill({ response: result })
  })
  await add.evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  await expect(input).toBeEnabled()
  await expect(input).toHaveValue("Find the drill")
  expect(requests).toBe(1)
  await add.click()
  await expect(page.locator("#td-link-children")).toContainText("Find the drill")
  expect(requests).toBe(2)
  expect(children.size).toBe(1)
})
