/**
 * Calendar & Todo sync integration settings controller.
 *
 * Handles: Calendar entity hydration, toggle cards, save, sync,
 * CalDAV test, manual entity add, Todo hydration, save, sync.
 * All HA-ingress-aware via window.__ingress_path.
 */
import { withAsyncButton } from "@lib/async-button"
import { describeManualCalendarPushState, shouldShowManualCalendarPush } from "@lib/calendar-push-policy"
import { pageLifecycle } from "@lib/page-lifecycle"
import { showToast } from "@lib/toast"
import { byId, domEl, PartialSettingsSave, saveSettings, showSettingsSaveError, log } from "@lib/settings-utils"
import { currentTaskApiContext } from "./task-api"
import { settingsStore, settingsWriteHeaders } from "./settings-store"

async function applySyncConfiguration(path: string, setting: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const response = await fetch(path, { // nosemgrep
      method: "POST",
      headers: settingsWriteHeaders(setting),
      body: JSON.stringify(payload),
      signal: pageLifecycle.signal,
    })
    if (!response.ok) throw new Error(`Sync configuration failed: ${response.status}`)
  } catch (cause) {
    throw new PartialSettingsSave("Settings saved before sync configuration failed", { cause })
  }
}

const CAL_SYNC_DIRECTIONS = [
  ["bidirectional", "↔ Bidirectional"],
  ["import", "↓ Import only"],
  ["export", "↑ Export only"],
] as const

interface EntityCardOptions {
  entityId: string
  name: string
  stateLabel: string
  checked: boolean
  toggleClass: "cal-entity-toggle" | "todo-entity-toggle"
  direction?: { selected: string; hidden?: boolean }
}

function createEntityToggleCard(opts: EntityCardOptions): HTMLDivElement {
  const card = domEl("div")
  card.className = `cal-toggle-card${opts.checked ? " cal-toggle-card--active" : ""}`
  card.dataset.entity = opts.entityId
  card.style.cursor = "pointer"

  const info = domEl("div")
  info.className = "cal-toggle-card__info"
  const nameEl = domEl("span")
  nameEl.className = "cal-toggle-card__name"
  nameEl.textContent = opts.name
  const entityEl = domEl("span")
  entityEl.className = "cal-toggle-card__entity"
  entityEl.textContent = opts.entityId
  info.append(nameEl, entityEl)

  if (opts.direction) {
    const dirWrap = domEl("div")
    dirWrap.className = "cal-toggle-card__direction"
    if (opts.direction.hidden) dirWrap.style.display = "none"
    const dirSelect = domEl("select")
    dirSelect.className = "cal-direction-select"
    dirSelect.dataset.entityDir = opts.entityId
    dirSelect.setAttribute("aria-label", `Sync direction for ${opts.name}`)
    for (const [val, label] of CAL_SYNC_DIRECTIONS) {
      const opt = domEl("option")
      opt.value = val
      opt.textContent = label
      opt.selected = opts.direction.selected === val
      dirSelect.appendChild(opt)
    }
    dirWrap.appendChild(dirSelect)
    info.appendChild(dirWrap)
  }

  const stateEl = domEl("span")
  stateEl.className = "cal-toggle-card__state"
  stateEl.textContent = opts.stateLabel
  info.appendChild(stateEl)

  const toggleLabel = domEl("label")
  toggleLabel.className = "toggle-label"
  const cb = domEl("input")
  cb.type = "checkbox"
  cb.className = opts.toggleClass
  cb.checked = opts.checked
  cb.value = opts.entityId
  cb.setAttribute("aria-label", `Sync ${opts.name}`)
  const slider = domEl("span")
  slider.className = "toggle-slider"
  toggleLabel.append(cb, slider)

  card.append(info, toggleLabel)
  pageLifecycle.on(cb, "change", () => {
    card.classList.toggle("cal-toggle-card--active", cb.checked)
    const direction = card.querySelector<HTMLElement>(".cal-toggle-card__direction")
    if (direction) direction.style.display = cb.checked ? "" : "none"
    if (opts.toggleClass === "cal-entity-toggle") updateCalCountBadge()
    else updateTodoCount()
  })
  pageLifecycle.on(card, "click", event => {
    if (!(event.target as Element).closest(".toggle-label,select")) cb.click()
  })
  return card
}

export function initCalendarTodoSettings(): void {
  for (const kind of ["cal", "todo"] as const) {
    const container = byId(kind + "-entities-container")
    const input = byId<HTMLInputElement>(kind + "-entity-manual")
    const add = byId(kind + "-add-manual")
    if (!container) continue
    for (const action of ["enable", "disable"]) {
      const button = byId(kind + "-" + action + "-all")
      if (button) pageLifecycle.on(button, "click", () => {
        for (const item of container.querySelectorAll<HTMLInputElement>("input")) {
          if (item.checked !== (action === "enable")) item.click()
        }
      })
    }
    if (add && input) pageLifecycle.on(add, "click", () => {
      const entityId = input.value.trim()
      if (!(kind === "cal" ? /^calendar\.[a-z0-9_]+$/ : /^todo\.[a-z0-9_]+$/).test(entityId)) {
        showToast("Enter a valid entity ID", "error")
        return
      }
      if (!container.querySelector(`[data-entity="${entityId}"]`)) {
        container.append(createEntityToggleCard({
          entityId, name: entityId, stateLabel: "manually added", checked: true,
          toggleClass: `${kind}-entity-toggle`,
          ...(kind === "cal" ? { direction: { selected: "import" } } : {}),
        }))
        byId(kind + "-no-entities")?.style.setProperty("display", "none")
        if (kind === "cal") updateCalCountBadge()
        else updateTodoCount()
      }
      input.value = ""
    })
  }

  // ───── CalDAV Test ─────
  const caldavTestBtn = byId<HTMLButtonElement>("caldav-test-btn")
  if (caldavTestBtn) {
    pageLifecycle.on(caldavTestBtn, "click", withAsyncButton(caldavTestBtn, async () => {
    const url = byId<HTMLInputElement>("caldav-url")!.value
    const username = byId<HTMLInputElement>("caldav-username")!.value
    const password = byId<HTMLInputElement>("caldav-password")!.value
    const resultEl = byId("caldav-test-result")
    if (!url || !username || !password) {
      if (resultEl) { resultEl.textContent = "URL, username, and password required"; resultEl.style.color = "var(--color-error)" }
      return
    }
    if (resultEl) { resultEl.textContent = ""; resultEl.style.color = "" }
    try {
      const res = await fetch("/api/integrations/calendar/caldav-credentials", {
        method: "POST", headers: settingsWriteHeaders("caldav_url"),
        body: JSON.stringify({ action: "test", url, username, password }),
        signal: pageLifecycle.signal,
      })
      const data = await res.json()
      if (resultEl) {
        resultEl.textContent = data.ok ? data.message : String(data.message || data.error || "Connection test failed")
        resultEl.style.color = data.ok ? "var(--color-success)" : "var(--color-error)"
      }
    } catch {
      if (resultEl) { resultEl.textContent = "Request failed"; resultEl.style.color = "var(--color-error)" }
    }
    }, { loadingText: "Testing…" }))
  }

  const calendarForm = byId("integration-calendar-body")
  let haEdited = false
  let profileEdited = false
  if (calendarForm) pageLifecycle.on(calendarForm, "change", event => {
    const target = event.target as HTMLElement
    if (!target.closest("#caldav-details")) haEdited = true
    if (target.matches("#caldav-url,#caldav-username,#caldav-password")) profileEdited = true
  })
  const manual = byId("cal-add-manual")
  if (manual) pageLifecycle.on(manual, "click", () => { haEdited = true })

  const saveCalBtn = byId<HTMLButtonElement>("save-cal")
  if (saveCalBtn) {
    pageLifecycle.on(saveCalBtn, "click", withAsyncButton(saveCalBtn, async () => {
    const enabledEntities: string[] = []
    document.querySelectorAll<HTMLInputElement>(".cal-entity-toggle:checked").forEach((cb) => enabledEntities.push(cb.value))
    const syncModes: Record<string, string> = {}
    document.querySelectorAll<HTMLSelectElement>(".cal-direction-select").forEach((sel) => {
      const entityId = sel.dataset.entityDir
      if (entityId && enabledEntities.includes(entityId)) syncModes[entityId] = sel.value
    })
    const globalMode = byId<HTMLSelectElement>("cal-sync-direction")?.value ?? "bidirectional"
    const caldavUrl = byId<HTMLInputElement>("caldav-url")!.value
    const caldavUsername = byId<HTMLInputElement>("caldav-username")!.value
    const caldavPassword = byId<HTMLInputElement>("caldav-password")!.value
    const writeBack = byId<HTMLInputElement>("cal-write-back")?.checked ?? false
    const writeTicketDetails = byId<HTMLInputElement>("cal-write-ticket-details")?.checked ?? true
    const manualPushEnabled = byId<HTMLInputElement>("cal-manual-push")?.checked ?? true
    const intervalMs = Number(byId<HTMLSelectElement>("cal-sync-interval")?.value ?? "300000")
    const syncEnabledStr = enabledEntities.length > 0 ? "true" : "false"
    if (profileEdited && (!caldavUrl || !caldavUsername || !caldavPassword)) {
      showToast("URL, username, and password required", "error")
      return
    }
    if (haEdited) {
      await calendarRequest("configure", {
        entities: enabledEntities, write_back: writeBack, write_ticket_details: writeTicketDetails,
        manual_push: manualPushEnabled, interval_ms: intervalMs, sync_mode: globalMode, sync_modes: syncModes,
      })
      settingsStore.invalidate()
      const policy = {
        calendar_manual_push_enabled: manualPushEnabled,
        calendar_sync_enabled: syncEnabledStr,
        calendar_sync_mode: globalMode,
        calendar_write_back: writeBack,
        calendar_sync_interval_ms: String(intervalMs),
      }
      window.mSettings = {
        ...(window.mSettings ?? {}),
        ...policy,
        calendarManualPushVisible: shouldShowManualCalendarPush(policy),
      }
      window.dispatchEvent(new Event("meitheal:calendar-push-policy-changed"))
      haEdited = false
    }
    if (caldavUrl && caldavUsername && caldavPassword) {
      await applySyncConfiguration("/api/integrations/calendar/caldav-credentials", "caldav_url", {
        action: "save", url: caldavUrl, username: caldavUsername, password: caldavPassword,
      })
      profileEdited = false
      settingsStore.invalidate()
      byId<HTMLInputElement>("caldav-password")!.value = ""
      byId("caldav-active-indicator")?.style.setProperty("display", "block")
    }
    await refreshCalendars()
    showToast("settings.calendar_saved")
    }, { loadingText: "Saving…", onError: showSettingsSaveError }))
  }

  const sync = byId<HTMLButtonElement>("test-cal")
  if (sync) pageLifecycle.on(sync, "click", withAsyncButton(sync, () => requestSync()))
  // ───── Todo toggle label ─────
  const todoEnabledCb = byId("todo-enabled")
  if (todoEnabledCb) {
    pageLifecycle.on(todoEnabledCb, "change", () => {
    const cb = todoEnabledCb as HTMLInputElement
    const label = byId("todo-enabled-label")
    if (label) label.textContent = cb.checked ? "On — syncing with HA" : "Off — sync disabled to save power"
    })
  }

  const saveTodoBtn = byId<HTMLButtonElement>("save-todo")
  if (saveTodoBtn) {
    pageLifecycle.on(saveTodoBtn, "click", withAsyncButton(saveTodoBtn, async () => {
    const enabled = byId<HTMLInputElement>("todo-enabled")!.checked
    const enabledEntities = Array.from(document.querySelectorAll<HTMLInputElement>("#todo-entities-container .todo-entity-toggle:checked")).map((cb) => cb.value)
    const direction = byId<HTMLSelectElement>("todo-sync-direction")!.value
    if (enabled && enabledEntities.length === 0) { showToast("Enable at least one todo list, or disable sync", "error"); return }
    await saveSettings({
      todo_entities: enabledEntities,
      todo_entity: enabledEntities[0] || "",
      todo_sync_direction: direction,
      todo_sync_enabled: enabled,
    })
    await applySyncConfiguration("/api/todo/sync", "todo_sync_enabled", enabled && enabledEntities.length > 0
      ? { action: "enable", entity_id: enabledEntities[0], entities: enabledEntities, direction }
      : { action: "disable" })
    const statusEl = byId("todo-status")
    if (statusEl) {
      statusEl.textContent = enabled ? `${enabledEntities.length} syncing` : "Disabled"
      statusEl.className = enabled ? "badge badge-active" : "badge badge-pending"
    }
    showToast("settings.todo_saved")
    }, { loadingText: "Saving…", onError: showSettingsSaveError }))
  }

  const syncTodoBtn = byId<HTMLButtonElement>("sync-todo")
  if (syncTodoBtn) {
    pageLifecycle.on(syncTodoBtn, "click", withAsyncButton(syncTodoBtn, async () => {
    const resultEl = byId("todo-sync-result")
    try {
      const enabledTodos = Array.from(document.querySelectorAll<HTMLInputElement>("#todo-entities-container .todo-entity-toggle:checked")).map((cb) => cb.value)
      const entity = enabledTodos[0] || undefined
      const res = await fetch("/api/todo/sync", {
        method: "POST", headers: settingsWriteHeaders("todo_sync_enabled"),
        body: JSON.stringify({ action: "sync", entity_id: entity || undefined }),
        signal: pageLifecycle.signal,
      })
      const data = (await res.json()) as { ok: boolean; synced?: number; errors?: number; message?: string; ha_connected?: boolean }
      const msg = data.message ?? (data.ok ? "Sync triggered" : "Sync failed")
      if (resultEl) resultEl.textContent = msg
      const isOk = data.ok && data.ha_connected !== false
      showToast(msg, isOk ? "success" : "error")
      if (data.ok) {
        const lastSynced = byId("todo-last-synced")
        if (lastSynced) lastSynced.textContent = `Last synced: ${new Date().toLocaleTimeString()}${data.synced ? ` — ${data.synced} item(s)` : ""}`
      }
    } catch {
      if (resultEl) resultEl.textContent = "Sync failed"
      showToast("Todo sync failed", "error")
    }
    setTimeout(() => { if (resultEl) resultEl.textContent = "" }, 5000)
    }, { loadingText: "Syncing…" }))
  }
}

// ───── Shared helpers ─────
function updateCalCountBadge() {
  const badge = byId("cal-count-badge")
  const toggles = document.querySelectorAll<HTMLInputElement>(".cal-entity-toggle")
  const total = toggles.length
  const enabled = Array.from(toggles).filter((t) => t.checked).length
  if (badge) {
    badge.textContent = `${enabled} of ${total} enabled`
    badge.style.color = enabled > 0 ? "var(--accent-text)" : "var(--text-muted)"
    badge.style.borderColor = enabled > 0 ? "color-mix(in srgb, var(--accent) 30%, transparent)" : "var(--border)"
  }
}
(window as unknown as Record<string, unknown>).__updateCalCount = updateCalCountBadge

function updateTodoCount() {
  const badge = byId("todo-count-badge")
  if (!badge) return
  const all = document.querySelectorAll<HTMLInputElement>("#todo-entities-container .todo-entity-toggle")
  const enabled = Array.from(all).filter((cb) => cb.checked).length
  badge.textContent = `${enabled} of ${all.length} enabled`
}
(window as unknown as Record<string, unknown>).__updateTodoCount = updateTodoCount

// ───── Calendar hydration (complete function) ─────
type Source = { bindingId: string, generation: number, entityId: string, source: string, syncMode: string,
  syncIntervalMs: number, lastSuccessAt: number | null, committed: number | null, lastSyncError: string | null }
type CalendarStatus = {
  calendars: { entity_id: string, friendly_name: string, state?: string }[]
  destinations?: { id: string, generation: number, label: string }[]
  sync?: { entities: Source[] }
}

async function calendarRequest(action: string, fields: Record<string, unknown> = {}) {
  const response = await fetch("/api/integrations/calendar/sync", {
    method: "POST", headers: settingsWriteHeaders("calendar_sync_enabled"),
    body: JSON.stringify({ action, ...fields }), signal: pageLifecycle.signal,
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.message || result.detail || result.error || "Calendar unavailable")
  return result
}

async function requestSync(source?: Source) {
  const result = byId("cal-sync-result")!
  try {
    const data = await calendarRequest("sync", source && { binding_id: source.bindingId, generation: source.generation })
    result.textContent = data.message
    showToast(data.message)
  } catch (error) {
    result.textContent = String(error)
    showToast(String(error), "error")
  }
  await refreshCalendars()
}

async function refreshCalendars() {
  const res = await fetch("/api/integrations/calendar/status", {
    headers: settingsWriteHeaders("calendar_sync_enabled"), signal: pageLifecycle.signal,
  })
  if (!res.ok) throw new Error("Calendar status unavailable")
  const data = await res.json() as CalendarStatus
  const sources = data.sync?.entities ?? []
  const list = byId("cal-sources")!
  const labels = list.dataset
  const badge = byId("cal-status")!
  badge.textContent = `${sources.length} ${labels.active}`
  badge.className = sources.length ? "badge badge-active" : "badge badge-pending"
  byId<HTMLButtonElement>("test-cal")!.disabled = !sources.some(source => source.syncMode !== "export")
  const destinations = data.destinations ?? []
  const destinationLabel = (label = "") => [currentTaskApiContext()?.boardName, label].filter(Boolean).join(" · ")
  list.replaceChildren(...sources.map(source => {
    const name = source.source === "caldav" ? "CalDAV · " + destinationLabel(destinations.find(item => item.id === source.bindingId)?.label)
      : data.calendars.find(item => item.entity_id === source.entityId)?.friendly_name ?? source.entityId
    const row = domEl("div", "integration-action-row")
    const frequency = source.syncMode === "export" ? "Export" : source.syncIntervalMs ? source.syncIntervalMs / 60000 + " min" : labels.manual
    row.append(domEl("strong", "", name), domEl("small", "", [
      frequency, source.lastSuccessAt && labels.latest + " " + new Date(source.lastSuccessAt).toLocaleString(),
      source.committed != null && `${source.committed} ${labels.committed}`, source.lastSyncError && labels.failed,
    ].filter(Boolean).join(" · ")))
    if (source.syncMode !== "export") {
      const button = domEl("button", "btn btn-ghost btn-sm", labels.sync)
      button.type = "button"
      button.setAttribute("aria-label", labels.sync + " · " + name)
      pageLifecycle.on(button, "click", withAsyncButton(button, () => requestSync(source)))
      row.append(button)
    }
    return row
  }))
  const imports = byId("caldav-destinations")!
  imports.replaceChildren()
  for (const { id, generation, label } of destinations) {
    const copy = byId<HTMLTemplateElement>("caldav-import")!.content.cloneNode(true) as DocumentFragment
    const field = copy.querySelector("fieldset")!
    field.querySelector("legend")!.textContent = destinationLabel(label) || "CalDAV"
    const panel = field.querySelector<HTMLElement>("[hidden]")!
    const choices = panel.querySelector("div")!
    const status = field.querySelector("small")!
    const select = field.querySelector("select")!
    const source = sources.find(item => item.bindingId === id)
    select.value = String(source?.syncIntervalMs ?? 0)
    for (const button of field.querySelectorAll("button")) {
      const action = button.dataset.action!
      button.hidden = action === "disable" && !source
      pageLifecycle.on(button, "click", withAsyncButton(button, async () => {
        const collections = Array.from(choices.querySelectorAll<HTMLInputElement>("input:checked"), item => item.value)
        if (action === "enable" && !collections.length) {
          status.textContent = status.dataset.empty!
          return
        }
        const data = await calendarRequest(action, { binding_id: id, generation, collections, interval_ms: Number(select.value) })
        if (action !== "discover") {
          await refreshCalendars()
          showToast("settings.calendar_saved")
          return
        }
        panel.hidden = !data.collections.length
        status.textContent = panel.hidden ? status.dataset.empty! : ""
        choices.replaceChildren()
        for (const item of data.collections) {
          const option = domEl("label", "form-label")
          const input = domEl("input")
          input.type = "checkbox"
          input.value = item.id
          input.checked = item.selected
          option.append(input, " " + item.name)
          choices.append(option)
        }
      }, { onError: error => { status.textContent = String(error) } }))
    }
    imports.append(copy)
  }
  return data.calendars
}

async function hydrateCalendarStatus(s: Record<string, unknown>) {
  const statusEl = byId("cal-status")
  const entitiesList = byId("cal-entities-list")
  const entitiesContainer = byId("cal-entities-container")
  try {
    const calendars = await refreshCalendars()
    let savedEntities: string[] = []
    const raw = s.calendar_entities ?? s.calendar_entity ?? s.cal_entity
    if (Array.isArray(raw)) savedEntities = raw as string[]
    else if (typeof raw === "string") {
      try { const parsed = JSON.parse(raw); savedEntities = Array.isArray(parsed) ? parsed : [] }
      catch { savedEntities = raw ? [raw] : [] }
    }
    for (const id of savedEntities) {
      if (!calendars.some(item => item.entity_id === id)) calendars.push({ entity_id: id, friendly_name: id })
    }
    byId<HTMLButtonElement>("save-cal")!.disabled = false
    if (calendars.length > 0 && entitiesList && entitiesContainer) {
      entitiesList.style.display = "block"
      let savedSyncModes: Record<string, string> = {}
      let savedGlobalMode = "bidirectional"
      if (s.calendar_sync_modes) { try { const parsed = typeof s.calendar_sync_modes === "string" ? JSON.parse(s.calendar_sync_modes as string) : s.calendar_sync_modes; if (parsed && typeof parsed === "object") savedSyncModes = parsed as Record<string, string> } catch { /* invalid */ } }
      if (typeof s.calendar_sync_mode === "string") savedGlobalMode = s.calendar_sync_mode

      const dirSelect = byId<HTMLSelectElement>("cal-sync-direction")
      if (dirSelect && savedGlobalMode) dirSelect.value = savedGlobalMode

      entitiesContainer.replaceChildren(
        ...calendars.map((c) => {
          const isEnabled = s.calendar_sync_enabled !== false && s.calendar_sync_enabled !== "false" && savedEntities.includes(c.entity_id)
          return createEntityToggleCard({
            entityId: c.entity_id,
            name: c.friendly_name,
            stateLabel: c.state === "off" ? "no active event" : c.state ?? "",
            checked: isEnabled,
            toggleClass: "cal-entity-toggle",
            direction: { selected: savedSyncModes[c.entity_id] ?? savedGlobalMode, hidden: !isEnabled },
          })
        }),
      )

      // Global direction cascade
      const globalDirSel = byId<HTMLSelectElement>("cal-sync-direction")
      if (globalDirSel) {
        let previousGlobal = globalDirSel.value
        pageLifecycle.on(globalDirSel, "change", () => {
          const newGlobal = globalDirSel.value
          entitiesContainer.querySelectorAll<HTMLSelectElement>(".cal-direction-select").forEach((sel) => {
            if (sel.value === previousGlobal) sel.value = newGlobal
          })
          previousGlobal = newGlobal
        })
      }

      updateCalCountBadge()
    } else {
      if (entitiesList) {
        entitiesList.style.display = "block"
        const emptyState = byId("cal-no-entities")
        if (emptyState) emptyState.style.display = "flex"
      }
    }
  } catch {
    if (statusEl) { statusEl.textContent = "Unavailable"; statusEl.className = "badge badge-pending" }
  }
}

// ───── Todo hydration ─────
async function hydrateTodoStatus(settings: Record<string, unknown>) {
  const statusEl = byId("todo-status")
  const autoInfo = byId("todo-auto-info")
  const autoEntities = byId("todo-auto-entities")
  const entitiesList = byId("todo-entities-list")
  const entitiesContainer = byId("todo-entities-container")
  const noEntities = byId("todo-no-entities")
  const enabledCb = byId<HTMLInputElement>("todo-enabled")
  const enabledLabel = byId("todo-enabled-label")

  try {
    const res = await fetch("/api/todo", { signal: pageLifecycle.signal })
    if (!res.ok) throw new Error("API error")
    const data = (await res.json()) as { ok: boolean; entities?: { entity_id: string; friendly_name: string; state: string; sync: { active: boolean; direction: string; lastSyncAt: number | null; itemCount: number } | null }[] }
    const entities = data.entities ?? []
    let selection: unknown = settings.todo_entities
    if (typeof selection === "string") {
      try { selection = JSON.parse(selection) } catch { /* legacy single entity ID */ }
    }
    selection ??= settings.todo_entity
    const savedEnabled = Array.isArray(selection) ? selection : typeof selection === "string" ? [selection] : []

    if (entities.length > 0 && autoInfo && autoEntities) {
      autoInfo.style.display = "block"
      const nodes: Node[] = []
      entities.forEach((e, idx) => {
        if (idx > 0) nodes.push(domEl("br"))
        const code = domEl("code")
        code.style.fontFamily = "'JetBrains Mono', monospace"
        code.style.fontSize = "11px"
        code.textContent = e.entity_id
        nodes.push(document.createTextNode("• "), code, document.createTextNode(` (${e.friendly_name})`))
      })
      autoEntities.replaceChildren(...nodes)
    }

    if (entitiesList && entitiesContainer) {
      entitiesList.style.display = "block"
      if (entities.length === 0) {
        entitiesContainer.replaceChildren()
        if (noEntities) noEntities.style.display = "flex"
      } else {
        if (noEntities) noEntities.style.display = "none"
        const autoSelect = selection == null
        entitiesContainer.replaceChildren(
          ...entities.map((e) =>
            createEntityToggleCard({
              entityId: e.entity_id,
              name: e.friendly_name,
              stateLabel: e.sync?.active ? `${e.state} · syncing${e.sync.itemCount ? ` · ${e.sync.itemCount} items` : ""}` : e.state,
              checked: autoSelect ? e === entities[0] : savedEnabled.includes(e.entity_id),
              toggleClass: "todo-entity-toggle",
            }),
          ),
        )

        if (autoSelect && settings.todo_sync_enabled !== false && settings.todo_sync_enabled !== "false" && enabledCb && !enabledCb.checked) {
          enabledCb.checked = true
          if (enabledLabel) enabledLabel.textContent = "On — syncing with HA"
        }
      }
      updateTodoCount()
    }
    const anyActive = entities.some((e) => e.sync?.active)
    if (statusEl) {
      if (anyActive) { statusEl.textContent = "Active"; statusEl.className = "badge badge-active" }
      else if (entities.length > 0) { statusEl.textContent = `${entities.length} found`; statusEl.className = "badge badge-active" }
      else { statusEl.textContent = "No lists"; statusEl.className = "badge badge-pending" }
    }
  } catch {
    if (statusEl) { statusEl.textContent = "Unavailable"; statusEl.className = "badge badge-pending" }
  }
}

/** Restore calendar/todo related settings */
export function restoreCalendarTodoSettings(s: Record<string, unknown>): void {
  // CalDAV credentials
  if (s.caldav_url) {
    byId<HTMLInputElement>("caldav-url")!.value = String(s.caldav_url)
    ;(async () => {
      try {
        const credRes = await fetch("/api/integrations/calendar/caldav-credentials", { signal: pageLifecycle.signal })
        if (credRes.ok) {
          const credData = await credRes.json()
          if (credData.configured) {
            const indicator = byId("caldav-active-indicator")
            if (indicator) indicator.style.display = "block"
            if (credData.username) byId<HTMLInputElement>("caldav-username")!.value = credData.username
          }
        }
      } catch { /* optional */ }
    })()
  }
  if (s.calendar_write_back) {
    const wb = byId<HTMLInputElement>("cal-write-back")
    if (wb) wb.checked = s.calendar_write_back === true || s.calendar_write_back === "true"
  }
  const wtd = byId<HTMLInputElement>("cal-write-ticket-details")
  if (wtd) {
    wtd.checked = s.calendar_write_ticket_details === undefined
      ? true
      : s.calendar_write_ticket_details !== false && s.calendar_write_ticket_details !== "false"
  }
  if (s.calendar_sync_interval_ms !== undefined && s.calendar_sync_interval_ms !== null) {
    const intervalSel = byId<HTMLSelectElement>("cal-sync-interval")
    if (intervalSel) intervalSel.value = String(s.calendar_sync_interval_ms)
  }
  const manualPushEl = byId<HTMLInputElement>("cal-manual-push")
  const manualPushHint = byId("cal-manual-push-hint")
  if (manualPushEl) {
    manualPushEl.checked = s.calendar_manual_push_enabled === undefined
      ? true
      : s.calendar_manual_push_enabled !== false && s.calendar_manual_push_enabled !== "false"
  }
  const refreshManualPushHint = () => {
    if (!manualPushHint) return
    const enabledCount = document.querySelectorAll<HTMLInputElement>(".cal-entity-toggle:checked").length
    const state = describeManualCalendarPushState({
      calendar_manual_push_enabled: manualPushEl?.checked ?? true,
      calendar_sync_enabled: enabledCount > 0 || s.calendar_sync_enabled === "true" || s.calendar_sync_enabled === true ? "true" : "false",
      calendar_sync_mode: byId<HTMLSelectElement>("cal-sync-direction")?.value ?? String(s.calendar_sync_mode ?? "bidirectional"),
      calendar_write_back: byId<HTMLInputElement>("cal-write-back")?.checked ?? false,
      calendar_sync_interval_ms: byId<HTMLSelectElement>("cal-sync-interval")?.value ?? String(s.calendar_sync_interval_ms ?? "300000"),
    })
    manualPushHint.textContent = state.reason
  }
  refreshManualPushHint()
  for (const id of ["cal-manual-push", "cal-sync-direction", "cal-write-back", "cal-sync-interval"]) {
    const el = byId(id)
    if (el) pageLifecycle.on(el, "change", refreshManualPushHint)
  }

  // Todo entity restore
  if (s.todo_entity) {
    const todoSelect = byId<HTMLSelectElement>("todo-entity")
    const todoManual = byId<HTMLInputElement>("todo-entity-manual")
    if (todoSelect) todoSelect.value = String(s.todo_entity)
    if (todoManual) todoManual.value = String(s.todo_entity)
  }
  if (s.todo_sync_direction) byId<HTMLSelectElement>("todo-sync-direction")!.value = String(s.todo_sync_direction)
  if (s.todo_sync_enabled === true || s.todo_sync_enabled === "true") {
    byId<HTMLInputElement>("todo-enabled")!.checked = true
    const label = byId("todo-enabled-label")
    if (label) label.textContent = "On — syncing with HA"
    const el = byId("todo-status")
    if (el) { el.textContent = "Active"; el.className = "badge badge-active" }
    window.expandIntegrationCard?.("integration-todo-body")
  }
  void hydrateCalendarStatus(s)
  void hydrateTodoStatus(s)

}
