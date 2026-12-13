import { browserUuid } from "./browser-uuid"
import { fetchQuickAddUsers, quickAddPayload } from "./quick-add"
import type { TaskApiContext } from "./task-api"
import { taskApi, type TaskCreatePayload } from "./task-api-client"

// Each mounted form owns one unresolved write. Reuse its resolved dates, assignee
// and checklist IDs even when the network drops after the server commits.
export function inlineTaskCreate(signal: AbortSignal) {
  let pending: { selection: string, key: string, payload: TaskCreatePayload } | undefined
  return async (text: string, context: TaskApiContext, area: string | null, project: string | null, due: string | null) => {
    const selection = JSON.stringify([context.actorKey ?? context.session, context.boardId, area, project, text])
    if (pending?.selection !== selection) {
      const users = text.includes("@") ? await fetchQuickAddUsers(signal) : []
      signal.throwIfAborted()
      const { payload } = quickAddPayload(text, due, { users })
      pending = { selection, key: browserUuid(), payload: { ...payload, area_id: area, project_id: project } }
    }
    const task = await taskApi.createTask(pending.payload, signal, context, pending.key)
    if (typeof task?.id !== "string" || !task.id.trim() || (task.board_id != null && task.board_id !== context.boardId)) {
      throw new Error("Could not confirm the save. Check the Board before trying again.")
    }
    pending = undefined
    return task
  }
}
