import { parseScheduleDateInput } from "@meitheal/domain-tasks"
import { calendarDayFromInput, householdTimeCandidates, isValidTimezone, shiftCalendarDay } from "../../lib/date"

const dayOnly = /^\d{4}-\d{2}-\d{2}$/

/** Preserve explicit instants. Only send a floating household time when it identifies one instant. */
function exportTime(value: string, timezone: string): string | null {
  const local = value.replace(/^([0-9-]{10})[ t]/, "$1T")
  if (!calendarDayFromInput(local.slice(0, 10)) || !/T(?:[01]\d|2[0-3]):/.test(local)) return null
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(local)) return local
  if (!isValidTimezone(timezone)) return null
  const instants = householdTimeCandidates(local, timezone)
  return instants.length === 1 ? new Date(instants[0]!).toISOString() : null
}

/** Meitheal stores the last included date. Home Assistant needs the first excluded date. */
export function calendarExportWindow(startRaw: string, endRaw: string | null | undefined, timezone: string) {
  const first = parseScheduleDateInput(startRaw, "start_date")
  const last = parseScheduleDateInput(endRaw, "end_date")
  if (!first.ok || !first.value || !last.ok) return null
  if (dayOnly.test(first.value)) {
    const through = last.value ?? first.value
    if (!dayOnly.test(through) || through < first.value) return null
    const end = shiftCalendarDay(through, 1)
    return dayOnly.test(end) ? { start: first.value, end } : null
  }
  const start = exportTime(first.value, timezone)
  if (!start) return null
  const end = last.value ? exportTime(last.value, timezone) : new Date(Date.parse(start) + 3_600_000).toISOString()
  return end && Date.parse(end) > Date.parse(start) ? { start, end } : null
}
