import { expect, test } from "@playwright/test"
import { expandCalDAVEventsInWindow, parseVEvents } from "../../apps/web/src/domains/calendar/caldav-client"

const event = (...properties: string[]) => [
  "BEGIN:VEVENT", "UID:jazz", "SUMMARY:Jazz", ...properties, "END:VEVENT",
].join("\r\n")
const parse = (...blocks: string[]) => parseVEvents(blocks.join("\r\n"), "/family/jazz.ics")
const first = new Date("2026-01-01T00:00:00Z")
const last = new Date("2026-12-31T23:59:59Z")

test("extra dates supplement a counted rule and exclusions remove both sources", () => {
  const events = parse(event(
    "DTSTART;VALUE=DATE:20260131",
    "DURATION:P2D",
    "RRULE:FREQ=MONTHLY;COUNT=3",
    "RDATE;VALUE=DATE:20260228,20260331,",
    " 20260630",
    "RDATE;VALUE=DATE:20260228,20260731",
    "EXDATE;VALUE=DATE:20260131,20260331,20260630",
  ))
  const expanded = expandCalDAVEventsInWindow(events, first, last)
  expect(expanded.map(e => [e.dtstart, e.dtend, e.inclusiveEndDate])).toEqual([
    ["2026-02-28", "2026-03-02", "2026-03-01"],
    ["2026-05-31", "2026-06-02", "2026-06-01"],
    ["2026-07-31", "2026-08-02", "2026-08-01"],
  ])
  expect(expandCalDAVEventsInWindow(events, new Date("2026-03-02"), new Date("2026-03-29"))).toEqual([])
})

test("explicit dates without a rule support moved and cancelled occurrences", () => {
  const events = parse(
    event("RDATE:20260329T120000,20260330T120000,20260331T120000", "DTSTART;TZID=Europe/Dublin:20260328T120000", "DURATION:P1D"),
    event("RECURRENCE-ID;TZID=Europe/Dublin:20260329T120000", "DTSTART:20260329T190000Z"),
    event("RECURRENCE-ID:20260330T110000Z", "STATUS:CANCELLED"),
  )
  const expanded = expandCalDAVEventsInWindow(events, first, last)
  expect(expanded.map(e => e.dtstart)).toEqual([
    "2026-03-28T12:00:00Z", "2026-03-29T19:00:00Z", "2026-03-31T11:00:00Z",
  ])
  expect(expanded[0]?.dtend).toBe("2026-03-29T11:00:00Z")
  expect(expanded[1]?.recurrenceId).toBe("2026-03-29T11:00:00Z")
  expect(expanded[2]?.dtend).toBe("2026-04-01T11:00:00Z")
})

test("a range moves extra dates back across the window boundary and can cancel the remainder", () => {
  const events = parse(
    event("DTSTART:20261101T090000Z", "RDATE:20261108T090000Z,20261201T090000Z,20261203T090000Z,20261205T090000Z"),
    event("RECURRENCE-ID;RANGE=THISANDFUTURE:20261108T090000Z", "DTSTART:20261107T090000Z"),
    event("RECURRENCE-ID;RANGE=THISANDFUTURE:20261203T090000Z", "STATUS:CANCELLED"),
  )
  const instances = expandCalDAVEventsInWindow(events, new Date("2026-11-30"), new Date("2026-11-30T23:59Z"))
  expect(instances.map(e => e.dtstart)).toEqual(["2026-11-30T09:00:00Z"])
  expect(instances[0]?.recurrenceId).toBe("2026-12-01T09:00:00Z")
  expect(expandCalDAVEventsInWindow(events, new Date("2026-12-01"), last)).toEqual([])
})

test("periods replace duplicate start times and set their own ends before window filtering", () => {
  const events = parse(event(
    "DTSTART:20260901T233000Z", "DURATION:PT10M", "RRULE:FREQ=DAILY;UNTIL=20260902T233000Z",
    "RDATE;VALUE=PERIOD:20260902T233000Z/PT2H,20260903T233000Z/20260904T004500Z",
    "RDATE:20260902T233000Z",
  ))
  const expanded = expandCalDAVEventsInWindow(events, new Date("2026-09-03"), last)
  expect(expanded.map(e => [e.dtstart, e.dtend])).toEqual([
    ["2026-09-02T23:30:00Z", "2026-09-03T01:30:00Z"],
    ["2026-09-03T23:30:00Z", "2026-09-04T00:45:00Z"],
  ])
})

test("floating times stay local and a one-off retains its own UID on a matching date", () => {
  const events = parse(
    event("DTSTART:20260202T233000", "DTEND:20260203T003000", "RDATE:20260204T233000"),
    event("DTSTART:20260204T233000").replace("UID:jazz", "UID:other"),
  )
  expect(expandCalDAVEventsInWindow(events, first, last).map(e => [e.uid, e.dtstart, e.dtend])).toEqual([
    ["jazz", "2026-02-02T23:30:00", "2026-02-03T00:30:00"],
    ["jazz", "2026-02-04T23:30:00", "2026-02-05T00:30:00"],
    ["other", "2026-02-04T23:30:00", undefined],
  ])
})

test("leap day and half-hour offsets preserve the extra date without extending COUNT", () => {
  const events = parse(event(
    "DTSTART;TZID=Asia/Kolkata:20240229T003000", "RRULE:FREQ=YEARLY;COUNT=2",
    "RDATE;TZID=Asia/Kolkata:20260228T003000", "RDATE:20260227T190000Z",
  ))
  expect(expandCalDAVEventsInWindow(events, first, new Date("2033-01-01")).map(e => e.dtstart)).toEqual([
    "2026-02-27T19:00:00Z", "2028-02-28T19:00:00Z",
  ])
})

test("invalid or excessive recurrence data skips that series and retains unrelated events", () => {
  for (const invalid of [
    "RDATE;VALUE=PERIOD:20260405T120000Z/PT0S",
    "RDATE:20260229T090000Z",
    "RECURRENCE-ID:invalid",
    "RDATE;TZID=Unknown/City:20260601T090000",
    "DTSTART;TZID=Unknown/City:20260401T120000",
    "RDATE;VALUE=DATE:20260803",
    "RDATE:" + Array(501).fill("20260405T120000Z").join(","),
  ]) {
    const events = parse(
      event("DTSTART:20260401T120000Z", invalid),
      event("DTSTART:20260401T120000Z").replace("UID:jazz", "UID:other"),
    )
    let skipped = 0
    const visible = expandCalDAVEventsInWindow(events, first, last, () => { skipped++ })
    expect(visible.map(e => e.uid)).toEqual(["other"])
    expect(skipped).toBe(1)
  }
})

test("an unsupported rule retains only explicit dates and does not invent a daily pattern", () => {
  for (const rule of ["FREQ=HOURLY", "FREQ=DAILY;BYHOUR=10,12"]) {
    const events = parse(event("DTSTART:20260601T100000Z", "RRULE:" + rule, "RDATE:20260604T100000Z"))
    expect(events[0]?.unsupportedRule).toBe(true)
    expect(expandCalDAVEventsInWindow(events, first, last).map(e => e.dtstart)).toEqual([
      "2026-06-01T10:00:00Z", "2026-06-04T10:00:00Z",
    ])
  }
})

test("an oversized generated series reports incomplete instead of returning a truncated window", () => {
  const events = parse(event("DTSTART;VALUE=DATE:20260101", "RRULE:FREQ=DAILY"))
  let skipped = 0
  expect(expandCalDAVEventsInWindow(events, first, new Date("2028-01-01"), () => { skipped++ })).toEqual([])
  expect(skipped).toBe(1)
})

test("an explicit date cannot resurrect an excluded UTC or local occurrence", () => {
  const events = parse(
    event("DTSTART:20260601T100000Z", "RDATE:20260602T100000Z", "EXDATE:20260602T100000"),
    event("DTSTART;TZID=Europe/Dublin:20260603T100000", "RDATE:20260604T090000Z", "EXDATE:20260604T100000")
      .replace("UID:jazz", "UID:jazz-local"),
  )
  expect(expandCalDAVEventsInWindow(events, first, last).map(e => e.dtstart)).toEqual([
    "2026-06-01T10:00:00Z", "2026-06-03T09:00:00Z",
  ])
})

test("a later range and a detached move can coincide without losing their original slots", () => {
  const events = parse(
    event("DTSTART:20260901T090000Z", "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=4"),
    event("RECURRENCE-ID;RANGE=THISANDFUTURE:20260902T090000Z", "DTSTART:20260901T090000Z", "DURATION:PT1H"),
    event("RECURRENCE-ID:20260904T090000Z", "DTSTART:20260902T090000Z", "DURATION:PT30M"),
  )
  const slots = expandCalDAVEventsInWindow(events, first, last)
  expect(slots.map(item => [item.recurrenceId, item.dtstart, item.dtend])).toEqual([
    ["2026-09-01T09:00:00Z", "2026-09-01T09:00:00Z", "2026-09-01T10:00:00Z"],
    ["2026-09-02T09:00:00Z", "2026-09-01T09:00:00Z", "2026-09-01T10:00:00Z"],
    ["2026-09-03T09:00:00Z", "2026-09-02T09:00:00Z", "2026-09-02T10:00:00Z"],
    ["2026-09-04T09:00:00Z", "2026-09-02T09:00:00Z", "2026-09-02T09:30:00Z"],
  ])
})

test("a range move keeps each explicit period unless the override sets its own length", () => {
  const master = event(
    "DTSTART:20260901T090000Z", "DURATION:PT10M", "RRULE:FREQ=DAILY;COUNT=4",
    "RDATE;VALUE=PERIOD:20260902T090000Z/PT2H,20260903T090000Z/20260903T101500Z",
  )
  const moved = (...length: string[]) => expandCalDAVEventsInWindow(parse(master, event(
    "RECURRENCE-ID;RANGE=THISANDFUTURE:20260902T090000Z", "DTSTART:20260902T100000Z", ...length,
  )), first, last).map(instance => instance.dtend)
  expect(moved()).toEqual(["2026-09-01T09:10:00Z", "2026-09-02T12:00:00Z", "2026-09-03T11:15:00Z", "2026-09-04T10:10:00Z"])
  for (const length of ["DURATION:PT30M", "DTEND:20260902T103000Z"]) {
    expect(moved(length)).toEqual(["2026-09-01T09:10:00Z", "2026-09-02T10:30:00Z", "2026-09-03T10:30:00Z", "2026-09-04T10:30:00Z"])
  }
})
