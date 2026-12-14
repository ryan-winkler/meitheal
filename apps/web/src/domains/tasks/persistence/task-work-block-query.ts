import { parseCalendarDay } from "../../../lib/calendar-day"
import { calendarIntervalOverlaps, householdDayRanges } from "../../../lib/date"
import { parseTaskWorkBlock } from "../task-work-block"
import { deferralTerminalStatusesSql } from "./task-deferral-status"

export const eligibleWorkBlockTask = `deferred_at IS NULL
  AND task_kind IS NOT 'calendar_event' AND lower(status) NOT IN ${deferralTerminalStatusesSql}
  AND lower(status) NOT IN ('cancelled', 'canceled')`

export const taskWorkBlockColumns = `time_block_start, time_block_end, (${eligibleWorkBlockTask}) AS work_block_eligible`
const firstSupportedInstant = Date.parse("0000-01-01T00:00:00.000Z")
const lastSupportedInstant = Date.parse("9999-12-31T23:59:59.999Z")

/** Prefilter canonical UTC pairs in SQLite. Validate the pair before projecting stored values. */
export function taskWorkBlockCandidates(ranges: readonly (readonly [number, number])[]): { sql: string; args: string[] } {
  const args = ranges.flatMap(([from, through]) => {
    const start = Math.max(firstSupportedInstant, from)
    const end = Math.min(lastSupportedInstant, through)
    return start < end ? [new Date(end).toISOString(), new Date(start).toISOString()] : []
  })
  const overlaps = Array.from({ length: args.length / 2 }, () => "(time_block_start < ? AND time_block_end > ?)").join(" OR ")
  return {
    sql: overlaps ? `(${eligibleWorkBlockTask} AND (${overlaps}))` : "0",
    args,
  }
}

export function taskWorkBlockInRanges(start: unknown, end: unknown, ranges: [number, number][]) {
  const block = parseTaskWorkBlock(start, end)
  if (block && calendarIntervalOverlaps([Date.parse(block.start), Date.parse(block.end)], ranges)) return block
}

export function workBlockDays(interval: [number, number], timezone: string): string[] {
  const dayMs = 86_400_000
  // At either end, a household date can differ from the UTC date by one day.
  const first = Math.floor(interval[0] / dayMs) * dayMs - dayMs
  const last = Math.floor((interval[1] - 1) / dayMs) * dayMs + dayMs
  const days: string[] = []
  for (let midnight = first; midnight <= last; midnight += dayMs) {
    const day = new Date(midnight).toISOString().slice(0, 10)
    if (parseCalendarDay(day) && calendarIntervalOverlaps(interval, householdDayRanges(day, timezone))) days.push(day)
  }
  return days
}
