import { currentTaskApiContext, type TaskApiContext } from "./task-api"
import { taskCapturePlacement } from "./task-capture-placement"
import { fetchQuickAddUsers, formatQuickAddPreviewText, quickAddDraft, quickAddPayload, type QuickAddUserCandidate } from "./quick-add"
import { taskApi, TaskApiError, sameTaskApiContext } from "./task-api-client"
import { closeTablerModal, openTablerModal } from "./tabler-modal"
import { openTaskDetailHandoff } from "./task-detail-handoff"
import { showToast } from "./toast"
import { readWorkspacePreferences } from "./workspace-preferences"

export async function openQuickAdd(trigger: HTMLElement | undefined, signal: AbortSignal,
  { context, placement }: { context: TaskApiContext | null; placement: ReturnType<typeof taskCapturePlacement> } = { context: currentTaskApiContext(), placement: taskCapturePlacement() }): Promise<void> {
  if (!context || !sameTaskApiContext(context, currentTaskApiContext())) return
  const template = document.querySelector<HTMLTemplateElement>("#preferred-quick-add-template")
  const clone = template?.content.firstElementChild?.cloneNode(true)
  if (!(clone instanceof HTMLElement) || signal.aborted || document.getElementById("workspace-quick-add")) return
  const q = <T extends HTMLElement>(s: string) => clone.querySelector<T>(s)!
  const modal = q("#workspace-quick-add")
  const subtitle = q(".qa-dialog-subtitle")
  if (subtitle && context.boardName) subtitle.textContent = `${subtitle.dataset.label}: ${context.boardName}`
  const form = q("form")
  const input = q<HTMLInputElement>("input")
  const error = q("[data-quick-add-error]")
  const status = q("[data-quick-add-saving]")
  const preview = q("[data-quick-add-preview]")
  const submit = q<HTMLButtonElement>('button[type="submit"]')
  const full = q<HTMLButtonElement>("[data-quick-add-full]")
  const controller = new AbortController()
  const active = AbortSignal.any([signal, controller.signal])
  const remove = () => {
    controller.abort()
    clone.remove()
  }
  const setBusy = (busy: boolean, uncertain = false) => {
    submit.disabled = full.disabled = busy || uncertain
    submit.classList.toggle("btn-loading", busy)
    submit.setAttribute("aria-busy", String(busy))
    input.readOnly = busy || uncertain
    status.hidden = !busy
  }
  const fail = (rejected = false) => {
    setBusy(false, !rejected)
    error.textContent = (rejected ? error.dataset.rejected : error.dataset.uncertain) ?? ""
    error.hidden = false
  }
  signal.addEventListener("abort", remove, { once: true, signal: controller.signal })
  modal.addEventListener("hide.bs.modal", event => {
    if (!status.hidden && !signal.aborted) event.preventDefault()
  }, { signal: active })
  modal.addEventListener("hidden.bs.modal", remove, { once: true, signal: active })

  let users: QuickAddUserCandidate[] = []
  const updatePreview = () => {
    if (!preview) return
    const text = input.value.trim()
    const summary = text ? formatQuickAddPreviewText(text, users) : ""
    preview.textContent = summary
    preview.hidden = !summary
  }
  const directory = fetchQuickAddUsers(active).then(result => {
    users = result
    updatePreview()
  })
  input.addEventListener("input", updatePreview, { signal: active })
  form.addEventListener("submit", async event => {
    event.preventDefault()
    const text = input.value.trim()
    if (submit.disabled || !text) return
    error.hidden = true
    setBusy(true)
    try {
      if (text.includes("@")) await directory
      if (active.aborted) return
      const { payload } = quickAddPayload(text, null, { users })
      const created = await taskApi.createTask({ ...payload, area_id: placement?.areaId ?? null, project_id: placement?.projectId ?? null }, active, context)
      if (active.aborted) return
      if (typeof created?.id !== "string" || !created.id.trim() || (created.board_id != null && created.board_id !== context.boardId)) return fail()
      setBusy(false)
      document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "quick-add" } }))
      showToast("common.task_created")
      closeTablerModal(modal)
      if (readWorkspacePreferences().afterTaskCreate === "open") openTaskDetailHandoff(created.id)
    } catch (cause) {
      if (!active.aborted) fail(cause instanceof TaskApiError && [400, 403, 404, 422, 429].includes(cause.status))
    }
  }, { signal: active })
  full.addEventListener("click", () => {
    if (!sameTaskApiContext(context, currentTaskApiContext()) || !window.openNewTaskModal) return fail()
    const { kind, options } = quickAddDraft(input.value, users)
    closeTablerModal(modal)
    window.openNewTaskModal(kind, { ...options, areaId: placement?.areaId ?? null, projectId: placement?.projectId ?? null })
  }, { signal: active })
  document.body.append(clone)
  try {
    await openTablerModal(modal, trigger)
  } finally {
    if (!modal.classList.contains("show")) remove()
  }
}
