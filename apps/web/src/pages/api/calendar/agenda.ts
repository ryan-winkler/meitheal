import { withBoardScope } from "@lib/board-http"
import type { APIRoute } from "astro"
import { ensureSchema, getPersistenceClient, isWorkBlockEligible, taskWorkBlockInRanges, TaskRepository } from "@domains/tasks"
import { logApiError } from "../../../lib/api-logger"
import { apiError } from "../../../lib/api-response"
import { readWithinLimit } from "../../../lib/bounded-body"
import { parseCalendarDay } from "../../../lib/calendar-day"
import { createCalendarTaskFilter } from "../../../lib/calendar-task-filter"
import { householdDayRanges, isValidTimezone } from "../../../lib/date"
import { db503Response, isDbUnavailable } from "../../../lib/db-fallback"
import { readStoredHouseholdTimezone } from "../../../lib/task-queries"

const filtersLimit = 20_000

export const POST: APIRoute = withBoardScope({ resource: "task", action: "read" }, async ({ request, locals }, scope) => {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("Send the Calendar query as JSON", 415)
  }

  // The month filters have already been URL-encoded. Put them in the body once
  // so encoded labels and rules do not expand past ingress request-line limits.
  const deadline = AbortSignal.timeout(5_000)
  let input: unknown
  try {
    const bytes = await readWithinLimit(request.body, filtersLimit + 128, AbortSignal.any([request.signal, deadline]))
    if (bytes === null) return apiError("Calendar query exceeds the supported size", 413)
    input = JSON.parse(bytes.toString("utf8"))
  } catch {
    return deadline.aborted ? apiError("Calendar query timed out", 408) : apiError("Invalid Calendar query", 400)
  }
  if (!input || typeof input !== "object") return apiError("Invalid Calendar query", 400)
  const { date, filters, limit, offset } = input as Record<string, unknown>
  if (typeof date !== "string" || !parseCalendarDay(date) || typeof filters !== "string" ||
      filters.length > filtersLimit || typeof limit !== "number" || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > 100 || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    return apiError("Provide a Calendar day, supported filters, and a valid page", 400)
  }

  try {
    await ensureSchema()
    const configuredTimezone = locals.timezone?.trim() ?? ""
    const timezone = isValidTimezone(configuredTimezone) ? configuredTimezone : await readStoredHouseholdTimezone()
    const filter = createCalendarTaskFilter(new URLSearchParams(filters), timezone)
    const ranges = householdDayRanges(date, timezone)
    const repo = new TaskRepository(getPersistenceClient(), scope)
    const readLinks = filter.showConnectedEvents && offset === 0
    const [work, links] = await Promise.allSettled([
      repo.findAll({ calendarDay: date, timezone, matchCalendarTask: filter.matchesAgenda, limit, offset }),
      readLinks
        ? repo.getLinkedCalendarEvents(date, date, timezone).then(events => events[date] ?? [])
        : [],
    ] as const)
    if (work.status === "rejected") {
      if (!readLinks || links.status === "rejected") throw work.reason
      logApiError("calendar-agenda", "Could not load scheduled work", work.reason)
    }
    if (links.status === "rejected") logApiError("calendar-agenda", "Could not load saved calendar links", links.reason)
    return Response.json({
      tasks: work.status === "fulfilled" ? work.value.tasks.map(task => {
        const { id, title, status, priority, task_kind, start_date, due_date, deferred_at } = task
        const workBlock = isWorkBlockEligible(task) ? taskWorkBlockInRanges(task.time_block_start, task.time_block_end, ranges) : undefined
        return { id, title, status, priority: Number(priority ?? 3), task_kind, start_date, due_date, deferred_at, workBlock }
      }) : null,
      total: work.status === "fulfilled" ? work.value.total : null,
      linkedEvents: links.status === "fulfilled" ? links.value : null,
    }, { headers: { "cache-control": "no-store" } })
  } catch (error) {
    if (isDbUnavailable(error)) return db503Response("calendar-agenda", error)
    logApiError("calendar-agenda", "Could not load scheduled work", error)
    return apiError("Could not load scheduled work")
  }
}, { write: false })
