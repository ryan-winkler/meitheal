import { createHash } from "node:crypto"
import { calendarFeatures, calendarSnapshot, writeCalendarEvent, CalendarFeature, type CalendarEvent } from "@domains/ha"
import { calendarResource, parseVEvents, strongCalendarTag, type CalDAVCalendar, type CalDAVConfig } from "./caldav-client"
import { normalizeRRule, parseRRule } from "./recurrence"

export type Appointment = { title: string, start: string, end: string }
export type Link = {
  reference: string
  base: Appointment
  uid?: string
  providerVersion?: string
  rule?: string
  pending?: "create" | "update" | "delete"
  proposed?: Appointment
  closed?: "removed" | "detached"
}
export type Remote = {
  value: Appointment
  uid: string
  version: string
  update: ((value: Appointment) => Promise<void>) | null
  remove: (() => Promise<void>) | null
}
export type Destination = {
  create: ((link: Link) => Promise<void>) | null
  read: (link: Link, current: Appointment) => Promise<Remote | null>
}
export const fingerprint = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex")
export const bound = (date: string) => date.length === 10 ? date : new Date(date).toISOString().replace(/\.000Z$/, "Z")
const normalize = (item: Appointment): Appointment => ({ title: item.title, start: bound(item.start), end: bound(item.end) })

/** A start and end are one edit. Combining independently edited boundaries
 * can invert the interval or change an all-day event into a timed one. */
export function compareAppointments(original: Appointment, saved: Appointment, provider: Appointment) {
  const base = normalize(original), local = normalize(saved), remote = normalize(provider)
  const conflicts: string[] = []
  const merged = { ...local }
  for (const fields of [["title"], ["start", "end"]] as const) {
    if (fields.every(key => local[key] === remote[key])) continue
    if (fields.every(key => local[key] === base[key])) {
      for (const key of fields) merged[key] = remote[key]
    } else if (fields.some(key => remote[key] !== base[key])) conflicts.push(fields[0] === "title" ? "title" : "time")
  }
  return { base, local, remote, conflicts, merged }
}

const note = (link: Link) => "Added from Meitheal\nCalendar reference " + link.reference
const utc = (value: string) => {
  const date = bound(value)
  if (date.includes(".")) throw new Error("Calendar dates require whole seconds")
  return date.replace(/[-:]/g, "")
}
const icalDate = (key: string, value: string) => key + (value.length === 10 ? ";VALUE=DATE:" : ":") + utc(value)
const escapeText = (value: string) => value.replace(/([\\;,])/g, "\\$1").replace(/\r\n|\r|\n/g, "\\n")

function fold(line: string) {
  let size = 0, text = ""
  for (const char of line) {
    const bytes = Buffer.byteLength(char)
    if (size + bytes > 75) { text += "\r\n "; size = 1 }
    size += bytes
    text += char
  }
  return text
}

export function linkedRule(rule: string | null | undefined) {
  if (!rule || rule.length > 512 || !/^[a-z0-9=;,+:-]+$/i.test(rule)) return
  const parsed = parseRRule(rule)
  if (!parsed || parsed.unsupportedParts?.length || (parsed.count && parsed.until)) return
  const parts = rule.toUpperCase().replace(/^RRULE:/, "").split(";")
  if (new Set(parts.map(part => part.split("=")[0])).size !== parts.length) return
  if (parsed.until) {
    const time = Date.parse(parsed.until)
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== parsed.until.slice(0, 10)) return
  }
  // The display parser tolerates unknown values. Never widen a rule on write.
  const normalized = normalizeRRule(rule)
  if (normalized && normalized.split(";").sort().join(";") ===
    parts.filter(p => p !== "INTERVAL=1" && p !== "WKST=MO").sort().join(";")) return normalized
}

export function calendarDocument(link: Link, value: Appointment, original?: string) {
  const stamp = "DTSTAMP:" + utc(new Date().toISOString().slice(0, 19) + "Z")
  const fields = ["SUMMARY:" + escapeText(value.title), icalDate("DTSTART", value.start), icalDate("DTEND", value.end)]
  if (!original) return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Meitheal//Calendar//EN", "BEGIN:VEVENT",
    "UID:meitheal-" + link.reference, stamp, ...fields, "DESCRIPTION:" + escapeText(note(link)),
    ...link.rule ? ["RRULE:" + link.rule] : [], "END:VEVENT", "END:VCALENDAR", ""].map(fold).join("\r\n")

  // Change only owned properties on the master. Preserve overrides, alarms,
  // exclusions, unknown provider properties and the surrounding calendar.
  const lines = original.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)
  const master = parseVEvents(original, "").find(evt => !evt.recurrenceId)
  if (!master?.dtend) throw new Error("Missing calendar fields")
  const retime = bound(master.dtstart) !== bound(value.start) || bound(master.dtend) !== bound(value.end)
  if (retime && (master.exdates?.length || master.rdates?.length || /^(RECURRENCE-ID|EXDATE|RDATE)[:;]/im.test(original)))
    throw new Error("Edit exceptions in the original calendar")
  if (!retime) fields.splice(1)
  let masters = 0
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.toUpperCase() !== "BEGIN:VEVENT") continue
    let j = i + 1
    while (j < lines.length && lines[j]?.toUpperCase() !== "END:VEVENT") j++
    if (j === lines.length) throw new Error("Incomplete event")
    const event = lines.slice(i + 1, j)
    if (event.some(line => /^RECURRENCE-ID[:;]/i.test(line))) { i = j; continue }
    masters++
    let depth = 0
    const keep = event.filter(line => {
      if (/^BEGIN:/i.test(line)) depth++
      if (/^END:/i.test(line)) depth--
      return depth !== 0 || (!/^(?:SUMMARY|DTSTAMP)[:;]/i.test(line) &&
        (!retime || !/^(?:DTSTART|DTEND|DURATION)[:;]/i.test(line)))
    })
    lines.splice(i + 1, event.length, ...keep, stamp, ...fields)
    i += keep.length + fields.length + 1
  }
  if (masters !== 1) throw new Error("Ambiguous event")
  return lines.map(fold).join("\r\n")
}

// A conditional DELETE removes the entire resource. Reject compound
// calendars, duplicate identity fields and incomplete component trees.
function singleAppointment(text: string) {
  const stack: string[] = []
  const fields = new Set<string>()
  let calendars = 0, events = 0
  for (const line of text.toUpperCase().split(/\r?\n/)) {
    if (!line) continue
    const parent = stack.at(-1)
    if (line.startsWith("BEGIN:")) {
      const component = line.slice(6)
      if (!parent && component === "VCALENDAR") calendars++
      else if (parent === "VCALENDAR" && component === "VEVENT") events++
      else if (parent !== "VEVENT" || component !== "VALARM") return false
      stack.push(component)
    } else if (line.startsWith("END:")) {
      if (stack.pop() !== line.slice(4)) return false
    } else {
      if (!parent) return false
      const key = line.split(/[:;]/, 1)[0]!
      if (["UID", "DTSTART", "DTEND", "DURATION", "STATUS", "RRULE"].includes(key)) {
        if (parent !== "VEVENT" || fields.has(key)) return false
        fields.add(key)
      }
    }
  }
  return !stack.length && calendars === 1 && events === 1 && fields.has("UID") &&
    fields.has("DTSTART") && fields.has("DTEND") && !fields.has("DURATION")
}

export function davDestination(config: CalDAVConfig, calendar: CalDAVCalendar, allowed: () => Promise<boolean>): Destination {
  const can = (key: string) => calendar.privileges?.some(p => ["all", "write", key].includes(p))
  return {
    create: can("bind") ? async link => {
      await calendarResource(config, calendar, link.reference, allowed, { content: calendarDocument(link, link.base), etag: null })
    } : null,
    async read(link) {
      const row = await calendarResource(config, calendar, link.reference, allowed)
      if (!row) return null
      const unfolded = row.text.replace(/\r?\n[ \t]/g, "")
      if (!singleAppointment(unfolded)) throw new Error("Ambiguous calendar resource")
      const events = parseVEvents(unfolded, calendar.href)
      const masters = events.filter(e => !e.recurrenceId)
      const event = masters[0]
      if (!event || !event.dtend || event.cancelled || masters.length !== 1 ||
          events.some(item => item.uid !== "meitheal-" + link.reference) ||
          /^(?:ATTENDEE|ORGANIZER|METHOD)[:;]/im.test(unfolded) ||
          (unfolded.match(/^BEGIN:VEVENT\r?$/gim) ?? []).length !== events.length) throw new Error("Calendar identity changed")
      const value = { title: event.summary, start: event.dtstart, end: event.dtend }
      const rules = unfolded.match(/^RRULE[:;].*$/gim) ?? []
      if (rules.length !== Number(Boolean(link.rule)) || (rules.length && linkedRule(rules[0]!.slice(6)) !== link.rule) ||
          event.unsupportedRule || event.recurrenceIssue || linkedRule(event.rrule) !== link.rule ||
          Boolean(event.rrule) !== Boolean(link.rule) || /^(?:RECURRENCE-ID|RDATE|EXRULE|EXDATE)[:;]/im.test(unfolded))
        throw new Error("Review the changed series in its original calendar")
      const editable = strongCalendarTag(row.etag)
      return {
        value, uid: event.uid, version: fingerprint([row.etag, row.text]),
        update: editable && can("write-content") ? async next => {
          await calendarResource(config, calendar, link.reference, allowed, { content: calendarDocument(link, next, row.text), etag: row.etag })
        } : null,
        remove: editable && can("unbind") ? async () => {
          await calendarResource(config, calendar, link.reference, allowed, { etag: row.etag })
        } : null,
      }
    },
  }
}

export async function haDestination(entity: string, allowed: () => Promise<boolean>): Promise<Destination> {
  const features = await calendarFeatures(entity)
  const body = (link: Link, value: Appointment): CalendarEvent => ({
    summary: value.title, start: value.start, end: value.end, description: note(link),
    ...link.rule ? { rrule: link.rule } : {},
  })
  return {
    create: features & CalendarFeature.CREATE_EVENT ? async link =>
      writeCalendarEvent(entity, allowed, { action: "create", event: body(link, link.base) }) : null,
    async read(link, current) {
      // A server-side reference correlates a lost acknowledgement. Once an ID
      // is known, never relink to a replacement event carrying copied text.
      const find = async () => {
        const windows = new Set([link.base.start, current.start, link.proposed?.start].filter(Boolean).map(s => s!.slice(0, 10)))
        const seen = new Map<string, Set<string>>()
        const matches = new Map<string, CalendarEvent>()
        for (const day of windows) {
          const when = Date.parse(day)
          const rows = await calendarSnapshot(entity, new Date(when - 31 * 86400000).toISOString(),
            new Date(when + 32 * 86400000).toISOString(), allowed)
          const ids = new Set<string>()
          for (const row of rows) {
            if (!row.uid) continue
            const versions = seen.get(row.uid) ?? new Set<string>()
            if (ids.has(row.uid)) versions.add("duplicate")
            ids.add(row.uid)
            versions.add(fingerprint(row))
            seen.set(row.uid, versions)
          }
          const frame = rows.filter(row => row.description?.split(/\r?\n/).includes("Calendar reference " + link.reference))
          if (frame.length > 1) return null
          const row = frame[0]
          if (!row) continue
          if (!row.uid?.trim() || (link.uid && row.uid !== link.uid)) return null
          matches.set(fingerprint(row), row)
        }
        const event = [...matches.values()][0]
        if (matches.size !== 1 || !event?.uid || seen.get(event.uid)?.size !== 1 || event.rrule || event.recurrence_id) return null
        if (!link.uid && (bound(event.start) !== bound(link.base.start) || bound(event.end) !== bound(link.base.end) ||
            event.summary !== link.base.title)) return null
        return event
      }
      const event = await find()
      if (!event?.uid) return null
      const uid = event.uid
      const unchanged = async () => {
        const latest = await find()
        return !!latest && fingerprint(latest) === fingerprint(event) && await allowed()
      }
      return {
        uid, value: { title: event.summary, start: event.start, end: event.end }, version: fingerprint(event),
        update: features & CalendarFeature.UPDATE_EVENT ? async next => writeCalendarEvent(entity, unchanged, {
          action: "update", uid, event: { ...body(link, next), description: event.description, location: event.location },
        }) : null,
        remove: features & CalendarFeature.DELETE_EVENT ? async () => writeCalendarEvent(entity, unchanged, { action: "delete", uid }) : null,
      }
    },
  }
}
