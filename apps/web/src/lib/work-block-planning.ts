import { createHash } from "node:crypto"

import { listCalendarEvents, type CalendarEvent } from "@domains/ha"
import {
  canReadBoardAggregate, getPersistenceClient, validateIntegrationScope, workBlockDays,
  TaskRepository, type BoardScope, type TaskWorkBlock, type WorkBinding,
} from "@domains/tasks"
import { parseCalendarDay } from "./calendar-day"
import { currentSettingsAccess } from "./current-settings-access"
import { calendarIntervalOverlaps, householdTimeCandidates } from "./date"
import { requestIntegrationBinding, visibleIntegrationBindings } from "./integration-binding-access"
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

function calendarMatches(events: CalendarEvent[], interval: [number, number], days: string[], timezone: string) {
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

const read = { resource: "task", action: "read" } as const

/** Use the same HA administrator and Board aggregate checks as the Calendar API. */
async function calendarSources(scope: BoardScope, request: Request, locals: App.Locals) {
  if (await currentSettingsAccess(request, locals, true) instanceof Response ||
      !await canReadBoardAggregate(getPersistenceClient(), scope)) return null
  return (await visibleIntegrationBindings(scope, ["calendar"]))
    .filter(binding => binding.purpose === "calendar.sync")
    .sort((a, b) => a.id.localeCompare(b.id))
}

export async function workBlockContext(scope: BoardScope, request: Request, locals: App.Locals, id: string, block: TaskWorkBlock) {
  const repo = new TaskRepository(getPersistenceClient(), scope)
  const [timezone, sources, local] = await Promise.all([
    readStoredHouseholdTimezone(), calendarSources(scope, request, locals).catch(() => null),
    repo.workBlockOverlaps(id, [Date.parse(block.start), Date.parse(block.end)]),
  ])
  const context = createHash("sha256").update(JSON.stringify([
    scope.boardId, id, block, timezone, local, sources?.map(({ id, generation }) => [id, generation]),
  ])).digest("hex")
  return { timezone, sources, local, context }
}

async function readSource(scope: BoardScope, binding: WorkBinding, interval: [number, number], signal: AbortSignal) {
  const db = getPersistenceClient()
  const authority = await requestIntegrationBinding(scope, "calendar", "calendar.sync", {
    binding_id: binding.id, generation: binding.generation, entity_id: binding.sourceId,
  }, read)
  if (!authority?.ok) throw new Error("Calendar access changed")
  const operationAllowed = async () => !signal.aborted &&
    (await validateIntegrationScope(authority.value, db, read)).ok && await canReadBoardAggregate(db, scope)
  // Include all-day events when the provider and household use different timezones.
  const start = new Date(interval[0] - dayMs).toISOString()
  const end = new Date(interval[1] + dayMs).toISOString()
  const events = await listCalendarEvents(binding.sourceId, start, end, { operationAllowed })
  if (!await operationAllowed()) throw new Error("Calendar access changed")
  return events
}

export async function workBlockReport(scope: BoardScope, block: TaskWorkBlock,
  snapshot: Awaited<ReturnType<typeof workBlockContext>>, signal: AbortSignal) {
  const interval: [number, number] = [Date.parse(block.start), Date.parse(block.end)]
  const { timezone, sources, local, context } = snapshot
  const days = workBlockDays(interval, timezone)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)])
  const results = await Promise.allSettled((sources ?? []).slice(0, maxCalendarSources).map(async binding =>
    calendarMatches(await readBeforeDeadline(deadline, () => readSource(scope, binding, interval, deadline)), interval, days, timezone)))
  const feeds = results.flatMap(result => result.status === "fulfilled" ? [result.value] : [])
  const checked = feeds.filter(feed => feed.verified).length
  const configured = sources?.length ?? null
  const overlaps = [...local, ...feeds.flatMap(feed => feed.overlaps)].sort(byInterval)
  const allDay = feeds.flatMap(feed => feed.allDay).sort(byInterval)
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
