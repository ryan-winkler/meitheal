import type { CalendarSyncCounts } from "./calendar-bridge"

export const CALDAV_RULE_WARNING = "Some CalDAV repeat rules are unsupported. Only explicit dates are available for those events. Check the repeat settings in your calendar."

/** Keep unavailable/skipped calendars distinct from successful empty calendars. */
export function calendarSyncResult(entities: string[], results: PromiseSettledResult<CalendarSyncCounts>[]) {
  const counts = { created: 0, updated: 0, total: 0 }
  const failures: Array<{ entity_id: string; error: string }> = []
  let unsupportedRule = false
  let unavailable = false
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      unsupportedRule ||= Boolean(result.value.unsupportedRule)
      counts.created += result.value.created
      counts.updated += result.value.updated
      counts.total += result.value.total
    }
    const failed = result.status === "rejected" || Boolean(result.value.skipped || result.value.failed)
    unavailable ||= failed
    if (failed || result.value.unsupportedRule) {
      failures.push({ entity_id: entities[index]!, error: result.status === "rejected"
        ? "Calendar sync failed; check integration status and server logs"
        : result.value.skipped ?? result.value.failed ?? CALDAV_RULE_WARNING })
    }
  })
  const missing = unavailable ? " Some calendars could not be read or imported. Check each calendar and try again." : ""
  return {
    ok: failures.length === 0,
    partial: failures.length > 0 && (failures.length < entities.length || counts.created + counts.updated > 0),
    message: unsupportedRule ? "Calendar sync incomplete. " + CALDAV_RULE_WARNING + missing
      : failures.length ? `Calendar sync incomplete: ${failures.length} calendar(s) failed or skipped`
      : `Calendar sync complete: ${counts.created} created, ${counts.updated} updated from ${counts.total} events`,
    ...counts,
    entities,
    failures,
  }
}
