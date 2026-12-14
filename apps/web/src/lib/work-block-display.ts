import type { TaskWorkBlock } from "@domains/tasks/task-work-block"
import { calendarDayFromInput, formatTimeInZone, resolveTimezone, timezoneOffsetAt } from "./date"

/** Display the interval in household time, with dates when it spans two days. */
export function formatTaskWorkBlock(block: TaskWorkBlock, timezone: string, locale = "en-IE", includeDay = false): string {
  const timeZone = resolveTimezone(timezone)
  const startDay = calendarDayFromInput(block.start, timeZone)
  const endDay = calendarDayFromInput(block.end, timeZone)
  const crossesDay = startDay !== endDay
  const dates = includeDay || crossesDay ? new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short" }) : null
  const start = Date.parse(block.start)
  const end = Date.parse(block.end)
  const from = `${dates ? `${dates.format(start)} ` : ""}${formatTimeInZone(start, timeZone)}`
  const through = `${dates && crossesDay ? `${dates.format(end)} ` : ""}${formatTimeInZone(end, timeZone)}`
  const elapsed = timezoneOffsetAt(start, timeZone) !== timezoneOffsetAt(end, timeZone)
    ? ` (${Math.round((end - start) / 600) / 100} min)` : ""
  return `${from}–${through}${elapsed}`
}
