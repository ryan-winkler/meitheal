import Sortable from "sortablejs"
import { browserUuid } from "@lib/browser-uuid"
import { createChecklistItem } from "@lib/checklist-items"
import { byId, domEl } from "@lib/dom-helpers"
import { notifyInactivityTaskChanged } from "@lib/inactivity-client"
import {
  SHOPPING_UNITS,
  clampShoppingQty,
  defaultShoppingCategories,
  formatShoppingItemSummary,
  loadShoppingCategories,
  normalizeShoppingUnit,
  type ShoppingCategoryOption,
} from "@lib/shopping-items"
import { currentTaskApiContext, taskApiHeaders } from "@lib/task-api"
import { defaultChildTaskType } from "@lib/task-editor-fields"
import { formatTicketKey, parseTicketKey } from "@lib/ticket-key"
import { showToast } from "@lib/toast"
import { createSpriteIconElement, type IconName } from "../../generated/icon-registry"

type Item = { id?: string; text: string; done: boolean }
export type ModalShoppingItem = { name: string; qty: number | string; unit: string; category: string; checked: boolean }
type ShoppingMeta = { name?: string; qty: number; unit: string; category: string }

function checklistButton(className: string, icon: IconName, label: string, size: number, title?: string) {
  const button = domEl("button")
  button.type = "button"
  button.className = className
  button.setAttribute("aria-label", label)
  if (title) button.title = title
  button.append(createSpriteIconElement(icon, { size }))
  return button
}

function normalizeCategoryValue(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw.trim().toLowerCase().slice(0, 48)
}

const pendingChecklistSaves = new Map<string, Promise<boolean>>()

export function pendingChecklistSave(taskId: string): Promise<boolean> | undefined {
  const ticketKey = formatTicketKey(parseTicketKey(taskId))
  return pendingChecklistSaves.get(taskId) ?? (ticketKey ? pendingChecklistSaves.get(ticketKey) : undefined)
}

function parseChecklist(raw: string | null): Item[] | null {
  if (raw === null) return []
  const trimmed = raw.trim()
  if (!trimmed) return []
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) return null
    const items: Item[] = []
    for (const item of parsed) {
      if (typeof item === "string") {
        items.push({ text: item, done: false })
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>
        const text = typeof rec.text === "string" ? rec.text : typeof rec.title === "string" ? rec.title : null
        if (text === null) return null
        const done = typeof rec.done === "boolean"
          ? rec.done
          : typeof rec.checked === "boolean"
            ? rec.checked
            : typeof rec.completed === "boolean"
              ? rec.completed
              : false
        items.push({
          ...(typeof rec.id === "string" && rec.id ? { id: rec.id } : {}),
          text,
          done,
        })
      } else {
        return null
      }
    }
    return items
  } catch {
    return null
  }
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function indexed(items: Item[]): Map<string, Item> | null {
  const result = new Map<string, Item>()
  for (const item of items) {
    if (typeof item.id !== "string" || !item.id || result.has(item.id)) return null
    result.set(item.id, item)
  }
  return result
}

function rebaseChecklist(before: Item[], proposed: Item[], latest: Item[]): Item[] | null {
  if (equal(proposed, latest)) return latest

  if (before.every((item, index) => equal(item, proposed[index]))) {
    const additions = proposed.slice(before.length)
    if (!indexed(additions)) return null
    const appended = []
    for (const item of additions) {
      const matches = latest.filter(current => current.id === item.id)
      if (matches.length > 1 || (matches.length === 1 && !equal(matches[0], item))) return null
      if (!matches.length) appended.push(item)
    }
    return [...latest, ...appended]
  }

  const original = indexed(before)
  const draft = indexed(proposed)
  const current = indexed(latest)
  if (!original || !draft || !current) return null
  for (const [id, item] of original) {
    const desired = draft.get(id)
    if (equal(item, desired) || equal(current.get(id), desired)) continue
    if (!equal(current.get(id), item)) return null
    if (desired) current.set(id, desired)
    else current.delete(id)
  }
  for (const [id, item] of draft) {
    if (original.has(id)) continue
    if (current.has(id) && !equal(current.get(id), item)) return null
    current.set(id, item)
  }
  return [...current.values()]
}

type ShoppingInputItem = {
  name?: unknown
  qty?: unknown
  quantity?: unknown
  unit?: unknown
  category?: unknown
  checked?: unknown
}

export function showTaskChecklist(
  taskId: string,
  rawChecklist: unknown,
  signal: AbortSignal,
  write: (send: (version: number | null) => Promise<Response>) => Promise<Response>,
  ticketKey?: string,
  options?: {
    canCreate: boolean
    canEdit: boolean
    canComplete: boolean
    taskKind?: string | null | undefined
    shoppingItems?: ShoppingInputItem[] | null | undefined
    onShoppingItemsChange?: (items: ModalShoppingItem[]) => void
    buildShoppingCustomFields?: (items: ModalShoppingItem[]) => string
  },
) {
  const container = byId("td-checklists")
  const add = byId<HTMLButtonElement>("td-add-checklist-item")
  const uncheckAll = byId<HTMLButtonElement>("td-checklist-uncheck-all")
  const progress = byId("td-checklist-progress")
  const done = byId("td-checklist-done")
  const total = byId("td-checklist-total")
  const bar = byId("td-checklist-progress-bar")
  const message = byId("td-checklist-message")
  const recover = byId<HTMLButtonElement>("td-checklist-recover")
  const recoveredDraft = byId<HTMLDetailsElement>("td-checklist-draft")
  const draftRows = recoveredDraft?.querySelector("ol")
  if (!container || !add || !progress || !done || !total || !bar || !message ||
      !recover || !recoveredDraft || !draftRows) return

  const path = "/api/tasks/" + encodeURIComponent(taskId)
  let savedRaw = rawChecklist === null || typeof rawChecklist === "string"
    ? rawChecklist
    : JSON.stringify(rawChecklist ?? [])
  const loaded = parseChecklist(savedRaw)
  let saved = loaded ?? []
  let items = saved.slice()
  const draftIds = new Set<string>()
  const persistedItems = () => items.filter(item => !item.id || !draftIds.has(item.id) || item.text.trim())
  const isShopping = options?.taskKind === "shopping_item"
  let shoppingCategories: ShoppingCategoryOption[] = defaultShoppingCategories()
  const metaByItem = new WeakMap<Item, ShoppingMeta>()
  const metaById = new Map<string, ShoppingMeta>()
  const setItemMeta = (item: Item, meta: ShoppingMeta) => {
    metaByItem.set(item, meta)
    if (item.id) metaById.set(item.id, meta)
  }
  const getItemMeta = (item: Item): ShoppingMeta | undefined =>
    metaByItem.get(item) ?? (item.id ? metaById.get(item.id) : undefined)
  const shoppingName = (item: Item): string =>
    getItemMeta(item)?.name ?? item.text.replace(/^\d+\s*[×x]\s+/i, "").trim()

  const reconcileShoppingMeta = (targetItems: Item[], rawList?: ShoppingInputItem[] | null) => {
    if (!isShopping) return
    const entries = Array.isArray(rawList) ? rawList : []
    const used = new Set<number>()
    const matchedIndices = targetItems.map(() => -1)
    const matchesText = (entry: ShoppingInputItem, value: string) => {
      if (typeof entry.name !== "string") return false
      return entry.name.trim().toLowerCase() === value ||
        formatShoppingItemSummary({
          name: entry.name, qty: clampShoppingQty(entry.qty ?? entry.quantity), unit: normalizeShoppingUnit(entry.unit),
        }).toLowerCase() === value
    }
    const prevByName = new Map<string, ShoppingMeta[]>()
    for (const prev of items) {
      const existing = getItemMeta(prev)
      if (!existing) continue
      const key = prev.text.trim().toLowerCase()
      const bucket = prevByName.get(key)
      if (bucket) bucket.push(existing)
      else prevByName.set(key, [existing])
    }
    targetItems.forEach((item, index) => {
      const nameKey = item.text.trim().toLowerCase()
      const sameIdx = entries[index]
      if (sameIdx && !used.has(index) && matchesText(sameIdx, nameKey)) {
        used.add(index)
        matchedIndices[index] = index
      }
    })
    targetItems.forEach((item, index) => {
      if (matchedIndices[index]! >= 0) return
      const nameKey = item.text.trim().toLowerCase()
      const byName = entries.findIndex((entry, idx) =>
        !used.has(idx) && matchesText(entry, nameKey),
      )
      if (byName >= 0) {
        used.add(byName)
        matchedIndices[index] = byName
      }
    })
    targetItems.forEach((item, index) => {
      let matchedIndex = matchedIndices[index]!
      if (matchedIndex < 0 && entries[index] && !used.has(index)) {
        used.add(index)
        matchedIndex = index
      }
      const nameKey = item.text.trim().toLowerCase()
      const entry = entries[matchedIndex]
      const nextMeta: ShoppingMeta = entry
        ? {
            ...(typeof entry.name === "string" ? { name: entry.name.trim() } : {}),
            qty: clampShoppingQty(entry.qty ?? entry.quantity),
            unit: normalizeShoppingUnit(entry.unit),
            category: normalizeCategoryValue(entry.category),
          }
        : getItemMeta(item) ?? prevByName.get(nameKey)?.shift() ?? { qty: 1, unit: "pcs", category: "" }
      setItemMeta(item, { ...nextMeta })
    })
  }
  reconcileShoppingMeta(items, options?.shoppingItems)

  const buildShoppingItems = (): ModalShoppingItem[] => persistedItems().map(item => {
    const meta = getItemMeta(item) ?? { qty: 1, unit: "pcs", category: "" }
    return {
      name: shoppingName(item) || "Item",
      qty: meta.qty,
      unit: meta.unit || "pcs",
      category: meta.category,
      checked: Boolean(item.done),
    }
  })
  const emitShoppingChange = () => {
    if (!isShopping || !options?.onShoppingItemsChange) return
    options.onShoppingItemsChange(buildShoppingItems())
  }
  let problem: "retry" | "conflict" | null = null
  let conversion: { body: string, key: string } | undefined
  let textEditPending = false
  let rendering = false

  const editable = options?.canEdit !== false
  container.inert = false
  add.hidden = !editable
  add.disabled = loaded === null
  if (uncheckAll) uncheckAll.disabled = !editable
  recover.disabled = false
  recover.hidden = true
  recoveredDraft.hidden = true
  recoveredDraft.open = false
  draftRows.replaceChildren()
  message.textContent = add.disabled ? "This checklist could not be loaded." : ""

  container.classList.toggle("td-keep-list", !isShopping)
  container.classList.toggle("td-shop-list", isShopping)

  const refreshCategorySelects = () => {
    container.querySelectorAll<HTMLSelectElement>(".td-shop-cat").forEach((sel) => {
      const current = sel.value
      sel.replaceChildren(new Option("Uncategorized", ""))
      for (const cat of shoppingCategories) {
        sel.append(new Option(cat.label, cat.slug))
      }
      if (current && !shoppingCategories.some((c) => c.slug === current)) {
        sel.append(new Option(current, current))
      }
      sel.value = current
    })
  }

  if (isShopping) {
    void loadShoppingCategories(signal).then((cats) => {
      if (signal.aborted) return
      shoppingCategories = cats
      refreshCategorySelects()
    })
    window.addEventListener("meitheal:shopping-categories-changed", () => {
      void loadShoppingCategories(signal).then((cats) => {
        if (signal.aborted) return
        shoppingCategories = cats
        refreshCategorySelects()
      })
    }, { signal })
  }

  const sortable = Sortable.create(container, {
    disabled: !editable,
    handle: ".td-cl-drag",
    animation: 160,
    easing: "cubic-bezier(0.23, 1, 0.32, 1)",
    forceFallback: true,
    fallbackOnBody: true,
    fallbackTolerance: 3,
    touchStartThreshold: 4,
    swapThreshold: 0.65,
    preventOnFilter: false,
    ghostClass: "nt-sortable-ghost",
    chosenClass: "nt-sortable-chosen",
    fallbackClass: "nt-sortable-fallback",
    onEnd: (evt) => {
      if (evt.oldIndex === undefined || evt.newIndex === undefined || evt.oldIndex === evt.newIndex) return
      const [moved] = items.splice(evt.oldIndex, 1)
      if (!moved) return
      items.splice(evt.newIndex, 0, moved)
      render()
      if (isShopping) emitShoppingChange()
      void save()
    },
  })
  signal.addEventListener("abort", () => sortable.destroy(), { once: true })

  function updateProgress() {
    const count = items.filter(item => item.done).length
    progress!.style.display = items.length ? "flex" : "none"
    done!.textContent = String(count)
    total!.textContent = String(items.length)
    bar!.style.width = items.length ? (count * 100 / items.length) + "%" : "0%"
    if (uncheckAll) uncheckAll.hidden = !editable || count === 0
  }

  const updateItemAt = (index: number, patch: Partial<Item>) => {
    const current = items[index]
    if (!current) return null
    const nextItem = { ...current, ...patch }
    const meta = getItemMeta(current)
    if (meta) setItemMeta(nextItem, patch.text === undefined ? meta : { ...meta, name: patch.text })
    items[index] = nextItem
    return nextItem
  }

  const render = (focus?: { index: number; selector: string; scrollIntoView?: boolean; highlight?: boolean }) => {
    if (signal.aborted) return
    rendering = true
    const subtitleEl = byId("td-checklist-subtitle")
    if (subtitleEl) {
      subtitleEl.textContent = isShopping
        ? "Items on this shopping list — drag the grip handle to sort by aisle."
        : "Lightweight steps inside this task"
    }
    const rows = items.map((item, index) => {
      const displayName = isShopping ? shoppingName(item) : item.text
      const itemName = displayName || `item ${index + 1}`
      const row = domEl("div")
      row.className = isShopping
        ? `td-cl-row td-shop-row group${item.done ? " is-checked" : ""}`
        : `td-cl-row td-keep-row group${item.done ? " is-checked" : ""}`
      row.dataset.checklistRow = String(index)

      const dragHandle = checklistButton("td-cl-drag", "grip-vertical", `Drag to reorder ${itemName}`, 15, "Drag to reorder")

      const checkbox = domEl("input")
      checkbox.type = "checkbox"
      checkbox.className = "form-check-input td-keep-check"
      checkbox.setAttribute("aria-label", displayName || `Checklist item ${index + 1}`)
      checkbox.checked = Boolean(item.done)

      const editor = domEl("div")
      editor.className = "checklist-editor"
      const text = domEl("textarea")
      text.className = "td-keep-text"
      text.rows = 1
      text.setAttribute("aria-label", isShopping ? `Shopping item ${index + 1}` : `Checklist item ${index + 1}`)
      text.placeholder = isShopping ? "Item name…" : "List item…"
      text.value = displayName
      editor.dataset.content = displayName
      editor.appendChild(text)

      const promoteBtn = checklistButton(
        "td-cl-action opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity",
        "corner-down-right", `Convert checklist item ${index + 1} to child task`, 14, "Convert to child task",
      )
      const delBtn = checklistButton("td-cl-del", "x", `Delete checklist item ${index + 1}`, 14, "Delete item")

      const rowControls: HTMLElement[] = [dragHandle, checkbox, editor]
      if (isShopping) {
        let meta = getItemMeta(item)
        if (!meta) {
          meta = { qty: 1, unit: "pcs", category: "" }
          setItemMeta(item, meta)
        }
        const shopControls = domEl("div")
        shopControls.className = "td-shop-controls"

        const stepper = domEl("div")
        stepper.className = "nt-qty-stepper nt-qty-stepper--sm"
        stepper.setAttribute("role", "group")
        stepper.setAttribute("aria-label", `Quantity for ${itemName}`)

        const decBtn = checklistButton("nt-qty-btn", "minus", `Decrease quantity for ${itemName}`, 12)

        const qtyInput = domEl("input")
        qtyInput.type = "number"
        qtyInput.min = "1"
        qtyInput.max = "999"
        qtyInput.step = "1"
        qtyInput.inputMode = "numeric"
        qtyInput.value = String(meta.qty)
        qtyInput.className = "nt-qty-input"
        qtyInput.setAttribute("aria-label", `Quantity for ${itemName}`)

        const incBtn = checklistButton("nt-qty-btn", "plus", `Increase quantity for ${itemName}`, 12)

        const setQty = (val: number) => {
          const next = clampShoppingQty(val)
          qtyInput.value = String(next)
          meta!.qty = next
          emitShoppingChange()
        }
        decBtn.addEventListener("click", () => setQty(Number(qtyInput.value || 1) - 1), { signal })
        incBtn.addEventListener("click", () => setQty(Number(qtyInput.value || 1) + 1), { signal })
        qtyInput.addEventListener("change", () => setQty(Number(qtyInput.value || 1)), { signal })
        stepper.append(decBtn, qtyInput, incBtn)

        const unitSelect = domEl("select")
        unitSelect.className = "form-select text-xs td-shop-unit"
        unitSelect.setAttribute("aria-label", `Unit for ${itemName}`)
        for (const u of SHOPPING_UNITS) {
          unitSelect.append(new Option(u.label, u.value))
        }
        unitSelect.value = normalizeShoppingUnit(meta.unit)
        unitSelect.addEventListener("change", () => {
          meta!.unit = normalizeShoppingUnit(unitSelect.value)
          emitShoppingChange()
        }, { signal })

        const catSelect = domEl("select")
        catSelect.className = "form-select text-xs td-shop-cat"
        catSelect.setAttribute("aria-label", `Category for ${itemName}`)
        catSelect.append(new Option("Uncategorized", ""))
        for (const cat of shoppingCategories) {
          catSelect.append(new Option(cat.label, cat.slug))
        }
        if (meta.category && !shoppingCategories.some((c) => c.slug === meta!.category)) {
          catSelect.append(new Option(meta.category, meta.category))
        }
        catSelect.value = meta.category
        catSelect.addEventListener("change", () => {
          meta!.category = catSelect.value
          emitShoppingChange()
        }, { signal })

        shopControls.append(stepper, unitSelect, catSelect)
        row.append(...rowControls, delBtn, shopControls)
      } else {
        row.append(...rowControls, promoteBtn, delBtn)
      }

      if (!editable) {
        text.readOnly = true
        checkbox.disabled = true
        row.querySelectorAll("button,select,input:not([type=checkbox])").forEach(control => control.setAttribute("disabled", ""))
        dragHandle.hidden = delBtn.hidden = promoteBtn.hidden = true
        return row
      }
      promoteBtn.hidden = !options?.canCreate || (item.done && !options.canComplete)
      text.addEventListener("input", () => { editor.dataset.content = text.value }, { signal })
      checkbox.addEventListener("change", () => {
        if (!updateItemAt(index, { done: checkbox.checked })) return
        promoteBtn.hidden = !options?.canCreate || (checkbox.checked && !options.canComplete)
        row.classList.toggle("is-checked", checkbox.checked)
        updateProgress()
        if (isShopping) emitShoppingChange()
        void save()
      }, { signal })
      text.addEventListener("blur", () => {
        if (rendering || signal.aborted) return
        const next = text.value.trim()
        const current = items[index]
        if (!current || next === (isShopping ? shoppingName(current) : current.text)) return
        updateItemAt(index, { text: next })
        checkbox.setAttribute("aria-label", next || "Checklist item " + (index + 1))
        textEditPending = true
        if (isShopping) emitShoppingChange()
        void save()
      }, { signal })
      text.addEventListener("keydown", event => {
        if (event.key !== "Enter" || event.isComposing) return
        event.preventDefault()
        const currentText = text.value.trim()
        if (!currentText && !items[index]?.text) return
        const current = items[index]
        if (current && currentText !== (isShopping ? shoppingName(current) : current.text)) {
          updateItemAt(index, { text: currentText })
        }
        insertDraft(index + 1)
        void save()
      }, { signal })
      promoteBtn.addEventListener("click", async () => {
        const ctx = currentTaskApiContext()
        const current = items[index]
        if (!ctx || !current?.text.trim() || container.inert || problem || signal.aborted) return
        container.inert = add.disabled = true
        if (uncheckAll) uncheckAll.disabled = true
        try {
          const pending = pendingChecklistSave(taskId)
          if (pending && !await pending) return
          if (signal.aborted || problem || !savedRaw || !equal(saved, persistedItems())) return
          const position = persistedItems().indexOf(current)
          if (position < 0) return
          const body = JSON.stringify({
            title: current.text.trim(),
            parent_id: taskId,
            task_type: defaultChildTaskType(byId<HTMLSelectElement>("td-task-type")?.value),
            status: current.done ? "complete" : "pending",
            area_id: byId<HTMLSelectElement>("td-area")?.value || null,
            project_id: byId<HTMLSelectElement>("td-project")?.value || null,
            checklist_step: { expected: savedRaw, index: position },
          })
          if (conversion?.body !== body) conversion = { body, key: browserUuid() }
          const res = await fetch("/api/tasks", { // nosemgrep
            method: "POST",
            headers: taskApiHeaders(ctx, { "content-type": "application/json", "Idempotency-Key": conversion.key }),
            body,
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
          })
          if (res.status === 409) return report("conflict")
          const child = await res.json()
          if (signal.aborted) return
          if (!res.ok && res.status >= 400 && res.status < 500) {
            showToast(child?.errorCode === "hierarchy_invalid" ? child.error : "Check the saved step and your permissions.", "error")
            return
          }
          if (!res.ok || !child?.id || child.parent_id !== taskId) throw new Error("Unconfirmed conversion")
          conversion = undefined
          const savedIndex = items.indexOf(current)
          if (savedIndex < 0) return report("conflict")
          items.splice(savedIndex, 1)
          saved = persistedItems()
          const snapshot = JSON.parse(savedRaw)
          snapshot.splice(position, 1)
          savedRaw = JSON.stringify(snapshot)
          render()
          notifyInactivityTaskChanged(taskId)
          document.dispatchEvent(new CustomEvent("meitheal:refresh-task-detail", { detail: { taskId } }))
          document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "checklist-promoted" } }))
          showToast("Converted step to child task", "success")
        } catch {
          if (!signal.aborted) showToast("Retry the same step or reopen the parent to check Child Items.", "error")
        } finally {
          if (!signal.aborted) {
            container.inert = add.disabled = false
            if (uncheckAll) uncheckAll.disabled = false
            if (problem) recover.focus()
            else if (promoteBtn.isConnected) promoteBtn.focus()
          }
        }
      }, { signal })
      delBtn.addEventListener("click", () => {
        if (item.id) draftIds.delete(item.id)
        items.splice(index, 1)
        render({ index: Math.max(0, index - 1), selector: ".td-cl-del" })
        if (isShopping) emitShoppingChange()
        void save()
      }, { signal })
      return row
    })
    container.replaceChildren(...rows)
    rendering = false
    updateProgress()
    if (focus) {
      const targetRow = rows[focus.index]
      if (focus.highlight && targetRow) {
        targetRow.classList.add("td-cl-row--added")
        window.setTimeout(() => targetRow.classList.remove("td-cl-row--added"), 700)
      }
      const focusTarget = targetRow?.querySelector<HTMLElement>(focus.selector) ?? add
      if (focus.scrollIntoView && targetRow) {
        targetRow.scrollIntoView({ behavior: "smooth", block: "nearest" })
      }
      focusTarget?.focus({ preventScroll: Boolean(focus.scrollIntoView) })
    }
  }

  function report(kind: "retry" | "conflict") {
    if (signal.aborted) return
    problem = kind
    message!.textContent = kind === "conflict"
      ? "This checklist changed elsewhere. Your draft is still shown. Load the latest checklist to review both versions."
      : "Your checklist changes could not be saved. Check your connection or permissions, then retry."
    recover!.textContent = kind === "conflict" ? "Load latest checklist" : "Retry checklist save"
    recover!.hidden = false
  }

  function save() {
    if (problem || pendingChecklistSaves.has(taskId)) return
    if (equal(saved, persistedItems())) {
      textEditPending = false
      return
    }
    const pending = persist().then(savedOk => {
      if (savedOk) textEditPending = false
      return savedOk
    }).finally(() => {
      pendingChecklistSaves.delete(taskId)
      if (ticketKey && pendingChecklistSaves.get(ticketKey) === pending) pendingChecklistSaves.delete(ticketKey)
    })
    pendingChecklistSaves.set(taskId, pending)
    if (ticketKey) pendingChecklistSaves.set(ticketKey, pending)
  }

  async function persist(): Promise<boolean> {
    let rebased = false
    try {
      let next = persistedItems()
      while (!equal(saved, next)) {
        const pending = JSON.stringify(next)
        const ctx = currentTaskApiContext()
        const payload: Record<string, unknown> = {
          checklists: pending,
          expected_checklists: savedRaw,
        }
        if (isShopping && options?.buildShoppingCustomFields) {
          payload.custom_fields = options.buildShoppingCustomFields(buildShoppingItems())
        }
        const response = await write(version => fetch(path, { // nosemgrep
          method: "PUT",
          headers: ctx ? taskApiHeaders(ctx, { "content-type": "application/json" }) : { "content-type": "application/json" },
          body: JSON.stringify(version === null ? payload : { ...payload, updated_at: version }),
          signal: AbortSignal.timeout(10_000),
        }))
        if (response.ok) {
          notifyInactivityTaskChanged(taskId)
          savedRaw = pending
          saved = JSON.parse(pending) as Item[]
          for (const item of saved) {
            if (item.id) draftIds.delete(item.id)
          }
          next = persistedItems()
          continue
        }
        const conflict = response.status === 409 ? await response.json() : null
        const latestRaw = conflict?.checklists
        if (conflict?.code !== "checklist_conflict" || (latestRaw !== null && typeof latestRaw !== "string")) {
          report("retry")
          return false
        }
        if (signal.aborted) return false
        const latest = parseChecklist(latestRaw)
        const active = document.activeElement
        const row = active?.closest<HTMLElement>("[data-checklist-row]")
        const index = Number(row?.dataset.checklistRow)
        const focusedItem = items[index]
        const merged = latest && !rebased ? rebaseChecklist(saved, items, latest) : null
        if (!latest || !merged) {
          report("conflict")
          return false
        }
        let focusedIndex = focusedItem ? merged.indexOf(focusedItem) : -1
        if (focusedIndex < 0 && focusedItem?.id &&
            items.filter(item => item.id === focusedItem.id).length === 1 &&
            merged.filter(item => item.id === focusedItem.id).length === 1) {
          focusedIndex = merged.findIndex(item => item.id === focusedItem.id)
        }
        const typing = active instanceof HTMLTextAreaElement
        const selection = typing ? {
          start: active.selectionStart,
          end: active.selectionEnd,
          direction: active.selectionDirection,
        } : null
        const typedValue = typing && focusedItem && active.value !== focusedItem.text ? active.value : undefined
        if (typedValue !== undefined && merged[focusedIndex]?.text !== focusedItem?.text) {
          report("conflict")
          return false
        }
        rebased = true
        savedRaw = latestRaw
        saved = latest
        reconcileShoppingMeta(merged)
        items = merged
        next = persistedItems()
        const selector = typing ? "textarea" : active instanceof HTMLInputElement ? 'input[type="checkbox"]' : "button"
        render(row ? { index: focusedIndex, selector } : undefined)
        const restored = document.activeElement
        if (typing && selection && restored instanceof HTMLTextAreaElement) {
          if (typedValue !== undefined) {
            restored.value = typedValue
            restored.parentElement!.dataset.content = typedValue
          }
          restored.setSelectionRange(selection.start, selection.end, selection.direction)
        }
      }
      return true
    } catch {
      report("retry")
      return false
    }
  }

  function insertDraft(index: number, scrollIntoView = false) {
    const newItem = createChecklistItem("")
    draftIds.add(newItem.id)
    if (isShopping) setItemMeta(newItem, { qty: 1, unit: "pcs", category: "" })
    items.splice(index, 0, newItem)
    render({ index, selector: "textarea", scrollIntoView, highlight: scrollIntoView })
  }

  add.addEventListener("click", () => {
    insertDraft(items.length, true)
  }, { signal })
  uncheckAll?.addEventListener("click", () => {
    if (!items.some(item => item.done)) return
    items.forEach((_, idx) => updateItemAt(idx, { done: false }))
    render()
    if (isShopping) emitShoppingChange()
    void save()
  }, { signal })
  recover.addEventListener("click", async () => {
    if (problem === "retry") {
      problem = null
      message.textContent = ""
      recover.hidden = true
      add.focus()
      void save()
      return
    }
    recover.disabled = true
    try {
      const response = await fetch(path, { cache: "no-store", signal }) // nosemgrep
      if (!response.ok) throw new Error()
      const task = await response.json()
      const latestRaw = task.checklists
      const latest = latestRaw === null || typeof latestRaw === "string" ? parseChecklist(latestRaw) : null
      if (signal.aborted) return
      if (!latest) throw new Error()
      const editing = document.activeElement
      if (editing instanceof HTMLTextAreaElement && container.contains(editing)) editing.blur()
      draftRows.replaceChildren(...(items.length ? items : [{ text: "No items", done: false }]).map(item => {
        const entry = domEl("li")
        entry.textContent = item.done ? item.text + " (checked)" : item.text
        return entry
      }))
      recoveredDraft.hidden = false
      recoveredDraft.open = true
      savedRaw = latestRaw
      saved = latest
      let remoteShopping: ShoppingInputItem[] | null = null
      if (isShopping && task.custom_fields) {
        try {
          const parsedCf = typeof task.custom_fields === "string" ? JSON.parse(task.custom_fields) : task.custom_fields
          if (Array.isArray(parsedCf?.items)) remoteShopping = parsedCf.items as ShoppingInputItem[]
        } catch { /* ignore */ }
      }
      const nextItems = latest.slice()
      reconcileShoppingMeta(nextItems, remoteShopping)
      items = nextItems
      if (isShopping && options?.buildShoppingCustomFields) {
        options.buildShoppingCustomFields(buildShoppingItems())
      }
      textEditPending = false
      problem = null
      message.textContent = "Latest checklist loaded. Your unsaved draft is below."
      recover.hidden = true
      render()
      recoveredDraft.querySelector("summary")?.focus()
    } catch {
      if (!signal.aborted) message.textContent = "The latest checklist could not be loaded. Your draft is still shown. Try again."
    } finally {
      if (!signal.aborted) recover.disabled = false
    }
  }, { signal })
  render()
  return Object.assign(() => !signal.aborted && textEditPending, {
    getRaw: () => JSON.stringify(items),
  })
}
