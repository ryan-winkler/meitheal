import type { APIRoute } from "astro"
import { apiError } from "@lib/api-response"
import { withBoardScope } from "@lib/board-http"
import { isValidTimezone } from "@lib/date"
import { readStoredHouseholdTimezone } from "@lib/task-queries"
import { readRightNow } from "@lib/today-right-now"
import { verifiedIngressUser } from "@lib/verified-ingress-user"

export const GET: APIRoute = withBoardScope({ resource: "task", action: "read" }, async ({ request, locals, url }, scope) => {
  if (locals.agentToken || !request.headers.get("x-meitheal-board-session") || request.headers.get("x-meitheal-board-id") !== scope.boardId)
    return apiError("Open Right now from Today.", 403)
  try {
    const timezone = locals.timezone && isValidTimezone(locals.timezone) ? locals.timezone : await readStoredHouseholdTimezone()
    const requested = (name: string) => url.searchParams.getAll(name).length === 1 && url.searchParams.get(name) === "1"
    const details = requested("details")
    const presence = requested("presence") && verifiedIngressUser(locals)?.isAdmin
    return Response.json(await readRightNow(scope, timezone, details, presence ? request.signal : undefined))
  } catch {
    return apiError("The household schedule is unavailable. Try again shortly.", 503)
  }
}, { bindBrowserSession: true })
