import { browserUuid } from "./browser-uuid"
import { fetchQuickAddUsers, quickAddPayload, type QuickAddUserCandidate } from "./quick-add"
import { safeFetch } from "./safe-fetch"
import { currentTaskApiContext, taskApiHeaders, type TaskApiContext } from "./task-api"
import { sameTaskApiContext, TaskApiError, type TaskCreatePayload } from "./task-api-client"

// A receipt lookup can confirm a lost reply. It must never send another create request.
export async function saveQuickTask(payload: TaskCreatePayload, signal: AbortSignal, context: TaskApiContext, key = browserUuid()) {
  const available = !!document.querySelector("#new-task-overlay[data-capture-receipt]")
  const active = () => !signal.aborted && !document.body.dataset.workPaused && sameTaskApiContext(context, currentTaskApiContext())
  const unconfirmed = new Error("Could not confirm the save. Check the Board before trying again.")
  const headers = taskApiHeaders(context, {
    [available ? "X-Meitheal-Capture-Attempt" : "Idempotency-Key"]: key,
  })
  const options = { mode: "same-origin", redirect: "error", cache: "no-store" } as const
  if (!active()) throw unconfirmed
  try {
    const post = new Headers(headers)
    post.set("Content-Type", "application/json")
    const response = await safeFetch("/api/tasks", {
      ...options, method: "POST", headers: post, body: JSON.stringify(payload),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    })
    if ([400, 401, 403, 404, 413, 415, 422, 429].includes(response.status)) {
      throw new TaskApiError(response.status, "Task rejected")
    }
    const task = response.ok ? await response.json() : null
    if (active() && typeof task?.id === "string" && task.id.trim() &&
        (task.board_id == null || task.board_id === context.boardId)) return task
  } catch (error) {
    if (error instanceof TaskApiError) throw error
  }
  if (available && active()) {
    try {
      const check = await safeFetch("/api/tasks?captureReceipt=1", {
        ...options, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
      const receipt = check.ok && check.headers.get("cache-control")?.includes("no-store") ? await check.json() : null
      if (active() && typeof receipt?.id === "string" && receipt.id.trim() &&
          (receipt.board_id == null || receipt.board_id === context.boardId)) return receipt
    } catch { /* Leave the draft available when the check also fails. */ }
  }
  throw unconfirmed
}

// Each mounted form owns one unresolved write. Reuse its resolved dates, assignee
// and checklist IDs even when the network drops after the server commits.
export function inlineTaskCreate(signal: AbortSignal) {
  let pending: { selection: string, key: string, payload: TaskCreatePayload } | undefined
  return async (text: string, context: TaskApiContext, area: string | null, project: string | null, due: string | null, directory?: QuickAddUserCandidate[]) => {
    const selection = JSON.stringify([context.actorKey ?? context.session, context.boardId, area, project, text])
    if (pending?.selection !== selection) {
      const users = directory ?? (text.includes("@") ? await fetchQuickAddUsers(signal) : [])
      signal.throwIfAborted()
      const { payload } = quickAddPayload(text, due, { users })
      pending = { selection, key: browserUuid(), payload: { ...payload, area_id: area, project_id: project } }
    }
    const task = await saveQuickTask(pending.payload, signal, context, pending.key)
    pending = undefined
    return task
  }
}
