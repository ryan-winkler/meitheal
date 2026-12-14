/**
 * modal-labels-subtasks.ts — Labels chips + inline subtask creation
 *
 * @domain tasks
 * @kcs Extracted from task-modal-controller.ts for decomposition.
 *      Labels: chip rendering + Enter-to-add with dedup.
 *      Subtasks: inline form with type inference from parent.
 */

import { browserUuid } from "@lib/browser-uuid"
import { sameTaskApiContext, taskApi } from "@lib/task-api-client"
import { currentTaskApiContext, taskApiHeaders } from "@lib/task-api"
import { defaultChildTaskType, normalizeEditableTaskType } from "@lib/task-editor-fields"
import { shouldShowManualCalendarPush } from "@lib/calendar-push-policy"
import { showToast } from "@lib/toast"

export interface LabelsSubtasksDeps {
  calendarTaskVersion: (taskId: string) => Promise<number | null>
  saveTD: (field: string, value: unknown) => Promise<unknown>
  getCurrentTaskId: () => string | null
  openTaskDetail: (id: string) => void
  signal?: AbortSignal
}

/**
 * Initialise labels chip bar + inline subtask creation form.
 */
export function initLabelsAndSubtasks({ calendarTaskVersion, saveTD, getCurrentTaskId, openTaskDetail, signal }: LabelsSubtasksDeps): {
  resetChild: () => void
  loadCalendar: (task: Record<string, unknown>) => void
  refreshReminder: (id: string, lifetime?: AbortSignal) => Promise<void>
  addLabelChip: (label: string) => void
  getCurrentLabels: () => string[]
  setCurrentLabels: (labels: string[]) => void
} {
  let currentLabels: string[] = []
  const opts = signal ? { signal } : {}

  function addLabelChip(label: string) {
    const labelsDiv = document.getElementById("td-labels") as HTMLElement
    const chip = document.createElement("span")
    chip.className = "label-chip"
    chip.style.cssText =
      "cursor:pointer;display:inline-flex;align-items:center;gap:4px;"
    // Use textContent to prevent XSS from user-provided label values
    const labelText = document.createTextNode(label)
    chip.appendChild(labelText)
    const removeBtn = document.createElement("span")
    removeBtn.className = "td-label-remove"
    removeBtn.style.cssText = "font-size:14px;line-height:1;opacity:0.6;"
    removeBtn.textContent = "×"
    removeBtn.addEventListener("click", () => {
        currentLabels = currentLabels.filter((l) => l !== label)
        chip.remove()
        saveTD("labels", JSON.stringify(currentLabels))
        syncTdPushVisibility()
      }, opts)
    chip.appendChild(removeBtn)
    labelsDiv.appendChild(chip)
  }

  document
    .getElementById("td-label-input")
    ?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return
      e.preventDefault()
      const input = e.target as HTMLInputElement
      const val = input.value.trim()
      if (!val || currentLabels.includes(val)) {
        input.value = ""
        return
      }
      currentLabels.push(val)
      addLabelChip(val)
      input.value = ""
      saveTD("labels", JSON.stringify(currentLabels))
      syncTdPushVisibility()
    }, opts)

  // Manual "Push to Calendar" action + smart policy visibility
  const pushCalendarBtn = document.getElementById("td-push-calendar-btn") as HTMLButtonElement | null
  const pushCalendarRow = pushCalendarBtn?.closest<HTMLElement>('[data-layout-item="calendar-push"]') ?? null
  const status = document.getElementById("td-calendar-status")
  let preview = "", receipt = "", generation = 0
  const syncTdPushVisibility = () => {
    if (!pushCalendarBtn || !pushCalendarRow || !status) return
    const hasDate = (id: string) => document.querySelector<HTMLInputElement>("#td-" + id)?.value
    const dated = hasDate("due-date") || (hasDate("task-kind") === "calendar_event" && hasDate("start-date"))
    const visible = Boolean(preview && dated && !currentLabels.includes("no-sync") && shouldShowManualCalendarPush(window.mSettings))
    pushCalendarRow.hidden = !(visible || receipt)
    pushCalendarBtn.hidden = !visible || !!receipt
    status.textContent = status.dataset[receipt || preview] ?? ""
  }
  const setBusy = (busy: boolean) => {
    if (!pushCalendarBtn) return
    pushCalendarBtn.disabled = busy
    const label = pushCalendarBtn.querySelector("span")
    if (label) label.textContent = pushCalendarBtn.dataset[busy ? "sending" : "label"] ?? ""
  }
  const review = document.querySelector<HTMLDetailsElement>("#td-calendar-review")
  let toggle = 0
  let stopReview: (() => void) | undefined
  review?.addEventListener("toggle", async () => {
    stopReview?.()
    const id = getCurrentTaskId(), opened = generation, request = ++toggle
    const active = () => request === toggle && id === getCurrentTaskId() && opened === generation && !signal?.aborted
    if (!id || !review.open) return
    if (await calendarTaskVersion(id).catch(() => null) === null) {
      if (active()) review.querySelector("[data-review]")!.textContent = "Save your changes before reviewing the calendar."
      return
    }
    const { startCalendarReview } = await import("./calendar-review")
    if (active() && review.open) stopReview = startCalendarReview(review, id, active, () => openTaskDetail(id))
  }, opts)
  signal?.addEventListener("abort", () => stopReview?.(), { once: true, signal })
  function loadCalendar(task: Record<string, unknown>) {
    stopReview?.()
    if (review) {
      review.open = false
      review.hidden = !task.id
    }
    generation++
    preview = String(task.calendar_push ?? "")
    receipt = String(task.calendar_export ?? "")
    setBusy(false)
    syncTdPushVisibility()
  }
  async function refreshReminder(id: string, lifetime?: AbortSignal) {
    if (receipt !== "reminder" || lifetime?.aborted) return
    const context = currentTaskApiContext()
    if (!context) return
    const opened = ++generation
    const task = await taskApi.getTask(id, context, lifetime).catch(() => null)
    if (lifetime?.aborted || opened !== generation || getCurrentTaskId() !== id ||
        !sameTaskApiContext(context, currentTaskApiContext())) return
    loadCalendar(task?.id === id ? task : {})
    if (!task) showToast("calendar_export.refresh", "error")
  }
  for (const id of ["td-due-date", "td-start-date", "td-task-kind"]) {
    document.getElementById(id)?.addEventListener("change", syncTdPushVisibility, opts)
  }
  window.addEventListener("meitheal:calendar-push-policy-changed", syncTdPushVisibility, opts)
  pushCalendarBtn?.addEventListener("click", async () => {
    const currentTaskId = getCurrentTaskId(), opened = generation
    const current = () => !signal?.aborted && opened === generation && getCurrentTaskId() === currentTaskId
    if (!currentTaskId || pushCalendarBtn.hidden || pushCalendarBtn.disabled) return
    setBusy(true)
    try {
      const ctx = currentTaskApiContext()
      const version = await calendarTaskVersion(currentTaskId).catch(() => null)
      if (!current()) return
      syncTdPushVisibility()
      if (pushCalendarBtn.hidden) return
      if (version === null || !ctx || !sameTaskApiContext(ctx, currentTaskApiContext())) {
        showToast(pushCalendarBtn.dataset.unsaved ?? "", "error")
        return
      }
      const res = await fetch("/api/integrations/calendar/push", {
        method: "POST",
        headers: taskApiHeaders(ctx, { "content-type": "application/json" }),
        signal,
        body: JSON.stringify({ task_id: currentTaskId, task_version: version, include_details: preview === "details" }),
      })
      const data = await res.json()
      if (!current()) return
      if (["created", "existing", "reminder", "uncertain", "partial"].includes(data.status)) {
        receipt = data.status === "existing" ? "created" : data.status
        syncTdPushVisibility()
      } else {
        showToast(String(data.error || "Could not create calendar event"), "error")
      }
    } catch {
      if (current()) {
        receipt = "uncertain"
        syncTdPushVisibility()
      }
    } finally {
      if (current()) setBusy(false)
    }
  }, opts)

  // Keep the child editor bound to the task where it was opened.
  const addSubBtn = document.getElementById("td-add-subtask-btn")
  const addSubForm = document.getElementById("td-add-subtask-form")
  const addSubInput = document.getElementById("td-add-subtask-input") as HTMLInputElement | null
  const addSubSubmit = document.querySelector<HTMLButtonElement>("#td-add-subtask-submit")
  const addSubCancel = document.querySelector<HTMLButtonElement>("#td-add-subtask-cancel")
  const full = document.querySelector<HTMLButtonElement>("#td-add-subtask-full-btn")
  let pending: { body: string, key: string } | undefined
  function resetChild() {
    pending = undefined
    if (addSubInput) addSubInput.value = ""
    addSubForm?.classList.add("hidden")
    addSubForm?.classList.remove("flex")
    addSubBtn?.classList.remove("hidden")
  }

  if (addSubBtn && addSubForm && addSubInput && addSubSubmit && addSubCancel) {
    addSubBtn.addEventListener("click", () => {
      addSubForm.classList.remove("hidden")
      addSubForm.classList.add("flex")
      addSubBtn.classList.add("hidden")
      addSubInput.value = ""
      addSubInput.focus()
    }, opts)
    addSubCancel.addEventListener("click", () => {
      resetChild()
      addSubBtn.focus()
    }, opts)
    const submitSubtask = async () => {
      const title = addSubInput.value.trim()
      const currentTaskId = getCurrentTaskId()
      const context = currentTaskApiContext()
      if (!title || !currentTaskId || !context || addSubSubmit.disabled) return
      const payload = {
        title, parent_id: currentTaskId,
        area_id: document.querySelector<HTMLSelectElement>("#td-area")?.value || null,
        project_id: document.querySelector<HTMLSelectElement>("#td-project")?.value || null,
        task_type: defaultChildTaskType(document.querySelector<HTMLSelectElement>("#td-task-type")?.value),
        status: "pending",
      }
      const body = JSON.stringify(payload)
      if (pending?.body !== body) pending = { body, key: browserUuid() }
      const request = pending
      const controls = [addSubInput, addSubSubmit, addSubCancel, full]
      for (const control of controls) if (control) control.disabled = true
      try {
        const child = await taskApi.createTask(payload, signal, context, request.key)
        if (signal?.aborted || request !== pending || currentTaskId !== getCurrentTaskId()) return
        if (!child?.id || child.parent_id !== currentTaskId) throw new Error("Unconfirmed child")
        resetChild()
        openTaskDetail(currentTaskId)
        document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "child-created" } }))
        showToast(`Child item "${title}" created`)
      } catch {
        if (!signal?.aborted && request === pending) showToast("Check the child list before trying again.", "error")
      } finally {
        for (const control of controls) if (control) control.disabled = false
        if (!signal?.aborted && request === pending) addSubInput.focus()
      }
    }
    addSubSubmit.addEventListener("click", submitSubtask, opts)
    full?.addEventListener("click", () => {
      const currentTaskId = getCurrentTaskId()
      if (!currentTaskId || !window.openNewTaskModal) return
      const titleInput = document.getElementById("td-title") as HTMLTextAreaElement | null
      const idEl = document.getElementById("td-id")
      const parentTypeEl = document.getElementById("td-task-type") as HTMLSelectElement | null
      const parentAreaEl = document.getElementById("td-area") as HTMLSelectElement | null
      const parentProjectEl = document.getElementById("td-project") as HTMLSelectElement | null
      const ticketText = idEl?.textContent?.trim() ?? ""
      window.openNewTaskModal("standard_action", {
        title: addSubInput.value.trim(),
        parent: {
          parentId: currentTaskId,
          parentTitle: titleInput?.value.trim() || "Parent item",
          parentTicketKey: ticketText.startsWith("#") ? null : ticketText || null,
          parentType: normalizeEditableTaskType(parentTypeEl?.value),
          areaId: parentAreaEl?.value || null,
          projectId: parentProjectEl?.value || null,
        },
        resumeOriginTaskId: currentTaskId,
      })
    }, opts)
    addSubInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing || e.repeat) return
      e.preventDefault()
      void submitSubtask()
    }, opts)
    addSubForm.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !addSubForm.classList.contains("hidden")) {
        e.preventDefault()
        resetChild()
        addSubBtn.focus()
      }
    }, opts)
  }

  return {
    resetChild,
    loadCalendar,
    refreshReminder,
    addLabelChip,
    getCurrentLabels: () => currentLabels,
    setCurrentLabels: (labels: string[]) => { currentLabels = labels },
  }
}
