/**
 * Framework Wizard Controller — manages the 5-step creation wizard
 *
 * Controls step navigation, field builder, formula preview,
 * badge threshold editing, YAML preview generation, and API submission.
 *
 * @domain strategy
 * @kcs Framework extensibility — wizard-guided custom framework creation
 */

import { pageLifecycle } from "@lib/page-lifecycle"
import { domEl } from "@lib/settings-utils"

/** State for the wizard */
interface WizardField {
  key: string
  label: string
  type: "number" | "select"
  uiType: "slider" | "radio" | "select"
  min: number
  max: number
  weight: number
  helpText: string
}

interface WizardBadge {
  min: number
  label: string
  color: string
}

interface WizardState {
  step: number
  name: string
  id: string
  description: string
  archetype: string
  fields: WizardField[]
  formula: string
  badges: WizardBadge[]
}

const TOTAL_STEPS = 5

let state: WizardState = createDefaultState()

function createDefaultState(): WizardState {
  return {
    step: 1,
    name: "",
    id: "",
    description: "",
    archetype: "formula",
    fields: [],
    formula: "",
    badges: [
      { min: 80, label: "High", color: "danger" },
      { min: 40, label: "Medium", color: "accent" },
      { min: 0, label: "Low", color: "bg-secondary" },
    ],
  }
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .substring(0, 30)
}

// ------------------------------------------------------------------
// DOM helpers
// ------------------------------------------------------------------

function $(selector: string, root: ParentNode = document): HTMLElement | null {
  return root.querySelector(selector)
}

function $$(selector: string, root: ParentNode = document): HTMLElement[] {
  return Array.from(root.querySelectorAll(selector))
}

// ------------------------------------------------------------------
// Step Navigation
// ------------------------------------------------------------------

function showStep(step: number): void {
  state.step = Math.max(1, Math.min(TOTAL_STEPS, step))

  // Update panels
  $$(".fw-wizard-panel").forEach((panel) => {
    const panelStep = Number(panel.dataset.panel)
    if (panelStep === state.step) {
      panel.removeAttribute("hidden")
    } else {
      panel.setAttribute("hidden", "")
    }
  })

  // Update step indicators
  $$(".fw-wizard-step").forEach((stepEl) => {
    const s = Number(stepEl.dataset.step)
    stepEl.classList.toggle("is-active", s === state.step)
    stepEl.classList.toggle("is-complete", s < state.step)
  })

  // Update nav buttons
  const prevBtn = $("#fw-prev-btn") as HTMLButtonElement | null
  const nextBtn = $("#fw-next-btn") as HTMLButtonElement | null
  const saveBtn = $("#fw-save-btn") as HTMLButtonElement | null

  if (prevBtn) prevBtn.disabled = state.step === 1
  if (nextBtn) nextBtn.hidden = state.step === TOTAL_STEPS
  if (saveBtn) saveBtn.hidden = state.step !== TOTAL_STEPS

  // Hide formula step for non-formula archetypes
  const formulaPanel = $("[data-panel='3']")
  if (formulaPanel && state.archetype !== "formula") {
    if (state.step === 3) {
      // Skip ahead or back
      showStep(state.step === 3 ? 4 : 2)
      return
    }
  }

  // Before showing, update step-specific content
  if (state.step === 3) renderFormulaVars()
  if (state.step === 4) renderBadges()
  if (state.step === 5) renderPreview()

  hideErrors()
}

// ------------------------------------------------------------------
// Validation
// ------------------------------------------------------------------

function validateStep(step: number): string[] {
  const errors: string[] = []

  switch (step) {
    case 1:
      if (!state.name.trim()) errors.push("Framework name is required")
      if (!state.id) errors.push("Framework ID is required")
      break
    case 2:
      if (state.fields.length === 0) errors.push("At least one field is required")
      for (const f of state.fields) {
        if (!f.key) errors.push("All fields must have a key")
        if (!f.label) errors.push("All fields must have a label")
      }
      break
    case 3:
      if (state.archetype === "formula" && !state.formula.trim()) {
        errors.push("Formula is required for formula archetypes")
      }
      break
  }

  return errors
}

function showErrors(errors: string[]): void {
  const errEl = $("#fw-wizard-errors")
  if (errEl) {
    errEl.textContent = errors.join(". ")
    errEl.hidden = false
  }
}

function hideErrors(): void {
  const errEl = $("#fw-wizard-errors")
  if (errEl) errEl.hidden = true
}

// ------------------------------------------------------------------
// Step 1: Basics — read from DOM
// ------------------------------------------------------------------

function readBasics(): void {
  const nameInput = $("#fw-name") as HTMLInputElement | null
  const descInput = $("#fw-description") as HTMLInputElement | null
  const archetype = document.querySelector<HTMLInputElement>("input[name='fw-archetype']:checked")

  state.name = nameInput?.value.trim() ?? ""
  state.id = slugify(state.name)
  state.description = descInput?.value.trim() ?? ""
  state.archetype = archetype?.value ?? "formula"

  const idInput = $("#fw-id") as HTMLInputElement | null
  if (idInput) idInput.value = state.id
}

// ------------------------------------------------------------------
// Step 2: Fields
// ------------------------------------------------------------------

function addField(): void {
  readFieldsFromDOM()
  const index = state.fields.length
  state.fields.push({
    key: `field_${index + 1}`,
    label: `Field ${index + 1}`,
    type: "number",
    uiType: "slider",
    min: 0,
    max: 10,
    weight: 1,
    helpText: "",
  })
  renderFields()
}

function editorInput(editor: HTMLElement, name: string) {
  return editor.querySelector<HTMLInputElement | HTMLSelectElement>(`.fw-${name}`)!
}

function readFieldsFromDOM(): void {
  state.fields = $$(".fw-field-editor").map(editor => {
    const value = (name: string) => editorInput(editor, "field-" + name).value
    return {
      key: value("key"),
      label: value("label"),
      type: value("type") as WizardField["type"],
      uiType: value("uitype") as WizardField["uiType"],
      min: Number(value("min")) || 0,
      max: Number(value("max") || 10),
      weight: Number(value("weight") || 1),
      helpText: value("help"),
    }
  })
}

function renderEditors(kind: "field" | "badge", rows: (WizardField | WizardBadge)[]): void {
  const list = $(`#fw-${kind}s-list`)
  const template = $(`#fw-${kind}-template`) as HTMLTemplateElement | null
  if (!list || !template) return
  list.replaceChildren()
  rows.forEach((value, index) => {
    const clone = template.content.cloneNode(true) as DocumentFragment
    const editor = $(`.fw-${kind}-editor`, clone)!
    editor.dataset[kind + "Index"] = String(index)
    const input = (name: string) => editorInput(editor, `${kind}-${name}`)
    for (const [field, content] of Object.entries(value)) {
      const name = field === "helpText" ? "help" : field.toLowerCase()
      input(name).value = String(content)
    }
    pageLifecycle.on($(`.fw-${kind}-remove`, editor)!, "click", () => {
      editor.remove()
      syncCurrentStep()
      const current = kind === "field" ? state.fields : state.badges
      renderEditors(kind, current)
    })
    if (kind === "field") {
      const label = input("label")
      pageLifecycle.on(label, "input", () => {
        input("key").value = slugify(label.value).replace(/-/g, "_")
      })
    }
    list.append(clone)
  })
}

function renderFields(): void {
  renderEditors("field", state.fields)
}

// ------------------------------------------------------------------
// Step 3: Formula
// ------------------------------------------------------------------

function readFormula(): void {
  const formulaInput = $("#fw-formula") as HTMLInputElement | null
  state.formula = formulaInput?.value.trim() ?? ""
}

function renderFormulaVars(): void {
  const keys = state.fields.map(field => field.key).filter(Boolean)
  const list = $("#fw-key-list")
  if (!list) return
  list.replaceChildren(...keys.map(key => domEl("code", "settings-text-xs bg-bg-secondary rounded px-1.5 py-0.5", key)))
  if (!keys.length) list.textContent = "No fields defined yet. Go back to Step 2 to add fields."
}

// ------------------------------------------------------------------
// Step 4: Badges
// ------------------------------------------------------------------

function addBadge(): void {
  readBadgesFromDOM()
  state.badges.push({ min: 0, label: "New Tier", color: "bg-secondary" })
  renderBadges()
}

function readBadgesFromDOM(): void {
  state.badges = $$(".fw-badge-editor").map(editor => ({
    min: Number(editorInput(editor, "badge-min").value) || 0,
    label: editorInput(editor, "badge-label").value,
    color: editorInput(editor, "badge-color").value || "bg-secondary",
  }))
}

function renderBadges(): void {
  renderEditors("badge", state.badges)
}

// Step 5: Preview
function renderPreview(): void {
  if (!$("#fw-preview-card")) return
  const part = (name: string) => $("#fw-preview-" + name)!
  part("name").textContent = state.name || "Untitled"
  part("type").textContent = state.archetype
  part("description").textContent = state.description
  part("description").hidden = !state.description
  part("formula span").textContent = state.formula
  part("formula").hidden = !state.formula
  part("count").textContent = String(state.fields.length)
  part("fields").replaceChildren(...state.fields.map(field => {
    const row = domEl("div", "flex justify-between items-center py-1 settings-text-sm")
    const range = field.type === "number" ? ` [${field.min}–${field.max}]` : ""
    row.append(domEl("strong", "", field.label), domEl("span", "text-muted", `${field.type} (${field.uiType})${range}`))
    return row
  }))
  const badges = part("badges")
  badges.replaceChildren(...state.badges.map(badge => {
    const chip = domEl("span", "inline-block py-0.5 px-2 rounded-full settings-hint--sm", `${badge.label} (≥${badge.min})`)
    chip.style.background = `var(--${badge.color.replace(/[^a-zA-Z0-9_-]/g, "")})`
    chip.style.color = "var(--bg-primary)"
    return chip
  }))
  if (!state.badges.length) badges.append(domEl("span", "text-muted settings-text-xs", "No badges defined"))
  const yamlEl = $("#fw-yaml-output")
  if (yamlEl) yamlEl.textContent = generateYaml()
}

function generateYaml(): string {
  const lines: string[] = [
    `name: ${state.name}`,
    `version: 1.0.0`,
    `archetype: ${state.archetype}`,
  ]

  if (state.description) {
    lines.push(`description: "${state.description}"`)
  }

  if (state.formula) {
    lines.push(`formula: "${state.formula}"`)
  }

  lines.push("badge_thresholds:")
  for (const b of state.badges) {
    lines.push(`  - min: ${b.min}`)
    lines.push(`    label: "${b.label}"`)
    lines.push(`    color: "${b.color}"`)
  }

  lines.push("fields:")
  for (const f of state.fields) {
    lines.push(`  - key: ${f.key}`)
    lines.push(`    label: ${f.label}`)
    lines.push(`    type: ${f.type}`)
    lines.push(`    ui_type: ${f.uiType}`)
    if (f.type === "number") {
      lines.push(`    min: ${f.min}`)
      lines.push(`    max: ${f.max}`)
    }
    lines.push(`    weight: ${f.weight}`)
    if (f.helpText) {
      lines.push(`    help_text: "${f.helpText}"`)
    }
  }

  return lines.join("\n")
}

// ------------------------------------------------------------------
// API Submission
// ------------------------------------------------------------------

async function saveFramework(): Promise<boolean> {
  readFieldsFromDOM()
  readBadgesFromDOM()

  const payload = {
    id: state.id,
    name: state.name,
    version: "1.0.0",
    archetype: state.archetype,
    source: "user",
    description: state.description || undefined,
    formula: state.formula || undefined,
    fields: state.fields.map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      uiType: f.uiType,
      weight: f.weight,
      min: f.type === "number" ? f.min : undefined,
      max: f.type === "number" ? f.max : undefined,
      helpText: f.helpText || "",
    })),
    badgeThresholds: state.badges.map((b) => ({
      min: b.min,
      label: b.label,
      color: b.color,
    })),
  }

  try {
    const signal = pageLifecycle.signal
    const res = await fetch("/api/frameworks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    })

    const data = await res.json()

    signal.throwIfAborted()
    if (!res.ok || data?.ok !== true) {
      const msg = data.errors?.join(". ") || data.message || "Failed to create framework"
      showErrors([msg])
      return false
    }

    return true
  } catch (err) {
    showErrors([`Network error: ${err}`])
    return false
  }
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

export function openWizard(): void {
  state = createDefaultState()
  const dialog = document.getElementById("framework-wizard-dialog") as HTMLDialogElement | null
  if (!dialog) return

  // Reset form fields
  const nameInput = $("#fw-name") as HTMLInputElement | null
  const idInput = $("#fw-id") as HTMLInputElement | null
  const descInput = $("#fw-description") as HTMLInputElement | null
  const formulaInput = $("#fw-formula") as HTMLInputElement | null

  if (nameInput) nameInput.value = ""
  if (idInput) idInput.value = ""
  if (descInput) descInput.value = ""
  if (formulaInput) formulaInput.value = ""

  // Reset archetype
  const formulaRadio = document.querySelector<HTMLInputElement>("input[name='fw-archetype'][value='formula']")
  if (formulaRadio) formulaRadio.checked = true

  renderFields()
  showStep(1)
  dialog.showModal()
}

export function closeWizard(): void {
  const dialog = document.getElementById("framework-wizard-dialog") as HTMLDialogElement | null
  dialog?.close()
}

export function initFrameworkWizard(
  onCreated?: () => void,
  mutate: (action: () => Promise<boolean>) => Promise<boolean> = (action) => action(),
): void {
  const dialog = document.getElementById("framework-wizard-dialog") as HTMLDialogElement | null
  if (!dialog) return

  // Close buttons
  $$("[data-action='close']", dialog).forEach((el) => {
    pageLifecycle.on(el, "click", closeWizard)
  })

  // Step nav buttons
  $$(".fw-wizard-step", dialog).forEach((stepBtn) => {
    pageLifecycle.on(stepBtn, "click", () => {
      const targetStep = Number(stepBtn.dataset.step)
      if (targetStep < state.step) {
        // Allow going back
        syncCurrentStep()
        showStep(targetStep)
      }
    })
  })

  // Name → ID auto-generation
  const nameInput = $("#fw-name") as HTMLInputElement | null
  const idInput = $("#fw-id") as HTMLInputElement | null
  if (nameInput && idInput) {
    pageLifecycle.on(nameInput, "input", () => {
      state.name = nameInput.value.trim()
      state.id = slugify(state.name)
      idInput.value = state.id
    })
  }

  // Archetype change
  $$("input[name='fw-archetype']").forEach((radio) => {
    pageLifecycle.on(radio, "change", () => {
      state.archetype = (radio as HTMLInputElement).value
    })
  })

  // Add field
  const addFieldBtn = $("#fw-add-field")
  if (addFieldBtn) pageLifecycle.on(addFieldBtn, "click", addField)

  // Add badge
  const addBadgeBtn = $("#fw-add-badge")
  if (addBadgeBtn) pageLifecycle.on(addBadgeBtn, "click", addBadge)

  // Next
  const nextBtn = $("#fw-next-btn")
  if (nextBtn) {
    pageLifecycle.on(nextBtn, "click", () => {
      syncCurrentStep()
      const errors = validateStep(state.step)
      if (errors.length > 0) {
        showErrors(errors)
        return
      }
      let nextStep = state.step + 1
      // Skip formula step for non-formula archetypes
      if (nextStep === 3 && state.archetype !== "formula") {
        nextStep = 4
      }
      showStep(nextStep)
    })
  }

  // Previous
  const prevBtn = $("#fw-prev-btn")
  if (prevBtn) {
    pageLifecycle.on(prevBtn, "click", () => {
      syncCurrentStep()
      let prevStep = state.step - 1
      // Skip formula step for non-formula archetypes
      if (prevStep === 3 && state.archetype !== "formula") {
        prevStep = 2
      }
      showStep(prevStep)
    })
  }

  // Save
  const saveBtn = $("#fw-save-btn")
  if (saveBtn) {
    pageLifecycle.on(saveBtn, "click", async () => {
      saveBtn.setAttribute("disabled", "")
      saveBtn.textContent = "Saving…"

      let success = false
      try { success = await mutate(saveFramework) } catch (error) { showErrors([`Could not save framework: ${error}`]) }
      if (success) {
        closeWizard()
        onCreated?.()
      }

      saveBtn.removeAttribute("disabled")
      saveBtn.textContent = "Save Framework"
    })
  }

  // Close on escape
  pageLifecycle.on(dialog, "cancel", (e) => {
    e.preventDefault()
    closeWizard()
  })
}

/** Sync current step's DOM values into state */
function syncCurrentStep(): void {
  switch (state.step) {
    case 1:
      readBasics()
      break
    case 2:
      readFieldsFromDOM()
      break
    case 3:
      readFormula()
      break
    case 4:
      readBadgesFromDOM()
      break
  }
}
