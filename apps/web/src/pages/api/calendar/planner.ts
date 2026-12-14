import type { APIRoute } from "astro"
import { canReadBoardAggregate, getPersistenceClient } from "@domains/tasks"
import { apiError, apiJson } from "@lib/api-response"
import { withBoardScope } from "@lib/board-http"
import { readWithinLimit } from "@lib/bounded-body"
import { savePlanner } from "@lib/household-calendar"

export const POST: APIRoute = withBoardScope({ resource: "board", action: "manage" }, async ({ request }, scope) => {
  if (!["local_operator", "ha_user"].includes(scope.principal.kind) || !await canReadBoardAggregate(getPersistenceClient(), scope))
    return apiError("Open the household calendar as a Board manager.", 403)
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json")
    return apiError("Send the calendar choices as JSON.", 415)
  let input: unknown
  try {
    const body = await readWithinLimit(request.body, 48_000, AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]))
    if (body === null) return apiError("Reduce the number of calendar rules.", 413)
    input = JSON.parse(body.toString("utf8"))
  } catch { return apiError("Check the calendar options and try again.", 400) }
  const result = await savePlanner(scope, input)
  if (result === "stale") return apiError("The calendar changed. Refresh to see the latest choices.", 409)
  if (result !== "saved") return apiError("Check the selected people and keywords for each badge or banner.", 400)
  return apiJson({ ok: true })
})
