import { expect, test } from "@playwright/test"

import { isWorkBlockEligible, parseTaskWorkBlock } from "../../apps/web/src/domains/tasks/task-work-block"
import { calendarIntervalOverlaps, householdDayRanges, householdTimeCandidates } from "../../apps/web/src/lib/date"

const zone = "Europe/Dublin"

test("planning distinguishes skipped and repeated household times", () => {
  const instants = (local: string) => householdTimeCandidates(local, zone).map(epoch => new Date(epoch).toISOString())
  expect(instants("2026-03-29T01:30")).toEqual([])
  expect(instants("2026-10-25T01:30")).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"])
  expect(instants("2026-10-25T02:30")).toEqual(["2026-10-25T02:30:00.000Z"])
  expect(instants("2026-02-29T01:30")).toEqual([])
  expect(instants("2026-02-28T24:00")).toEqual([])
  expect(instants("2026-02-28T10:00Z")).toEqual([])
})

test("one planned interval uses elapsed time and excludes the next day's midnight", () => {
  const start = "2026-10-24T22:30:00.000Z"
  const end = "2026-10-24T23:00:00.000Z"
  const interval: [number, number] = [Date.parse(start), Date.parse(end)]
  expect(parseTaskWorkBlock(start, end)).toEqual({ start, end })
  expect(calendarIntervalOverlaps(interval, householdDayRanges("2026-10-24", zone))).toBe(true)
  expect(calendarIntervalOverlaps(interval, householdDayRanges("2026-10-25", zone))).toBe(false)
  expect(parseTaskWorkBlock(start, "2026-10-25T22:30:00.000Z")).toBeTruthy()
  for (const invalid of [null, start, "2026-10-25T22:31:00.000Z", "2026-10-24T22:30:59.999Z", "2026-10-24T23:00"]) {
    expect(parseTaskWorkBlock(start, invalid)).toBeNull()
  }
  expect(parseTaskWorkBlock(end, start)).toBeNull()
})

test("calendar events and inactive tasks do not reserve time", () => {
  expect(isWorkBlockEligible({ status: "pending" })).toBe(true)
  expect(isWorkBlockEligible({ status: "pending", deferred_at: 1 })).toBe(false)
  expect(isWorkBlockEligible({ status: "pending", task_kind: "calendar_event" })).toBe(false)
  for (const status of ["complete", "cancelled", "canceled"]) expect(isWorkBlockEligible({ status })).toBe(false)
})
