import { calendarToday, shiftCalendarDay } from "../../lib/date"
import { cadenceToRRule, getNextOccurrence, parseRRule, type RecurrenceRule } from "./recurrence"

const CODE_BY_UTC_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const

function utcDayOfWeek(isoDay: string): number {
  return new Date(`${isoDay}T00:00:00.000Z`).getUTCDay()
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

/**
 * A multi-period Routine keeps the same check-in until its next active period.
 * Use calendar arithmetic so a daylight-saving change cannot change its phase.
 */
function activePeriodDay(rule: RecurrenceRule, today: string, origin: string): string {
  const start = new Date(origin)
  const current = new Date(today)
  const days = (current.getTime() - start.getTime()) / 86400000
  if (days < 0) return today
  switch (rule.freq) {
    case "DAILY":
      return shiftCalendarDay(today, -(days % rule.interval))
    case "WEEKLY": {
      // The repeat engine orders selected weekdays Sunday to Saturday.
      // Plain weekly check-ins instead run Monday to Sunday.
      const offset = rule.byDay?.length ? 0 : 6
      const startIndex = (start.getUTCDay() + offset) % 7
      const index = (current.getUTCDay() + offset) % 7
      const weeks = (days + startIndex - index) / 7
      const skip = weeks % rule.interval
      if (skip === 0 && !rule.byDay?.length) return today
      // In an active week before the first selected weekday, the last check-in
      // belongs to the previous active week, not an intervening skipped week.
      const hasCheckIn = CODE_BY_UTC_DAY.some((code, day) => day <= index && rule.byDay?.includes(code))
      if (!skip && hasCheckIn) return today
      return shiftCalendarDay(today, 6 - index - 7 * (skip || rule.interval))
    }
    case "MONTHLY": {
      const months = (current.getUTCFullYear() - start.getUTCFullYear()) * 12 +
        current.getUTCMonth() - start.getUTCMonth()
      current.setUTCMonth(current.getUTCMonth() - months % rule.interval, 1)
      break
    }
    case "YEARLY":
      current.setUTCFullYear(current.getUTCFullYear() -
        (current.getUTCFullYear() - start.getUTCFullYear()) % rule.interval, 0, 1)
      break
  }
  return current.toISOString().slice(0, 10)
}

/**
 * Determine the canonical YYYY-MM-DD occurrence period key for a routine cadence or RRULE.
 *
 * - Legacy `"daily"` / `FREQ=DAILY`: today's calendar day (`YYYY-MM-DD`).
 * - Legacy `"weekly"` / plain `FREQ=WEEKLY` (no BYDAY): Monday of the current week.
 * - `FREQ=WEEKLY;BYDAY=...`: today if today's weekday matches BYDAY, else the most recent matching weekday.
 * - `FREQ=MONTHLY`: the configured day-of-month or ordinal weekday in the current month (or 1st of month).
 * - `FREQ=YEARLY`: the configured month/day in the current year (or Jan 1).
 */
export function routinePeriod(
  cadence: string, now: Date | string = new Date(), timezone = "UTC", createdAt?: number,
): string {
  let today = typeof now === "string" ? now : calendarToday(timezone, now)

  const trimmed = cadence.trim()
  if (trimmed === "daily" || trimmed === "FREQ=DAILY") return today
  if (trimmed === "weekly" || trimmed === "FREQ=WEEKLY") {
    const weekday = utcDayOfWeek(today)
    return shiftCalendarDay(today, -((weekday + 6) % 7))
  }

  const rruleStr = cadenceToRRule(trimmed)
  const rule = rruleStr ? parseRRule(rruleStr) : null
  if (!rule) return today
  if (rule.interval > 1 && createdAt !== undefined && Number.isFinite(createdAt)) {
    today = activePeriodDay(rule, today, calendarToday(timezone, new Date(createdAt)))
  }

  const [year, month] = today.split("-").map(Number) as [number, number, number]
  let dateKey = today

  switch (rule.freq) {
    case "DAILY":
      dateKey = today
      break
    case "WEEKLY": {
      if (rule.byDay && rule.byDay.length > 0) {
        let matched: string | null = null
        for (let back = 0; back < 7; back++) {
          const candidate = shiftCalendarDay(today, -back)
          const code = CODE_BY_UTC_DAY[utcDayOfWeek(candidate)]!
          if (rule.byDay.includes(code)) {
            matched = candidate
            break
          }
        }
        if (matched) {
          dateKey = matched
          break
        }
      }
      const weekday = utcDayOfWeek(today)
      dateKey = shiftCalendarDay(today, -((weekday + 6) % 7))
      break
    }
    case "MONTHLY": {
      const ordinalEntry = rule.byDayEntries?.find((entry) => entry.ordinal !== null)
      if (ordinalEntry && ordinalEntry.ordinal !== null) {
        const targetDow = CODE_BY_UTC_DAY.indexOf(ordinalEntry.day as (typeof CODE_BY_UTC_DAY)[number])
        if (targetDow >= 0) {
          const total = daysInUtcMonth(year, month - 1)
          const matches: number[] = []
          for (let d = 1; d <= total; d++) {
            if (new Date(Date.UTC(year, month - 1, d)).getUTCDay() === targetDow) matches.push(d)
          }
          const picked = ordinalEntry.ordinal > 0
            ? matches[ordinalEntry.ordinal - 1]
            : matches[matches.length + ordinalEntry.ordinal]
          if (picked !== undefined) {
            dateKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(picked).padStart(2, "0")}`
            break
          }
        }
      }
      const desired = rule.byMonthDay?.[0] ?? 1
      const maxDay = daysInUtcMonth(year, month - 1)
      const clamped = desired > 0 ? Math.min(desired, maxDay) : Math.max(1, maxDay + desired + 1)
      dateKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`
      break
    }
    case "YEARLY": {
      const targetMonth = rule.byMonth?.[0] ?? 1
      const desired = rule.byMonthDay?.[0] ?? 1
      const maxDay = daysInUtcMonth(year, targetMonth - 1)
      const clamped = desired > 0 ? Math.min(desired, maxDay) : Math.max(1, maxDay + desired + 1)
      dateKey = `${String(year).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`
      break
    }
  }

  if (rule.byHour !== undefined) {
    const hh = String(rule.byHour).padStart(2, "0")
    const mm = String(rule.byMinute ?? 0).padStart(2, "0")
    return `${dateKey}T${hh}:${mm}`
  }

  return dateKey
}

/**
 * Check whether a routine is still within its end boundary (UNTIL / COUNT) for the current period.
 */
export function isRoutineActiveForPeriod(
  cadence: string,
  period: string,
  existingTaskCount = 0,
): boolean {
  const rruleStr = cadenceToRRule(cadence)
  const rule = rruleStr ? parseRRule(rruleStr) : null
  if (!rule) return true
  if (rule.until && period.slice(0, 10) > rule.until.slice(0, 10)) return false
  if (rule.count !== undefined && existingTaskCount >= rule.count) return false
  return true
}

/**
 * Project one due date from the same household period the check-in writer uses.
 * COUNT consumes generated occurrences, including an open task for this period.
 * Keep floating times on their household day across clock changes.
 */
export function nextRoutineDue(
  cadence: string, period: string, today: string, generated: number, current: "open" | "complete" | "closed" | null,
): string | null {
  const day = period.slice(0, 10)
  const previous = current === "open" ? Math.max(0, generated - 1) : generated
  if (day >= today && (!current || current === "open") &&
    isRoutineActiveForPeriod(cadence, period, previous)) return period

  const rule = parseRRule(cadenceToRRule(cadence) ?? "")
  if (!rule) return null
  // Start at day one before changing months. A fifth Monday on January 31
  // must use February's own missing-ordinal fallback, without overflowing.
  const base = new Date(day)
  if (rule.freq === "MONTHLY") {
    base.setUTCMonth(base.getUTCMonth() + rule.interval, 1)
    const next = routinePeriod(cadence, base)
    return isRoutineActiveForPeriod(cadence, next, generated) ? next : null
  }
  const next = getNextOccurrence(rule, base, generated)
  return next ? routinePeriod(cadence, next) : null
}

/**
 * Step size in days for streak computation (returns 7 for weekly-only, 1 for daily/multi-day).
 */
export function routineStreakDayStep(cadence: string): number {
  const trimmed = cadence.trim()
  if (trimmed === "weekly" || trimmed === "FREQ=WEEKLY") return 7
  const rruleStr = cadenceToRRule(trimmed)
  const rule = rruleStr ? parseRRule(rruleStr) : null
  if (!rule) return 1
  if (rule.freq === "DAILY") return rule.interval
  if (rule.freq === "WEEKLY") {
    if (rule.byDay && rule.byDay.length > 1) return 1
    return 7 * rule.interval
  }
  if (rule.freq === "MONTHLY") return 30 * rule.interval
  if (rule.freq === "YEARLY") return 365 * rule.interval
  return 1
}
