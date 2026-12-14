import type { Client } from "@libsql/client"
import { calendarOccurrenceStartKey, compareCalendarStarts } from "../../lib/date"
import type { WorkBinding } from "./integration-destinations"

export interface CalendarDecision {
  retired?: boolean
  separate?: boolean
  first?: string
  siblings?: { start: string, key: string }[]
  omitted?: string[]
  from?: string
}

export function acceptsCalendarDate(decision: CalendarDecision | undefined, date: string, timezone: string) {
  return !decision || (!decision.retired &&
    !decision.omitted?.some(other => calendarOccurrenceStartKey(other, timezone) === calendarOccurrenceStartKey(date, timezone)) &&
    (!decision.from || (calendarOccurrenceStartKey(date, timezone) !== calendarOccurrenceStartKey(decision.from, timezone) && compareCalendarStarts(date, decision.from, timezone) < 0)))
}

/** Only import receipts in this destination can hide a provider date. */
export async function calendarDecisions(db: Pick<Client, "execute">, binding: WorkBinding, path: string) {
  const { rows } = await db.execute({
    sql: `SELECT c.provider_event_id AS uid, c.payload, r.state, r.revision FROM calendar_review r
      JOIN calendar_confirmations c ON c.task_id=r.task_id AND c.binding_id=r.binding_id
      WHERE r.binding_id=? AND r.destination=? AND c.source IN ('ha.calendar_sync','caldav')
        AND CASE WHEN json_valid(c.payload) THEN COALESCE(json_extract(c.payload,'$.calendar_href'),json_extract(c.payload,'$.entity_id')) END=r.destination ORDER BY r.revision, uid`,
    args: [binding.id, path],
  })
  const revision = JSON.stringify(rows.map(row => row.revision))
  const receipts = new Map(rows.map(row => [String(row.uid), String(row.payload)]))
  return { path, revision, receipts, decisions: new Map(rows.map(row => [String(row.uid), JSON.parse(String(row.state)) as CalendarDecision])) }
}
