import { parseCalendarDay } from "../../lib/calendar-day"
import { getNextOccurrence, type RecurrenceRule } from "./recurrence"

/** Only the next twelve scheduled dates can be skipped. A very old task
 * cannot make a preview walk an unlimited series while holding the writer. */
export function upcomingRepeatDays(rule: RecurrenceRule, base: string, today: string): string[] {
  let cursor = parseCalendarDay(base)
  const minimum = parseCalendarDay(today)
  if (!cursor || !minimum) return []
  let elapsed = 0
  // Jump over past fixed intervals without changing the remaining COUNT.
  const stride = rule.freq === "DAILY" ? rule.interval
    : rule.freq === "WEEKLY" && !rule.byDay?.length ? 7 * rule.interval : 0
  if (stride && cursor < minimum) {
    elapsed = Math.floor((minimum.getTime() - cursor.getTime()) / (stride * 86_400_000))
    cursor.setUTCDate(cursor.getUTCDate() + elapsed * stride)
  }
  const dates: string[] = []
  for (let i = 0; i < 512 && dates.length < 12; i++) {
    const next = getNextOccurrence(rule, cursor, ++elapsed)
    if (!next || !(next > cursor) || next.getUTCFullYear() > 9999) break
    const day = next.toISOString().slice(0, 10)
    if (day > today) dates.push(day)
    cursor = next
  }
  return dates
}
