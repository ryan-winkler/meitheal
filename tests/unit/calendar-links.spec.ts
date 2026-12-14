import { expect, test } from "@playwright/test"
import { calendarDocument, compareAppointments, davDestination, linkedRule } from "../../apps/web/src/domains/calendar/linked-event"

const base = { title: "Visit", start: "2027-01-03", end: "2027-01-04" }
const link = { reference: "a".repeat(32), base }

test("time moves are atomic and independent title edits can be combined", () => {
  const local = { ...base, title: "Clinic" }
  const remote = { ...base, start: "2027-01-04", end: "2027-01-05" }
  expect(compareAppointments(base, local, remote)).toMatchObject({ conflicts: [], merged: { ...remote, title: "Clinic" } })
  expect(compareAppointments(base, { ...local, end: "2027-01-06" }, remote).conflicts).toEqual(["time"])
})

test("calendar writes require permission and a matching version of the same simple appointment", async () => {
  const original = globalThis.fetch
  const config = { url: "https://calendar.example/", username: "test", password: "fixture" }
  const calendar = { href: "/family/", displayName: "Family" }
  expect(davDestination(config, calendar, async () => true).create).toBeNull()
  const provider = davDestination(config, { ...calendar, privileges: ["write"] }, async () => true)
  let etag = '"first"'
  const document = calendarDocument(link, base)
  let text = document
  const calls: [string, string | null][] = []
  globalThis.fetch = (async (_url, init) => {
    const headers = new Headers(init?.headers)
    const method = init!.method!
    calls.push([method, headers.get("if-match") ?? headers.get("if-none-match")])
    if (method === "GET") return new Response(text, { headers: { etag } })
    return new Response(null, { status: headers.has("if-match") ? 412 : 201 })
  }) as typeof fetch
  try {
    await provider.create!(link)
    const read = () => provider.read(link, base)
    const event = await read()
    await expect(event!.update!({ ...base, title: "New" })).rejects.toThrow()
    await expect(event!.remove!()).rejects.toThrow()
    expect(calls).toEqual([["PUT", "*"], ["GET", null], ["PUT", etag], ["DELETE", etag]])
    etag = '""'
    expect((await read())?.update).toBeTruthy()
    const blocked = davDestination(config, { ...calendar, privileges: ["write"] }, async () => false)
    await expect(blocked.create!(link)).rejects.toThrow("Calendar permission changed")
    text = calendarDocument(link, { ...base, title: "Meet END:VEVENT later" })
    expect((await read())?.value.title).toBe("Meet END:VEVENT later")
    text = document
    etag = 'W/"weak"'
    expect(await read()).toMatchObject({ update: null, remove: null })
    for (const extra of ["ORGA\r\n NIZER:mailto:test@example.org", "ATTEN\r\n DEE:mailto:t@example.org",
      "ME\r\n THOD:REQUEST", "RRULE:FREQ=DAILY", "EXDA\r\n TE;VALUE=DATE:20270103"]) {
      text = document.replace("END:VEVENT", extra + "\r\nEND:VEVENT")
      await expect(read()).rejects.toThrow()
    }
    for (const invalid of [document.replace("UID:", "UID:other\r\nUID:"),
      document.replace("END:VCALENDAR", "BEGIN:VTODO\r\nSUMMARY:Other\r\nEND:VTODO\r\nEND:VCALENDAR")]) {
      text = invalid
      await expect(read()).rejects.toThrow()
    }
    text = document.replace(link.reference, "b".repeat(32))
    await expect(read()).rejects.toThrow()
    expect(calls.slice(4).every(([method]) => method === "GET")).toBe(true)
  } finally { globalThis.fetch = original }
})

test("editing a title keeps nested alarms and the provider's date representation", () => {
  const original = calendarDocument(link, base).replace("END:VEVENT",
    "BEGIN:VALARM\r\nSUMMARY:Call ahead\r\nEND:VALARM\r\nX-LOCAL:keep\r\nEND:VEVENT")
  const result = calendarDocument(link, { ...base, title: "New, title" }, original)
  expect(result).toContain("SUMMARY:New\\, title")
  expect(result).toContain("SUMMARY:Call ahead")
  expect(result).toContain("X-LOCAL:keep")
  expect(result.match(/DTSTART;VALUE=DATE:20270103/g)).toHaveLength(1)
})

test("calendar writes reject lossy recurrence conversions", () => {
  expect(linkedRule("FREQ=WEEKLY;COUNT=4")).toBe("FREQ=WEEKLY;COUNT=4")
  for (const part of ["COUNT=0", "COUNT=2;COUNT=3", "BYDAY=MO,XX", "INTERVAL=x", "UNTIL=20270230"]) {
    expect(linkedRule("FREQ=WEEKLY;" + part)).toBeUndefined()
  }
})

test("CalDAV dates use whole seconds", () => {
  expect(() => calendarDocument(link, { ...base, start: "2027-01-03T08:30:00.123Z" })).toThrow("whole seconds")
})
