import { expect } from "@playwright/test"

import { currentBoardWriteHeaders } from "../helpers/current-board-http"
import { test } from "../scripts/settings-persistence-fixture"

test("planning requires a complete pair and rechecks the proposal after a new local overlap", async ({ household, request }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const create = async (title: string) => {
    const response = await request.post("/api/tasks", { headers, data: { title, due_date: "2027-01-21" } })
    expect(response.status()).toBe(201)
    return response.json()
  }
  const task = await create("Plan planting")
  const other = await create("Choose pots")
  const path = "/api/tasks/" + task.id
  const proposed = { start: "2027-01-18T10:00:00.000Z", end: "2027-01-18T10:45:00.000Z" }
  const check = () => request.post(path + "/work-block-conflicts", { headers, data: proposed })
  const preview = await check()
  expect(preview.status(), await preview.text()).toBe(200)
  expect(preview.headers()["cache-control"]).toContain("no-store")
  const original = await preview.json()
  expect(original.overlaps).toEqual([])
  const times = { time_block_start: proposed.start, time_block_end: proposed.end }
  const version = { updated_at: task.task_version }
  const save = (data: Record<string, unknown>) => request.put(path, { headers, data })
  expect((await save(times)).status()).toBe(400)
  expect((await save({ ...version, time_block_start: proposed.start })).status()).toBe(400)
  expect((await save({ ...version, ...times, time_block_end: null })).status()).toBe(400)
  expect((await save({ ...times, updated_at: task.task_version + 1 })).status()).toBe(409)
  expect((await save({ ...version, ...times, status: " Complete " })).status()).toBe(409)
  expect((await save({ ...version, ...times, task_kind: " CALENDAR_EVENT " })).status()).toBe(409)
  const occupied = await request.put("/api/tasks/" + other.id, { headers, data: { ...times, updated_at: other.task_version } })
  expect(occupied.status()).toBe(200)
  const confirm = (result: { context: string, timezone: string }) => save({
    ...times, ...version, work_block_context: result.context, work_block_timezone: result.timezone,
  })
  const stale = await confirm(original)
  expect(stale.status()).toBe(409)
  expect((await stale.json()).code).toBe("TASK_WORK_BLOCK_CONTEXT_CHANGED")
  const renewed = await (await check()).json()
  expect(renewed.overlaps).toEqual([{ kind: "task", ...proposed }])
  const saved = await confirm(renewed)
  expect(saved.status(), await saved.text()).toBe(200)
  expect(await saved.json()).toMatchObject({ ...times, due_date: "2027-01-21" })
  const agenda = await request.post("/api/calendar/agenda", { headers, data: {
    date: "2027-01-18", filters: "", limit: 1, offset: 0,
  } })
  expect(agenda.status(), await agenda.text()).toBe(200)
  const results = await agenda.json()
  expect(results.total).toBe(2)
  expect(results.tasks).toHaveLength(1)
  expect(results.tasks[0]).toMatchObject({ workBlock: proposed, due_date: "2027-01-21" })
})

test("two simultaneous plans for one free slot require a new check on the later save", async ({ household, request }) => {
  const headers = await currentBoardWriteHeaders(request, "household", { origin: household.origin })
  const start = "2027-01-19T13:00:00.000Z"
  const end = "2027-01-19T14:00:00.000Z"
  const plans = await Promise.all(["Hang the gate", "Paint the shed"].map(async title => {
    const created = await request.post("/api/tasks", { headers, data: { title } })
    expect(created.status()).toBe(201)
    const { id, task_version } = await created.json()
    const path = "/api/tasks/" + id
    const check = () => request.post(path + "/work-block-conflicts", { headers, data: { start, end } })
    const preview = await (await check()).json()
    expect(preview.overlaps).toEqual([])
    const save = ({ context, timezone }: typeof preview) => request.put(path, { headers, data: {
      time_block_start: start, time_block_end: end, updated_at: task_version,
      work_block_context: context, work_block_timezone: timezone,
    } })
    return { check, save, preview }
  }))
  const replies = await Promise.all(plans.map(plan => plan.save(plan.preview)))
  expect(replies.map(response => response.status()).sort()).toEqual([200, 409])
  const index = replies.findIndex(response => response.status() === 409)
  expect((await replies[index]!.json()).code).toBe("TASK_WORK_BLOCK_CONTEXT_CHANGED")
  const later = plans[index]!
  const renewed = await (await later.check()).json()
  expect(renewed.overlaps).toEqual([{ kind: "task", start, end }])
  expect((await later.save(renewed)).status()).toBe(200)
})
