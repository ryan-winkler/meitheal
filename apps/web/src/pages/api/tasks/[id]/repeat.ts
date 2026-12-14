import type { APIRoute } from "astro"
import { ensureSchema, getPersistenceClient, TaskRepository } from "@domains/tasks"
import { scopePermits } from "@domains/tasks/board-scope"
import { apiError, apiJson } from "@lib/api-response"
import { withBoardScope } from "@lib/board-http"
import { readWithinLimit } from "@lib/bounded-body"
import { parseCalendarDay } from "@lib/calendar-day"

const repeat: APIRoute = withBoardScope({ resource: "task", action: "edit" }, async ({ request, params, locals }, scope) => {
  if (locals.agentToken || !scopePermits(scope, { resource: "task", action: "read" })) {
    return apiError("Open the task with an account that can read and edit it.", 403)
  }
  if (!params.id) return apiError("This task is unavailable.", 404)
  await ensureSchema()
  const repo = new TaskRepository(getPersistenceClient(), scope)
  const task = await repo.resolveTaskId(params.id, "edit")
  if (!task) return apiError("This task is unavailable.", 404)
  if (request.method === "GET") {
    const preview = await repo.previewRepeat(task.id)
    return preview ? apiJson(preview) : apiError("Choose a local task that repeats from its scheduled date.", 409)
  }

  const bytes = await readWithinLimit(request.body, 1024, request.signal)
  if (!bytes) return apiError("The repeat request is too large.", 413)
  let body: unknown
  try { body = JSON.parse(bytes.toString("utf8")) } catch { return apiError("Choose a date to skip or restore.", 400) }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError("Choose a date to skip or restore.", 400)
  const { action, day, version } = body as Record<string, unknown>
  if (Object.keys(body).length !== 3 || (action !== "skip" && action !== "undo") ||
    typeof day !== "string" || !parseCalendarDay(day) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    return apiError("Choose a scheduled day and use the current task version.", 400)
  }
  const result = await repo.changeRepeatSkip(task.id, { action, day, version })
  return result ? apiJson(result) : apiError("The schedule changed or this date is unavailable. Reopen the task and choose again.", 409)
})

export const GET = repeat
export const POST = repeat
