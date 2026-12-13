/**
 * modal-labels-subtasks.ts — Labels chips + inline subtask creation
 *
 * @domain tasks
 * @kcs Extracted from task-modal-controller.ts for decomposition.
 *      Labels: chip rendering + Enter-to-add with dedup.
 *      Subtasks: inline form with type inference from parent.
 */

import { browserUuid } from "@lib/browser-uuid"
import { taskApi } from "@lib/task-api-client"
import { currentTaskApiContext, taskApiHeaders } from "@lib/task-api"
import { defaultChildTaskType, normalizeEditableTaskType } from "@lib/task-editor-fields"
import { CUSTOM_RECURRENCE_SENTINEL, enhanceRecurrenceSelect } from "@lib/recurrence-picker"
import { describeRule } from "@domains/tasks/recurrence"
import { shouldShowManualCalendarPush } from "@lib/calendar-push-policy"
import { showToast } from "@lib/toast"

export interface LabelsSubtasksDeps {
  saveTD: (field: string, value: unknown) => Promise<unknown>
  getCurrentTaskId: () => string | null
  openTaskDetail: (id: string) => void
  signal?: AbortSignal
}

/**
 * Initialise labels chip bar + inline subtask creation form.
 */
export function initLabelsAndSubtasks({ saveTD, getCurrentTaskId, openTaskDetail, signal }: LabelsSubtasksDeps): {
  resetChild: () => void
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
    }, opts)

  // Google Calendar recurrence picker + save on change
  const tdRecurrenceSelect = document.getElementById("td-recurrence") as HTMLSelectElement | null
  if (tdRecurrenceSelect) {
    enhanceRecurrenceSelect(tdRecurrenceSelect, {
      allowNone: true,
      noneLabel: "Does not repeat",
      getAnchorDate: () =>
        (document.getElementById("td-due-date") as HTMLInputElement | null)?.value ||
        (document.getElementById("td-start-date") as HTMLInputElement | null)?.value ||
        new Date(),
      signal,
    })
    tdRecurrenceSelect.addEventListener("change", (e) => {
      const val = (e.target as HTMLSelectElement).value || null
      if (val === CUSTOM_RECURRENCE_SENTINEL) return
      saveTD("recurrence_rule", val)
      const descEl = document.getElementById("td-recurrence-desc")
      if (descEl) {
        descEl.textContent = val ? describeRule(val) : ""
      }
    }, opts)
  }

  // Manual "Push to Calendar" action + smart policy visibility
  const pushCalendarBtn = document.getElementById("td-push-calendar-btn") as HTMLButtonElement | null
  const pushCalendarRow = pushCalendarBtn?.closest<HTMLElement>('[data-layout-item="calendar-push"]') ?? null
  const syncTdPushVisibility = () => {
    const visible = shouldShowManualCalendarPush(window.mSettings)
    if (pushCalendarRow) pushCalendarRow.hidden = !visible
  }
  syncTdPushVisibility()
  window.addEventListener("meitheal:calendar-push-policy-changed", syncTdPushVisibility, opts)
  if (pushCalendarBtn) {
    pushCalendarBtn.addEventListener("click", async () => {
      const currentTaskId = getCurrentTaskId()
      if (!currentTaskId) return
      pushCalendarBtn.disabled = true
      const labelEl = pushCalendarBtn.querySelector("span")
      const prevLabel = labelEl?.textContent ?? "Push to Calendar"
      if (labelEl) labelEl.textContent = "Pushing…"
      try {
        const ctx = currentTaskApiContext()
        const res = await fetch("/api/integrations/calendar/push", {
          method: "POST",
          headers: ctx
            ? taskApiHeaders(ctx, { "content-type": "application/json" })
            : { "content-type": "application/json" },
          signal,
          body: JSON.stringify({ task_id: currentTaskId }),
        })
        const data = await res.json().catch(() => ({}))
        if (res.ok) {
          const count = Number(data.pushed ?? 1)
          showToast(
            count > 1 ? `Pushed to ${count} calendars` : "Pushed to calendar",
            "success",
          )
        } else {
          showToast(String(data.error || "Could not push task to calendar"), "error")
        }
      } catch {
        if (!signal?.aborted) {
          showToast("Network error pushing task to calendar", "error")
        }
      } finally {
        if (!signal?.aborted) {
          pushCalendarBtn.disabled = false
          if (labelEl) labelEl.textContent = prevLabel
        }
      }
    }, opts)
  }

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
    addLabelChip,
    getCurrentLabels: () => currentLabels,
    setCurrentLabels: (labels: string[]) => { currentLabels = labels },
  }
}
