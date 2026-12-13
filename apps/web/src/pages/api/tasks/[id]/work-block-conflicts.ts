import { getPersistenceClient, isWorkBlockEligible, parseTaskWorkBlock, scopePermits, TaskRepository } from "@domains/tasks"
import { withBoardScope } from "@lib/board-http"
import { workBlockContext, workBlockReport } from "@lib/work-block-planning"
import { apiProblem } from "@lib/api-response"
import { readWithinLimit } from "@lib/bounded-body"

const headers = { "Cache-Control": "private, no-store" }

function failure(detail: string, status: number): Response {
  return apiProblem({ detail, status, extraHeaders: headers })
}

export const POST = withBoardScope({ resource: "task", action: "edit" }, async ({ params, request, locals }, scope) => {
  if (locals.agentToken || !scopePermits(scope, { resource: "task", action: "read" })) return failure("Open Meitheal to check work-block conflicts", 403)
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return failure("Send the work-block interval as JSON", 415)
  }

  let input: unknown
  const deadline = AbortSignal.timeout(5_000)
  try {
    const bytes = await readWithinLimit(request.body, 1024, AbortSignal.any([request.signal, deadline]))
    if (!bytes) return failure("Work-block conflict request is too large", 413)
    input = JSON.parse(bytes.toString("utf8"))
  } catch {
    return deadline.aborted ? failure("Work-block conflict request timed out", 408) : failure("Send a valid work-block interval", 400)
  }
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 2) {
    return failure("Provide a start and end for the work block", 400)
  }
  const { start, end } = input as Record<string, unknown>
  const block = parseTaskWorkBlock(start, end)
  if (!block) return failure("Provide a work block between one minute and 24 hours in UTC", 400)

  const repo = new TaskRepository(getPersistenceClient(), scope)
  const task = params.id ? await repo.findById(params.id) : null
  if (!task) return failure("Task not found", 404)
  if (!isWorkBlockEligible(task)) return failure("Select an open task that has not been deferred.", 409)
  const snapshot = await workBlockContext(scope, request, locals, task.id, block)
  const report = await workBlockReport(scope, block, snapshot, request.signal)
  const latest = await workBlockContext(scope, request, locals, task.id, block)
  if (latest.context !== snapshot.context) {
    return Response.json({ code: "TASK_WORK_BLOCK_CONTEXT_CHANGED", timezone: latest.timezone }, { status: 409, headers })
  }
  return Response.json(report, { headers })
})
