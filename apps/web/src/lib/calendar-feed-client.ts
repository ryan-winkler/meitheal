import { calendarEventDay, calendarEventInterval, calendarIntervalOverlaps, compareCalendarStarts, householdDayRanges, shiftCalendarDay } from "./date"
import { currentTaskApiContext, type TaskApiContext } from "./task-api"
import { sameTaskApiContext } from "./task-api-client"

export interface CalendarEventRecord {
  summary: string
  start: string
  entity: string
  end?: string
  description?: string
  uid?: string
}

export function calendarContextCurrent(context: TaskApiContext | null) {
  return !document.body.dataset.workPaused && !document.documentElement.dataset.ingressDenied &&
    sameTaskApiContext(context, currentTaskApiContext())
}

export async function loadCalendarDay(day: string, timezone: string, limit: number, signal: AbortSignal) {
  const sources = () => fetchCalendarEntities(signal, currentTaskApiContext())
  return loadCalendarRange(day, shiftCalendarDay(day, 1), timezone, limit, sources, signal, householdDayRanges(day, timezone))
}

export async function fetchCalendarEntities(signal: AbortSignal, context: TaskApiContext | null): Promise<string[]> {
  if (!calendarContextCurrent(context)) throw new Error("Calendar context changed")
  const response = await fetch("/api/ha/calendars?configured=1", { signal })
  if (!response.ok) throw new Error("Calendar source configuration unavailable")
  const { entities } = await response.json() as { entities?: string[] }
  if (!Array.isArray(entities)) throw new Error("Invalid calendar source configuration")
  return entities
}

export async function loadCalendarRange(
  start: string, end: string, timezone: string, limit: number, readSources: () => Promise<string[]>, signal: AbortSignal,
  dayRanges?: [number, number][],
) {
  const context = currentTaskApiContext()
  const entities = await readSources()
  if (!calendarContextCurrent(context)) throw new Error("Calendar context changed")
  signal.throwIfAborted()
  // Use explicit UTC bounds with room for the Core and household time zones.
  const from = shiftCalendarDay(start, -1) + "T00:00:00Z"
  const through = shiftCalendarDay(end, 1) + "T00:00:00Z"
  const results = await Promise.allSettled(entities.slice(0, limit).map(async entity => {
    if (typeof entity !== "string" || !/^calendar\.[a-z0-9_]+$/.test(entity)) throw new Error("Invalid calendar source")
    // Only the query varies. Keep the path relative for the Home Assistant ingress wrapper.
    const query = new URLSearchParams({ entity_id: entity, start: from, end: through })
    const response = await window.fetch("/api/ha/events?" + query, {
      signal, mode: "same-origin", redirect: "error", cache: "no-store",
    })
    if (!response.ok) throw new Error("Calendar feed unavailable")
    const data = await response.json() as { events?: Array<Omit<CalendarEventRecord, "entity">> }
    if (!Array.isArray(data.events)) throw new Error("Invalid calendar feed")
    return data.events.filter(event => {
      if (!event || typeof event.start !== "string" || typeof event.summary !== "string") return false
      if (dayRanges && typeof event.end === "string") {
        const interval = calendarEventInterval(event.start, event.end, timezone)
        if (interval) return calendarIntervalOverlaps(interval, dayRanges)
      }
      const firstDay = calendarEventDay(event.start, timezone)
      if (!firstDay || firstDay >= end) return false
      if (firstDay >= start) return true
      const lastDay = typeof event.end === "string" ? calendarEventDay(event.end, timezone, "exclusive-end") : null
      return lastDay !== null && lastDay >= start
    }).map(event => ({ ...event, entity }))
  }))
  // A slow source must not hide events already returned by other calendars.
  if (signal.reason?.name !== "TimeoutError") signal.throwIfAborted()
  if (!calendarContextCurrent(context)) throw new Error("Calendar context changed")
  const events = results.flatMap(result => result.status === "fulfilled" ? result.value : [])
  events.sort((a, b) => compareCalendarStarts(a.start, b.start, timezone))
  return {
    events,
    partial: results.some(result => result.status === "rejected"),
    available: results.length === 0 || results.some(result => result.status === "fulfilled"),
  }
}
