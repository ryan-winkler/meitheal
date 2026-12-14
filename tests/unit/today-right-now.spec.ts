import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, test } from "@playwright/test"

import { visiblePresence } from "../../apps/web/src/domains/ha/today-presence"
import { ensureSchema, resetPersistenceForTests } from "../helpers/persistence-fixture"
import { projectRightNow } from "../../apps/web/src/lib/today-right-now"

const id = "ha_" + "a".repeat(32)
const people = [{ id, name: "Dara" }, { id: "local", name: "Nessa" }]
const now = Date.parse("2027-07-01T10:00:00Z")
const timezone = "Europe/Dublin"
const event = (title: string, start: number, end: number) => ({
  event: true, people: [id], title, timed: true, startMs: now + start * 60_000, endMs: now + end * 60_000,
})

test("Right now includes overlapping and tied bookings, respects exclusive ends and the household clock", () => {
  const events = [
    event("Finished", -60, 0), event("Present", -5, 5), event("Just starting", 0, 30),
    event("Much later", 90, 100), event("Soon", 30, 45), event("Also soon", 30, 60),
    { ...event("All day", -660, 780), timed: false, people: ["local", id] },
    { ...event("Just a deadline", 5, 10), event: false },
    { ...event("Not visible", 5, 10), people: ["missing"] },
  ]
  const { rows, truncated } = projectRightNow(people, events, now, timezone, true, new Map([[id, "Home"]]))
  expect(truncated).toBe(false)
  expect(rows[0]?.presence).toBe("Home")
  expect(rows[0]?.current).toEqual([
    { title: "Present", time: "10:55 – 11:05" }, { title: "Just starting", time: "11:00 – 11:30" },
    { title: "All day", time: "All day" },
  ])
  expect(rows[0]?.next.map(item => item.title)).toEqual(["Soon", "Also soon"])
  expect(rows[1]?.presence).toBeUndefined()
  expect(rows[1]?.current).toEqual([{ title: "All day", time: "All day" }])
})

test("discreet mode discards source metadata, names, locations, presence and titles before serialization", () => {
  const entry = { ...event("Secret", 1, 15), location: "Clinic", entity: "private" }
  const discreet = projectRightNow(people, [entry], now, timezone, false, new Map([[id, "Away"]]))
  expect(discreet.rows[0]).toEqual({ name: "Person 1", current: [], next: [{ time: "11:01 – 11:15", title: "Busy" }] })
  expect(JSON.stringify(discreet)).not.toMatch(/Secret|Clinic|private|ha_|Dara|Nessa|Away/)
  expect(projectRightNow([], [], now, timezone).rows).toEqual([])
  const busy = projectRightNow(people, Array(5).fill(entry), now, timezone, true, new Map())
  expect(busy.truncated).toBe(true)
  expect(busy.rows[0]?.next).toHaveLength(3)
  expect(busy.rows[0]?.presence).toBe("Unknown")
})

test("presence sends only eligible IDs to Core and rejects unknown, ambiguous or unavailable replies", async () => {
  const previous = { SUPERVISOR_TOKEN: process.env.SUPERVISOR_TOKEN, HA_TOKEN: process.env.HA_TOKEN,
    HA_BASE_URL: process.env.HA_BASE_URL, MEITHEAL_DB_URL: process.env.MEITHEAL_DB_URL }
  const work = await mkdtemp(join(tmpdir(), "meitheal-presence-"))
  const requests: string[] = []
  const user = id.slice(3)
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    requests.push(body)
    if (req.url !== "/api/template" || req.method !== "POST" || requests.length >= 4) {
      res.writeHead(503).end()
      return
    }
    const rows = requests.length === 1 ? [[user, "Home"], ["b".repeat(32), "Away"]]
      : requests.length === 2 ? [[user, "Away"], [user, "Home"]] : [[user, "Private zone"]]
    res.writeHead(200).end(JSON.stringify(rows))
  })
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing test listener")
    delete process.env.SUPERVISOR_TOKEN
    process.env.HA_BASE_URL = "http://127.0.0.1:" + address.port
    process.env.HA_TOKEN = "test-person-state"
    process.env.MEITHEAL_DB_URL = "file:" + join(work, "test.db")
    resetPersistenceForTests()
    await ensureSchema()
    const signal = AbortSignal.timeout(8000)
    expect(await visiblePresence([{ id: "local" }], signal)).toEqual(new Map())
    expect(requests).toHaveLength(0)
    expect(await visiblePresence(people, signal)).toEqual(new Map([[id, "Home"]]))
    const input = JSON.parse(requests[0]!)
    expect(input.variables.users).toEqual([user])
    expect(input.template).not.toContain(user)
    expect(input.template).not.toContain("Dara")
    expect(await visiblePresence(people, signal)).toEqual(new Map([[id, "Unknown"]]))
    expect(await visiblePresence(people, signal)).toEqual(new Map([[id, "Unknown"]]))
    expect(await visiblePresence(people, signal)).toEqual(new Map())
  } finally {
    server.close()
    resetPersistenceForTests()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(work, { recursive: true, force: true })
  }
})
