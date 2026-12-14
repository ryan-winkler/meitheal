/**
 * Data & export settings controller.
 *
 * Handles JSON export, SQLite download, settings import,
 * custom fields CRUD, and framework mapping.
 */
import { exportLocalDataAsJson } from "@domains/offline/export-service"
import { confirmDialog } from "@lib/confirm-dialog"
import { pageLifecycle } from "@lib/page-lifecycle"
import { settingsStore } from "@lib/settings-store"
import { exportFilename } from "@lib/export-filename"
import { showToast } from "@lib/toast"
import { currentTaskApiContext, taskApiHeaders } from "@lib/task-api"
import {
  fetchBoardCustomFieldDefs,
  normalizeCustomFieldDefs,
  updateBoardCustomFieldDefs,
  type CustomFieldDef,
} from "@lib/custom-field-defs"
import { flushRulesSave, withConfigurationMutation, withRulesReplacement } from "@lib/settings-rules-controller"
import { byId, domEl, downloadBlob, log } from "@lib/settings-utils"

type CustomField = CustomFieldDef

async function fetchBoardCustomFields(signal: AbortSignal): Promise<CustomField[]> {
  const ctx = currentTaskApiContext()
  return fetchBoardCustomFieldDefs({
    signal,
    ...(ctx ? { headers: taskApiHeaders(ctx) } : {}),
  })
}

function updateCustomFields(update: (fields: CustomField[]) => CustomField[]): Promise<void> {
  const signal = pageLifecycle.signal
  const ctx = currentTaskApiContext()
  return updateBoardCustomFieldDefs(update, {
    signal,
    ...(ctx ? { headers: taskApiHeaders(ctx) } : {}),
  }).then(() => undefined)
}

function customFieldEditor() {
  const template = byId<HTMLTemplateElement>("custom-field-template")!
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement
  return {
    row,
    nameInput: row.querySelector("input")!,
    typeSelect: row.querySelector("select")!,
    optionsInput: row.querySelector<HTMLInputElement>(".cf-options-input")!,
    saveButton: row.querySelector<HTMLButtonElement>(".custom-field-save")!,
    removeBtn: row.querySelector<HTMLButtonElement>(".btn-ghost")!,
  }
}

function renderCustomFieldRows(fields: CustomField[]): void {
  const list = byId("custom-fields-list")
  if (!list) return
  list.querySelectorAll('[data-cf-saved-row="true"]').forEach(el => el.remove())
  for (const field of fields) {
    const { row, nameInput, typeSelect, optionsInput, saveButton, removeBtn } = customFieldEditor()
    row.dataset.cfSavedRow = "true"
    nameInput.value = field.name
    nameInput.disabled = true
    typeSelect.value = field.type
    typeSelect.disabled = true
    typeSelect.setAttribute("aria-label", `${field.name} field type`)
    optionsInput.remove()
    saveButton.replaceWith(domEl("span", "text-muted settings-text-xs", "Saved"))
    removeBtn.title = "Remove field definition (data on existing tasks is preserved)"
    removeBtn.setAttribute("aria-label", `Remove ${field.name}`)
    pageLifecycle.on(removeBtn, "click", async () => {
      removeBtn.disabled = true
      try {
        await updateCustomFields((existing) => existing.filter((item) => item.name !== field.name))
        row.remove()
        showToast("settings.field_removed")
      } catch {
        showToast("common.failed_delete", "error")
        removeBtn.disabled = false
      }
    })
    list.appendChild(row)
  }
}

export function initDataSettings(): void {
  // JSON export
  const exportJsonBtn = byId("export-json-btn")
  if (exportJsonBtn) {
    pageLifecycle.on(exportJsonBtn, "click", async (e) => {
    e.preventDefault()
    try {
      await exportLocalDataAsJson()
      showToast("settings.export_success")
    } catch (err) {
      log.error("Failed to export JSON", err)
      showToast("settings.export_failed", "error")
    }
    })
  }

  const exportSettings = byId("export-settings-btn")
  if (exportSettings) pageLifecycle.on(exportSettings, "click", async event => {
    event.preventDefault()
    if (exportSettings.getAttribute("aria-busy") === "true") return
    exportSettings.setAttribute("aria-busy", "true")
    const signal = pageLifecycle.signal
    try {
      await flushRulesSave()
      await withConfigurationMutation(async () => {
        const response = await fetch("/api/export/settings.json", { signal, cache: "no-store" })
        const payload = await response.json()
        if (!response.ok || !payload || payload._version !== 2 || !Array.isArray(payload.rules) || !Array.isArray(payload.frameworkOverrides)) throw new Error("Settings export failed")
        downloadBlob(JSON.stringify(payload, null, 2), "application/json", exportFilename("Settings", "json"), true)
      })
      showToast("settings.export_success")
    } catch { showToast("settings.export_failed", "error") }
    finally { exportSettings.removeAttribute("aria-busy") }
  })

  // Raw DB download with confirmation dialog
  const exportDbBtn = byId("export-db-btn")
  const exportDbForm = byId<HTMLFormElement>("export-db-form")
  if (exportDbBtn && exportDbForm) {
    pageLifecycle.on(exportDbBtn, "click", async () => {
      const signal = pageLifecycle.signal
      const confirmed = await confirmDialog({
        message: "This database file contains private household data and local feedback. Store it privately.",
        title: "Download Database",
        confirmText: "Download",
        variant: "warning",
        signal,
      })
      if (confirmed && !signal.aborted) exportDbForm.submit()
    })
  }

  // Import Config Binding
  const importInput = byId<HTMLInputElement>("import-settings-input")
  if (importInput) {
    pageLifecycle.on(importInput, "change", async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) return

      const signal = pageLifecycle.signal
      try {
        if (file.size > 204800) throw new Error("Settings import exceeds 200 KiB")
        const text = await file.text()
        const payload = JSON.parse(text)
        await withRulesReplacement(async () => {
        const response = await fetch(
          "/api/import/settings",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: pageLifecycle.signal,
          },
        )
        const result = await response.json()
        if (!response.ok || result.success !== true) {
          throw new Error(result.error || "Settings import failed")
        }
        showToast("settings.import_success")
        settingsStore.invalidate()
        // Full reload required — imported settings replace everything (theme, locale, integrations)
        setTimeout(() => {
          if (signal.aborted) return
          window.location.reload()
        }, 1500)
        })
      } catch (error) {
        log.error("Failed to import settings", error)
        showToast("settings.import_failed", "error")
      }
    })
  }

  // Restore custom fields via board-scoped API, falling back to loaded settings payload
  const cfList = byId("custom-fields-list")
  if (cfList) {
    void fetchBoardCustomFields(pageLifecycle.signal)
      .then((fields) => {
        if (!pageLifecycle.signal.aborted) renderCustomFieldRows(fields)
      })
      .catch(() => { /* fallback handled by restoreDataSettings */ })
  }

  // Add custom field
  const addFieldBtn = byId("add-custom-field")
  if (addFieldBtn) pageLifecycle.on(addFieldBtn, "click", () => {
    const list = byId("custom-fields-list")
    if (!list) return
    const { row, nameInput, typeSelect, optionsInput, saveButton, removeBtn } = customFieldEditor()
    list.append(row)
    pageLifecycle.on(removeBtn, "click", () => row.remove())
    pageLifecycle.on(typeSelect, "change", () => {
      optionsInput.style.display = typeSelect.value === "select" ? "block" : "none"
    })
    nameInput.focus()
    pageLifecycle.on(saveButton, "click", async () => {
      if (saveButton.disabled) return
      const name = nameInput.value.trim()
      const type = typeSelect.value || "text"
      if (!name) return nameInput.focus()

      const fieldDef: CustomField = { name, type }
      if (type === "select" && optionsInput.value.trim()) {
        fieldDef.options = [...new Set(optionsInput.value.split(",").map(value => value.trim()).filter(Boolean))]
      }

      saveButton.disabled = true
      try {
        await updateCustomFields(fields => [...fields, fieldDef])
        nameInput.disabled = typeSelect.disabled = optionsInput.disabled = true
        saveButton.textContent = "✓ Saved"
        saveButton.style.color = "var(--success)"
        showToast("settings.custom_field_saved")
      } catch {
        saveButton.disabled = false
        showToast("settings.failed_save_field", "error")
      }
    })
  })
}


/** Restore data/export-related settings from loaded settings object */
export function restoreDataSettings(settings: Record<string, unknown>): void {
  try {
    const list = byId("custom-fields-list")
    if (list && settings.custom_fields && list.querySelector('[data-cf-saved-row="true"]') === null) {
      const fields = normalizeCustomFieldDefs(settings.custom_fields)
      if (fields.length > 0) renderCustomFieldRows(fields)
    }
  } catch {
    /* skip */
  }
}
