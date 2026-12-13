import { currentTaskApiContext, type TaskApiContext } from "./task-api"
import { taskCapturePlacement } from "./task-capture-placement"
import { fetchQuickAddUsers, formatQuickAddPreviewText, quickAddDraft, type QuickAddUserCandidate } from "./quick-add"
import { inlineTaskCreate } from "./inline-task-create"
import { TaskApiError, sameTaskApiContext } from "./task-api-client"
import { closeTablerModal, openTablerModal } from "./tabler-modal"
import { openTaskDetailHandoff } from "./task-detail-handoff"
import { showToast } from "./toast"
import { readWorkspacePreferences } from "./workspace-preferences"

export async function openQuickAdd(trigger: HTMLElement | undefined, signal: AbortSignal,
  { context, placement }: { context: TaskApiContext | null; placement: ReturnType<typeof taskCapturePlacement> } = { context: currentTaskApiContext(), placement: taskCapturePlacement() }): Promise<void> {
  if (document.body.dataset.workPaused || !context || !sameTaskApiContext(context, currentTaskApiContext())) return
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
  let uncertain = false
  const setBusy = (busy: boolean) => {
    submit.disabled = busy
    full.disabled = busy || uncertain
    submit.classList.toggle("btn-loading", busy)
    submit.setAttribute("aria-busy", String(busy))
    input.readOnly = busy || uncertain
    status.hidden = !busy
  }
  const fail = (rejected = false) => {
    // A rejected retry tells us nothing about the first save.
    uncertain ||= !rejected
    setBusy(false)
    error.textContent = (uncertain ? error.dataset.uncertain : error.dataset.rejected) ?? ""
    error.hidden = false
  }
  signal.addEventListener("abort", remove, { once: true, signal: controller.signal })
  let withheld = false
  modal.addEventListener("hide.bs.modal", event => {
    if (!withheld && !status.hidden && !signal.aborted) event.preventDefault()
  }, { signal: active })
  modal.addEventListener("hidden.bs.modal", () => {
    if (!withheld) remove()
  }, { signal: active })
  document.addEventListener("meitheal:board-hidden", () => {
    withheld = true
    clone.inert = true
    closeTablerModal(modal)
  }, { signal: active })
  document.addEventListener("meitheal:board-revoked", () => {
    withheld = true
    closeTablerModal(modal)
    input.value = ""
    remove()
  }, { signal: active })
  document.addEventListener("meitheal:board-session-updated", () => {
    const current = currentTaskApiContext()
    if (current?.actorKey && current.actorKey === context.actorKey && current.boardId === context.boardId) {
      context.session = current.session
    }
  }, { signal: active })
  document.addEventListener("meitheal:board-verified", () => {
    if (!withheld || !sameTaskApiContext(context, currentTaskApiContext())) return
    withheld = false
    clone.inert = false
    void openTablerModal(modal, trigger)
  }, { signal: active })

  const create = inlineTaskCreate(active)
  let users: QuickAddUserCandidate[] = []
  const updatePreview = () => {
    if (!preview) return
    const text = input.value.trim()
    const summary = text ? formatQuickAddPreviewText(text, users, preview.dataset) : ""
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
    if (withheld || submit.disabled || !text) return
    error.hidden = true
    setBusy(true)
    try {
      if (text.includes("@")) await directory
      if (active.aborted) return
      if (withheld) return fail(true)
      const created = await create(text, context, placement?.areaId ?? null, placement?.projectId ?? null, null, users)
      if (active.aborted) return
      if (withheld) return fail()
      setBusy(false)
      document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "quick-add" } }))
      showToast("common.task_created")
      closeTablerModal(modal)
      if (readWorkspacePreferences().afterTaskCreate === "open") openTaskDetailHandoff(created.id)
    } catch (cause) {
      if (!active.aborted) fail(cause instanceof TaskApiError && [400, 401, 403, 404, 413, 415, 422, 429].includes(cause.status))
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
    if (withheld) closeTablerModal(modal)
    else if (!modal.classList.contains("show")) remove()
  }
}
