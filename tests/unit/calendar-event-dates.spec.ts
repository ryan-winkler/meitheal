import { expect, test } from "@playwright/test"
import { calendarExportWindow } from "../../apps/web/src/domains/calendar/calendar-event-dates"
import { selectRepresentativeOccurrence } from "../../apps/web/src/domains/calendar/calendar-bridge"
import { expandCalDAVEventsInWindow, parseVEvents } from "../../apps/web/src/domains/calendar/caldav-client"
import { calendarEventSpanDays, isTaskOverdue } from "../../apps/web/src/lib/date"

const zone = "Europe/Dublin"
const windowFor = (start: string, end?: string) => calendarExportWindow(start, end, zone)

test("one-day and three-day tickets keep their last included day through provider round trips", () => {
  const start = "2026-03-28"
  for (const [through, end] of [[start, "2026-03-29"], ["2026-03-30", "2026-03-31"]] as const) {
    const payload = windowFor(start, through)
    expect(payload).toEqual({ start, end })
    const imported = selectRepresentativeOccurrence([payload!], through, zone)
    expect(imported.effectiveEndDay).toBe(through)
    for (const calendar_sync_state of ["synced", "local"]) {
      const task = { task_kind: "calendar_event", start_date: start, end_date: through, calendar_sync_state }
      expect(calendarEventSpanDays(task, zone)).toEqual({ startDay: start, endDay: through })
      expect(isTaskOverdue(task, false, zone, through)).toBe(false)
      expect(isTaskOverdue(task, false, zone, end)).toBe(true)
    }
  }
  expect(windowFor(start)).toEqual({ start, end: "2026-03-29" })
})

test("overnight times preserve seconds, half-hour offsets and the exact midnight boundary", () => {
  const start = "2026-07-14T23:30:25+05:30"
  const end = "2026-07-15T00:15:25+05:30"
  expect(windowFor(start, end)).toEqual({ start, end })
  expect(windowFor(start)).toEqual({ start, end: "2026-07-14T19:00:25.000Z" })
  const day = (end: string) => selectRepresentativeOccurrence([{ start, end }], "2026-07-14", zone).effectiveEndDay
  expect(day("2026-07-14T23:00:00Z")).toBe("2026-07-14")
  expect(day("2026-07-14T23:00:01Z")).toBe("2026-07-15")
})

test("floating times use the household zone and require one unambiguous instant", () => {
  expect(windowFor("2026-03-29T00:30", "2026-03-29T02:30")).toEqual({
    start: "2026-03-29T00:30:00.000Z", end: "2026-03-29T01:30:00.000Z",
  })
  expect(windowFor("2026-10-25T00:30", "2026-10-25T02:30")).toEqual({
    start: "2026-10-24T23:30:00.000Z", end: "2026-10-25T02:30:00.000Z",
  })
  for (const invalid of ["2026-10-25T01:30", "2026-03-29T01:30", "2026-02-29T12:00Z", "2026-02-28T24:00Z"]) {
    expect(windowFor(invalid)).toBeNull()
  }
  expect(windowFor("2026-10-25T01:30+01:00", "2026-10-25T01:30Z")).toBeTruthy()
  expect(windowFor("2026-03-29", "2026-03-29T09:00")).toBeNull()
  expect(windowFor("2026-03-29T09:00", "2026-03-30")).toBeNull()
  const earliest = selectRepresentativeOccurrence([
    { start: "2026-07-01T10:00:00Z" }, { start: "2026-07-01T10:30:00" },
  ], "2026-07-01", zone)
  expect(earliest.representative.start).toBe("2026-07-01T10:30:00")
})

test("CalDAV retains one-off durations, handles clock transitions and flags malformed dates without losing valid events", () => {
  const event = (id: string, start: string, ...rest: string[]) => [
    "BEGIN:VEVENT", "UID:" + id, "SUMMARY:" + id, "DTSTART" + start, ...rest, "END:VEVENT",
  ].join("\r\n")
  const data = [
    event("trip", ";VALUE=DATE:20260328", "DURATION:P3D"),
    event("open", ":20260328T230000"),
    event("gap", ";TZID=Europe/Dublin:20260329T013000", "DURATION:PT1H"),
    event("fold", ";TZID=Europe/Dublin:20261025T013000", "DURATION:PT1H"),
    event("impossible", ":20260229T120000Z"),
    event("bad", ":20260328T230000", "DURATION:-PT1H"),
    event("mixed", ";VALUE=DATE:20260328", "DTEND:20260329T160000Z"),
    event("two-ends", ":20260328T230000Z", "DTEND:20260329T000000Z", "DURATION:PT1H"),
  ].join("\r\n")
  let skipped = 0
  const expanded = expandCalDAVEventsInWindow(parseVEvents(data, "/calendar/fixture.ics"),
    new Date("2026-01-01"), new Date("2027-01-01"), () => { skipped++ })
  expect(skipped).toBe(4)
  expect(expanded.map(e => [e.uid, e.dtstart, e.dtend])).toEqual([
    ["trip", "2026-03-28", "2026-03-31"],
    ["open", "2026-03-28T23:00:00", undefined],
    ["gap", "2026-03-29T01:30:00Z", "2026-03-29T02:30:00Z"],
    ["fold", "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"],
  ])
})

test("calendar export accepts the same timestamp separators as the task editor", () => {
  for (const suffix of ["", "Z", "+02:00"]) {
    const value = "2032-07-12T09:00:00" + suffix
    const expected = windowFor(value)
    expect(expected).not.toBeNull()
    expect(windowFor(value.replace("T", "t"))).toEqual(expected)
  }
})
