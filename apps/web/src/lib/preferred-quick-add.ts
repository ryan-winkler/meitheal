import { currentTaskApiContext, type TaskApiContext } from "./task-api"
import { taskCapturePlacement } from "./task-capture-placement"
import { fetchQuickAddUsers, formatQuickAddPreviewText, quickAddDraft, type QuickAddUserCandidate } from "./quick-add"
import { inlineTaskCreate } from "./inline-task-create"
import { TaskApiError, sameTaskApiContext } from "./task-api-client"
import { closeTablerModal, openTablerModal } from "./tabler-modal"
import { openTaskDetailHandoff, type SearchDetailDismissal } from "./task-detail-handoff"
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
  const find = clone.querySelector<HTMLButtonElement>("[data-quick-find]")
  if (find) find.hidden = !window.findBoardTask || !window.openTaskDetail || Boolean(document.querySelector("#task-detail-overlay.active"))
  const controller = new AbortController()
  const active = AbortSignal.any([signal, controller.signal])
  const remove = () => {
    controller.abort()
    clone.remove()
  }
  let uncertain = false
  const setBusy = (busy: boolean) => {
    submit.disabled = busy
    if (find) find.disabled = busy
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
  let lookup: AbortController | undefined
  let inspecting = false
  let needsRefresh = false
  let selectionRange: [number, number, "forward" | "backward" | "none"] | undefined
  document.addEventListener("meitheal:before-task-refresh", event => {
    event.preventDefault()
    needsRefresh = true
  }, { signal: active })
  const restore = async () => {
    if (active.aborted || withheld || inspecting || !sameTaskApiContext(context, currentTaskApiContext())) return
    await openTablerModal(modal, trigger)
    if (withheld) return closeTablerModal(modal)
    // A docked inspector leaves page controls accessible while it loads.
    // Wait for a competing Tabler dialog to release focus before returning.
    if (!modal.classList.contains("show")) {
      document.addEventListener("meitheal:overlay-closed", restore, { once: true, signal: active })
      return
    }
    if (selectionRange) input.setSelectionRange(...selectionRange)
    selectionRange = undefined
  }
  modal.addEventListener("hide.bs.modal", event => {
    if (!withheld && !status.hidden && !signal.aborted) event.preventDefault()
  }, { signal: active })
  modal.addEventListener("hidden.bs.modal", () => {
    if (withheld || lookup) return
    remove()
    // A server-rendered view can refresh after Cancel. During a handoff,
    // the full form takes responsibility for the pending refresh.
    if (needsRefresh) queueMicrotask(() => {
      if (!signal.aborted) document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "inspection" } }))
    })
  }, { signal: active })
  document.addEventListener("meitheal:board-hidden", () => {
    withheld = true
    lookup?.abort()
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
    void restore()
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
    if (withheld || lookup || inspecting || submit.disabled || !text) return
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
      needsRefresh = false
      closeTablerModal(modal)
      document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "quick-add" } }))
      showToast("common.task_created")
      if (readWorkspacePreferences().afterTaskCreate === "open") openTaskDetailHandoff(created.id)
    } catch (cause) {
      if (!active.aborted) fail(cause instanceof TaskApiError && [400, 401, 403, 404, 413, 415, 422, 429].includes(cause.status))
    }
  }, { signal: active })
  find?.addEventListener("click", async () => {
    if (withheld || lookup || inspecting || submit.disabled || !window.findBoardTask ||
        !sameTaskApiContext(context, currentTaskApiContext())) return
    if (uncertain) error.textContent = error.dataset.uncertain ?? ""
    else if (error.textContent === find.dataset.failed) error.hidden = true
    const start = input.selectionStart
    const end = input.selectionEnd
    selectionRange = [start ?? 0, end ?? 0, input.selectionDirection ?? "none"]
    const request = new AbortController()
    lookup = request
    const lifetime = AbortSignal.any([active, request.signal])
    // Keep this form, placement and the save receipt alive across both overlays.
    closeTablerModal(modal)
    const resume = (reason?: SearchDetailDismissal, changed = false) => {
      needsRefresh ||= changed
      inspecting = false
      lookup = undefined
      if (reason === "unavailable") {
        error.textContent = [uncertain && error.dataset.uncertain, find.dataset.failed].filter(Boolean).join(" ")
        error.hidden = false
      }
      void restore()
    }
    try {
      const { parsed, kind, options } = quickAddDraft(input.value)
      const selection = input.value.slice(start ?? 0, end ?? 0).trim()
      const id = await window.findBoardTask(selection || (kind ? options.title : parsed.title), context, lifetime)
      if (!id || lifetime.aborted || !sameTaskApiContext(context, currentTaskApiContext())) return resume()
      if (!window.openTaskDetail) throw new Error("Task details unavailable")
      inspecting = true
      await window.openTaskDetail(id, null, { signal: lifetime, onDismiss: resume })
    } catch {
      resume("unavailable")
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
