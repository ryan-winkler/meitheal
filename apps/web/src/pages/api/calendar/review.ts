import type { APIRoute } from "astro"
import { CalendarChanged, reviewCalendar } from "@domains/calendar"
import { validateTaskOperation, getPersistenceClient } from "@domains/tasks"
import { apiError } from "@lib/api-response"
import { withBoardScope } from "@lib/board-http"
import { readWithinLimit } from "@lib/bounded-body"

export const POST: APIRoute = withBoardScope({ resource: "task", action: "edit" }, async ({ request, locals }, scope) => {
  if (locals.agentToken || !["ha_user", "local_operator"].includes(scope.principal.kind))
    return apiError("Open the calendar in a signed-in browser.", 403)
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json")
    return apiError("Send the review as JSON.", 415)
  let body: Record<string, string>
  try {
    const bytes = await readWithinLimit(request.body, 2048, AbortSignal.any([request.signal, AbortSignal.timeout(5000)]))
    if (!bytes) return apiError("Reduce the review request.", 413)
    body = JSON.parse(bytes.toString("utf8"))
  } catch { return apiError("Check the calendar options.", 400) }
  if (!body?.task || Object.entries(body).some(([key, value]) => !["task", "target", "action", "date", "version"].includes(key) ||
    typeof value !== "string" || !value || value.length > 512) || (body.action && (!body.target || !body.version)))
    return apiError("Select a saved task and review its calendar first.", 400)
  try {
    const result = await reviewCalendar(scope, { ...body, task: body.task })
    if (!await validateTaskOperation(getPersistenceClient(), scope, body.task, { resource: "task", action: "edit" }))
      return apiError("This task is unavailable.", 404)
    return Response.json(result, { headers: { "Cache-Control": "private, no-store" } })
  } catch (error) {
    return error instanceof CalendarChanged ? apiError("The task or calendar changed. Refresh before continuing.", 409)
      : !body.action ? apiError("Could not read the calendar. Refresh to try again.", 502)
      : apiError("Check the original calendar and refresh. An interrupted write may have reached the calendar.", 502)
  }
}, { write: true, bindBrowserSession: true })
