import { createHash } from "node:crypto"

import { openCalDAVBusyReader } from "@domains/calendar"
import { listCalendarEvents, type CalendarEvent } from "@domains/ha"
import {
  boardAdministratorExpiry, getPersistenceClient, readCalDAVApproval, workBlockDays,
  TaskRepository, type BoardScope, type TaskWorkBlock, type WorkBinding,
} from "@domains/tasks"
import { parseCalendarDay } from "./calendar-day"
import { currentSettingsAccess } from "./current-settings-access"
import { calendarIntervalOverlaps, householdTimeCandidates } from "./date"
import { calendarReadGuard, readableCalendarBindings } from "./calendar-read-access"
import { visibleIntegrationBindings } from "./integration-binding-access"
import { readStoredHouseholdTimezone } from "./task-queries"

const maxCalendarSources = 5
const dayMs = 86_400_000
const providerTime = /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i

interface WorkBlockOverlap extends TaskWorkBlock {
  kind: "task" | "calendar"
}

function byInterval(left: TaskWorkBlock, right: TaskWorkBlock): number {
  return left.start.localeCompare(right.start) || left.end.localeCompare(right.end)
}

function timedBound(raw: string, timezone: string): number {
  const match = raw.match(providerTime)
  if (!match || !parseCalendarDay(raw.slice(0, 10))) return NaN
  if (match[1]) return Date.parse(raw.replace(" ", "T"))
  const candidates = householdTimeCandidates(raw, timezone)
  return candidates.length === 1 ? candidates[0]! : NaN
}

/** Stop awaiting a read when its HTTP request ends or its budget expires. */
async function readBeforeDeadline<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
  })
  try {
    return await Promise.race([read(), cancelled])
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

function calendarMatches(events: Pick<CalendarEvent, "start" | "end">[], interval: [number, number], days: string[], timezone: string) {
  const overlaps: WorkBlockOverlap[] = []
  const allDay: WorkBlockOverlap[] = []
  let verified = true
  for (const event of events) {
    const start = event.start.trim()
    const end = event.end.trim()
    if (parseCalendarDay(start) && parseCalendarDay(end) && start < end) {
      if (days.some(day => day >= start && day < end)) allDay.push({ kind: "calendar", start, end })
      continue
    }
    const first = timedBound(start, timezone)
    const last = timedBound(end, timezone)
    if (!Number.isFinite(first) || !Number.isFinite(last) || first >= last) {
      verified = false
      continue
    }
    if (calendarIntervalOverlaps([first, last], [interval])) {
      overlaps.push({ kind: "calendar", start: new Date(first).toISOString(), end: new Date(last).toISOString() })
    }
  }
  return { overlaps, allDay, verified }
}

interface PlanCalendar {
  binding: WorkBinding
  collection?: string
  ambiguous?: boolean
}

/** Plan time reports only busy intervals to an administrator with full Board visibility. */
async function calendarSources(scope: BoardScope, request: Request, locals: App.Locals) {
  if (await currentSettingsAccess(request, locals, true) instanceof Response) return null
  const ha = await readableCalendarBindings(scope)
  if (!ha) return null
  const collections = new Map<string, PlanCalendar>()
  for (const binding of await visibleIntegrationBindings(scope, ["caldav"])) {
    if (binding.sourceId !== "configured-caldav" || binding.purpose !== "calendar.sync") continue
    const approval = await readCalDAVApproval(getPersistenceClient(), binding)
    for (const collection of approval?.collections ?? []) {
      const existing = collections.get(collection)
      if (existing) existing.ambiguous = true
      else collections.set(collection, { binding, collection })
    }
  }
  const sources: PlanCalendar[] = [...ha.map(binding => ({ binding })), ...collections.values()]
  return sources.sort((a, b) => a.binding.id.localeCompare(b.binding.id) || (a.collection ?? "").localeCompare(b.collection ?? ""))
}

export async function workBlockContext(scope: BoardScope, request: Request, locals: App.Locals, id: string, block: TaskWorkBlock) {
  const repo = new TaskRepository(getPersistenceClient(), scope)
  const [timezone, sources, local] = await Promise.all([
    readStoredHouseholdTimezone(), calendarSources(scope, request, locals).catch(() => null),
    repo.workBlockOverlaps(id, [Date.parse(block.start), Date.parse(block.end)]),
  ])
  const context = createHash("sha256").update(JSON.stringify([
    scope.boardId, id, block, timezone, local, sources?.map(({ binding, collection, ambiguous }) => [binding.id, binding.generation, collection, ambiguous]),
  ])).digest("hex")
  return { timezone, sources, local, context }
}

async function readHASource(scope: BoardScope, binding: WorkBinding, start: Date, end: Date, signal: AbortSignal) {
  const operationAllowed = await calendarReadGuard(scope, binding.sourceId, signal, binding)
  if (!await operationAllowed()) throw new Error("Calendar access changed")
  const events = await listCalendarEvents(binding.sourceId, start.toISOString(), end.toISOString(), { operationAllowed })
  if (!await operationAllowed()) throw new Error("Calendar access changed")
  return { events, verified: true }
}

// A calendar may appear both through Home Assistant and as a direct CalDAV collection.
function uniqueIntervals(values: WorkBlockOverlap[]) {
  return [...new Map(values.map(value => [value.start + "/" + value.end, value])).values()]
}

export async function workBlockReport(scope: BoardScope, block: TaskWorkBlock,
  snapshot: Awaited<ReturnType<typeof workBlockContext>>, signal: AbortSignal) {
  const interval: [number, number] = [Date.parse(block.start), Date.parse(block.end)]
  const { timezone, sources, local, context } = snapshot
  const days = workBlockDays(interval, timezone)
  // Browser authority lasts five seconds. Leave time to recheck the role, Board and local schedule.
  const remaining = (boardAdministratorExpiry(scope) ?? 0) - Date.now() - 1_000
  const deadline = remaining > 0
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(3_000, remaining))])
    : AbortSignal.abort()
  // Include all-day events when the provider and household use different timezones.
  const start = new Date(interval[0] - dayMs)
  const end = new Date(interval[1] + dayMs)
  const readers = new Map<string, ReturnType<typeof openCalDAVBusyReader>>()
  const results = await Promise.allSettled((sources ?? []).slice(0, maxCalendarSources).map(({ binding, collection, ambiguous }) =>
    readBeforeDeadline(deadline, async () => {
      if (ambiguous) throw new Error("Calendar approval is ambiguous")
      let feed
      if (collection) {
        const reader = readers.get(binding.id) ?? openCalDAVBusyReader(scope, binding, deadline)
        readers.set(binding.id, reader)
        feed = await (await reader)(collection, start, end)
      } else {
        feed = await readHASource(scope, binding, start, end, deadline)
      }
      const matches = calendarMatches(feed.events, interval, days, timezone)
      return { ...matches, verified: matches.verified && feed.verified }
    })))
  const feeds = results.flatMap(result => result.status === "fulfilled" ? [result.value] : [])
  const checked = feeds.filter(feed => feed.verified).length
  const configured = sources?.length ?? null
  const overlaps = [...local, ...uniqueIntervals(feeds.flatMap(feed => feed.overlaps))].sort(byInterval)
  const allDay = uniqueIntervals(feeds.flatMap(feed => feed.allDay)).sort(byInterval)
  return {
    timezone, overlaps: overlaps.slice(0, 25), allDay: allDay.slice(0, 25),
    context: createHash("sha256").update(JSON.stringify([
      context, overlaps, allDay, results.map(result => result.status === "fulfilled" ? result.value.verified : null),
    ])).digest("hex"),
    coverage: {
      complete: configured === checked && overlaps.length <= 25 && allDay.length <= 25,
      localChecked: true, configured, checked, failed: results.length - checked, skipped: (configured ?? 0) - results.length,
    },
  }
}

/** Recheck access after provider reads. Never wait for a calendar inside a task writer. */
export async function checkWorkBlock(scope: BoardScope, request: Request, locals: App.Locals, id: string, block: TaskWorkBlock) {
  const snapshot = await workBlockContext(scope, request, locals, id, block)
  const report = await workBlockReport(scope, block, snapshot, request.signal)
  const latest = snapshot.sources?.length ? await workBlockContext(scope, request, locals, id, block) : snapshot
  return { report: latest.context === snapshot.context ? report : null, timezone: latest.timezone, local: latest.local }
}
