import { createClientLogger } from "./client-logger"
import { byId, domEl, saveSetting, showSettingsSaveError } from "./settings-utils"
import { readWorkspacePreferences, saveWorkspacePreferences } from "./workspace-preferences"

const log = createClientLogger("settings", "workspace")

interface WorkspaceUser {
  id: string
  name?: string
  display_name?: string
  source?: string
  kind?: string
}

function formatWorkspaceUserLabel(u: WorkspaceUser): string {
  const baseName = u.display_name || u.name || u.id
  if (u.kind === "agent") return `${baseName} (AI agent)`
  return `${baseName}${u.source === "home_assistant" ? " (HA)" : " (Custom)"}`
}

interface NotificationPrefs {
  enabled?: boolean
  disabled_users?: string[]
  channels?: { sidebar?: boolean; mobile_push?: boolean }
  mobile_targets?: string[]
  due_date_reminders?: boolean
  reminder_window_minutes?: number
}

function initTaskPreferences(signal: AbortSignal): void {
  const prefs = readWorkspacePreferences()
  for (const [id, key, option, fallback, chosen, standard] of [
    ["task-capture-mode", "capture", "quick", "form", "New task now opens Quick add on this browser", "New task now opens the full Task form on this browser"],
    ["after-task-create", "afterTaskCreate", "open", "board", "New tasks will open automatically after creation", "You will return to your board after creating a task"],
  ] as const) {
    const select = byId<HTMLSelectElement>(`${id}-select`)
    if (!select) continue
    select.value = prefs[key] === option ? option : fallback
    bindModeHelp(select, id, signal)
    byId(`save-${id}`)?.addEventListener("click", async () => {
      const value = select.value === option ? option : fallback
      const saved = await saveWorkspacePreferences({ [key]: value })
      if (signal.aborted) return
      if (saved) window.showToast?.(value === option ? chosen : standard, "success")
      else window.showToast?.("settings.save_error", "error")
    }, { signal })
  }
}

function bindModeHelp(select: HTMLSelectElement, id: string, signal: AbortSignal): void {
  const help = byId(`${id}-help`)
  if (!help) return
  const update = () => { help.textContent = help.getAttribute(`data-mode-${select.value}`) ?? "" }
  select.addEventListener("change", update, { signal })
  update()
}

function initBoardPreferences(signal: AbortSignal): void {
  for (const [id, key, label] of [
    ["backlog-mode", "backlog_mode", "Backlog mode"],
    ["completed-retention", "completed_auto_hide_days", "Retention setting"],
  ] as const) {
    const select = byId<HTMLSelectElement>(`${id}-select`)
    if (!select) continue
    const backlog = key === "backlog_mode"
    fetch(`/api/settings?key=${key}`, { signal })
      .then(response => response.ok ? response.json() : {})
      .then(({ value }: { value?: unknown }) => {
        if (signal.aborted) return
        if (value != null) select.value = String(value)
        if (backlog) window.__backlog_mode = select.value
      })
      .catch(() => { /* Keep the default selection */ })
      .finally(() => {
        if (backlog && !signal.aborted) bindModeHelp(select, id, signal)
      })

    byId(`save-${id}`)?.addEventListener("click", async () => {
      const value = select.value
      try {
        await saveSetting(key, backlog ? value : Number(value))
        if (signal.aborted) return
        if (backlog) window.__backlog_mode = value
        window.showToast?.(`${label} saved — reload Kanban to apply`)
      } catch (error) {
        if (!signal.aborted) showSettingsSaveError(error)
      }
    }, { signal })
  }
}

function initFeatureToggles(signal: AbortSignal): void {
  const container = byId("feature-toggles-container")
  if (!container) return
  for (const checkbox of container.querySelectorAll<HTMLInputElement>("input[data-feature]")) {
    const feature = checkbox.dataset.feature
    const status = checkbox.closest(".settings-row")?.querySelector('[role="status"]')
    if (!feature || !status) continue
    checkbox.addEventListener("change", async () => {
      const enabled = checkbox.checked
      checkbox.disabled = true
      status.textContent = ""
      try {
        const response = await fetch("/api/features", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ feature, enabled }),
          signal,
        })
        const result = response.ok ? await response.json() : null
        if (result?.feature !== feature || result.enabled !== enabled) throw new Error("Feature save was not confirmed")
        if (signal.aborted) return
        window.showToast?.(`${enabled ? "Enabled" : "Disabled"}: ${checkbox.getAttribute("aria-label")}`)
        if (window.__featureFlags) window.__featureFlags[feature] = enabled
      } catch {
        if (!signal.aborted) {
          checkbox.checked = !enabled
          status.textContent = container.dataset.saveError ?? ""
        }
      } finally {
        checkbox.disabled = false
      }
    }, { signal })
  }
}

function userRow(user: WorkspaceUser, custom: boolean): HTMLElement {
  const name = user.display_name || user.name
  const avatar = domEl("span", "inline-flex items-center justify-center rounded-full font-bold shrink-0", (name || "??").slice(0, 2).toUpperCase())
  avatar.style.cssText = "width: 28px; height: 28px; font-size: 11px;"
  avatar.style.background = custom ? "var(--warning)" : "var(--palette-accent)"
  avatar.style.color = custom ? "var(--on-warning)" : "var(--palette-on-accent)"
  const row = domEl("div", "settings-row")
  row.append(avatar, domEl("span", custom ? "settings-label--inline flex-1" : "settings-label--inline", name || user.id))
  return row
}

function initNotificationsPanel(signal: AbortSignal): ((users: WorkspaceUser[]) => void) | undefined {
  const globalToggle = byId<HTMLInputElement>("notif-global-toggle")
  const sidebarCb = byId<HTMLInputElement>("notif-channel-sidebar")
  const mobileCb = byId<HTMLInputElement>("notif-channel-mobile")
  const remindersCb = byId<HTMLInputElement>("notif-channel-reminders")
  const reminderMinutesInput = byId<HTMLInputElement>("notif-reminder-minutes")
  const reminderWindowConfig = byId("reminder-window-config")
  const mobileTargetsPanel = byId("notif-mobile-targets")
  const mobileTargetList = byId("notif-mobile-target-list")
  const userTogglesContainer = byId("notif-user-toggles")
  const saveBtn = byId<HTMLButtonElement>("save-notif-prefs")
  const prefsStatus = byId("notif-prefs-status")
  const retryPrefs = byId("retry-notif-prefs")
  const retryTargets = byId("retry-notif-mobile-targets")
  if (!globalToggle || !userTogglesContainer) return undefined

  let prefs: NotificationPrefs = {}
  let prefsReady = false
  let latestUsers: WorkspaceUser[] = []
  const controls = [globalToggle, sidebarCb, mobileCb, remindersCb, reminderMinutesInput, saveBtn]

  const updateMobilePanel = (): void => {
    if (mobileTargetsPanel) {
      mobileTargetsPanel.style.display = mobileCb?.checked ? "block" : "none"
    }
  }
  mobileCb?.addEventListener("change", updateMobilePanel, { signal })

  const updateReminderPanel = (): void => {
    if (reminderWindowConfig) {
      reminderWindowConfig.style.display = remindersCb?.checked ? "block" : "none"
    }
  }
  remindersCb?.addEventListener("change", updateReminderPanel, { signal })

  async function discoverMobileTargets(): Promise<void> {
    if (!mobileTargetList) return
    if (retryTargets) retryTargets.hidden = true
    mobileTargetList.textContent = mobileTargetList.dataset.loading ?? ""
    try {
      const response = await fetch("/api/ha/services", { cache: "no-store", signal })
      if (!response.ok) throw new Error(`Device discovery failed: ${response.status}`)
      const data = await response.json() as { services?: Array<{ domain?: string; services?: Record<string, unknown> }>; error?: string }
      if (data.error || !Array.isArray(data.services)) throw new Error("Device discovery unavailable")
      if (signal.aborted) return
      const mobileServices: Array<{ service: string; name: string }> = []
      for (const domainObj of data.services) {
        if (domainObj?.domain !== "notify") continue
        for (const name of Object.keys(domainObj.services ?? {})) {
          if (!name.startsWith("mobile_app_")) continue
          mobileServices.push({
            service: `notify.${name}`,
            name: name.replace("mobile_app_", "").replace(/_/g, " "),
          })
        }
      }

      mobileTargetList.replaceChildren()
      if (mobileServices.length === 0) {
        mobileTargetList.append(domEl("span", "settings-description",
          "No HA Companion App devices found. Install the HA Companion App on your phone to enable mobile push."))
        return
      }

      const savedSet = new Set(prefs.mobile_targets ?? [])
      for (const svc of mobileServices) {
        const row = domEl("label", "flex items-center gap-2 py-1")
        const cb = domEl("input")
        cb.type = "checkbox"
        cb.checked = prefs.mobile_targets === undefined || savedSet.has(svc.service)
        cb.dataset.mobileTarget = svc.service
        cb.setAttribute("aria-label", svc.name)
        cb.style.accentColor = "var(--accent)"
        row.append(cb, domEl("span", "settings-text-sm", svc.name), domEl("span", "settings-text-xs text-text-secondary font-mono", svc.service))
        mobileTargetList.append(row)
      }
    } catch {
      if (signal.aborted) return
      mobileTargetList.textContent = mobileTargetList.dataset.error ?? ""
      if (retryTargets) retryTargets.hidden = false
    }
  }

  function restorePrefs(): void {
    if (globalToggle) globalToggle.checked = prefs.enabled !== false
    const channels = prefs.channels ?? { sidebar: true, mobile_push: false }
    if (sidebarCb) sidebarCb.checked = channels.sidebar !== false
    if (mobileCb) mobileCb.checked = channels.mobile_push === true
    updateMobilePanel()

    if (remindersCb) remindersCb.checked = prefs.due_date_reminders !== false
    if (reminderMinutesInput) {
      reminderMinutesInput.value = String(prefs.reminder_window_minutes ?? 60)
    }
    updateReminderPanel()

    void discoverMobileTargets()
  }

  async function loadPrefs(): Promise<void> {
    for (const control of controls) if (control) control.disabled = true
    if (retryPrefs) retryPrefs.hidden = true
    if (prefsStatus) prefsStatus.textContent = prefsStatus.dataset.loading ?? ""
    try {
      const response = await fetch("/api/settings?key=notification_preferences", { signal })
      if (!response.ok) throw new Error(`Notification preferences load failed: ${response.status}`)
      const saved = await response.json() as { value?: NotificationPrefs | null }
      if (saved.value !== null && (!saved.value || typeof saved.value !== "object" || Array.isArray(saved.value))) {
        throw new Error("Unexpected notification preferences")
      }
      if (signal.aborted) return
      prefs = saved.value ?? {}
      for (const field of ["disabled_users", "mobile_targets"] as const) {
        const values = prefs[field]
        if (values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== "string"))) {
          throw new Error("Unexpected notification target preferences")
        }
      }
      prefsReady = true
      restorePrefs()
      renderUsers(latestUsers)
      for (const control of controls) if (control) control.disabled = false
      if (prefsStatus) prefsStatus.textContent = ""
    } catch {
      if (signal.aborted) return
      if (prefsStatus) prefsStatus.textContent = prefsStatus.dataset.error ?? ""
      if (retryPrefs) retryPrefs.hidden = false
    }
  }

  retryPrefs?.addEventListener("click", () => void loadPrefs(), { signal })
  retryTargets?.addEventListener("click", () => void discoverMobileTargets(), { signal })
  void loadPrefs()

  function renderUsers(users: WorkspaceUser[]): void {
    latestUsers = users
    if (!prefsReady) return
    if (!userTogglesContainer || signal.aborted) return
    const current = new Map(
      Array.from(userTogglesContainer.querySelectorAll<HTMLInputElement>("input[data-user-id]"), (input) => [
        input.dataset.userId,
        input.checked,
      ]),
    )
    const disabledSet = new Set(prefs.disabled_users ?? [])

    userTogglesContainer.replaceChildren()
    const template = byId<HTMLTemplateElement>("notif-user-row")
    if (!template) return
    const effectiveUsers: WorkspaceUser[] = users.length > 0
      ? users
      : [{ id: "local", name: "Household Member (You)", source: "local" }]

    if (users.length === 0) {
      userTogglesContainer.append(domEl("span", "settings-text-xs text-text-secondary",
        "Add household members in Users & Assignment to manage per-person overrides."))
    }

    for (const user of effectiveUsers) {
      const row = template.content.cloneNode(true) as DocumentFragment
      const uid = user.id || user.name || "local"
      const local = user.source === "local"
      row.querySelector(".settings-label--inline")!.textContent = local ? user.name ?? "" : formatWorkspaceUserLabel(user)
      if (!local) row.querySelector(".badge")!.remove()
      const cb = row.querySelector("input")!
      cb.dataset.userId = uid
      cb.checked = current.get(uid) ?? !disabledSet.has(uid)
      cb.setAttribute("aria-label", `Notifications for ${user.name || user.display_name || uid}`)
      userTogglesContainer.append(row)
    }
  }

  saveBtn?.addEventListener(
    "click",
    () => {
      if (!prefsReady || saveBtn.disabled) return
      const disabled = new Set(prefs.disabled_users ?? [])
      userTogglesContainer.querySelectorAll<HTMLInputElement>("input[data-user-id]").forEach((cb) => {
        if (!cb.dataset.userId) return
        if (cb.checked) disabled.delete(cb.dataset.userId)
        else disabled.add(cb.dataset.userId)
      })
      const mobileTargets = new Set(prefs.mobile_targets ?? [])
      mobileTargetList?.querySelectorAll<HTMLInputElement>("input[data-mobile-target]").forEach((cb) => {
        if (!cb.dataset.mobileTarget) return
        if (cb.checked) mobileTargets.add(cb.dataset.mobileTarget)
        else mobileTargets.delete(cb.dataset.mobileTarget)
      })
      const payload = {
        ...prefs,
        enabled: globalToggle.checked,
        disabled_users: [...disabled],
        channels: {
          sidebar: sidebarCb ? sidebarCb.checked : true,
          mobile_push: mobileCb ? mobileCb.checked : false,
        },
        mobile_targets: [...mobileTargets],
        due_date_reminders: remindersCb ? remindersCb.checked : true,
        reminder_window_minutes: reminderMinutesInput
          ? Math.max(5, Math.min(1440, parseInt(reminderMinutesInput.value, 10) || 60))
          : 60,
      }

      const origText = saveBtn.textContent
      saveBtn.textContent = "Saving…"
      saveBtn.disabled = true
      saveBtn.style.opacity = "0.7"

      const finish = (saved: boolean) => {
        if (signal.aborted) return
        saveBtn.textContent = saved ? "✓ Saved" : "✗ Failed"
        setTimeout(() => {
          saveBtn.textContent = origText
          saveBtn.disabled = false
          saveBtn.style.opacity = "1"
        }, saved ? 1500 : 2000)
      }
      void saveSetting("notification_preferences", payload).then(() => {
        if (signal.aborted) return
        prefs = payload
        window.showToast?.("Notification preferences saved")
        finish(true)
      }).catch(error => {
        if (!signal.aborted) log.error("Save notification prefs error:", error)
        finish(false)
      })
    },
    { signal },
  )

  return renderUsers
}

function initPeopleAndNotifications(signal: AbortSignal): void {
  const select = byId<HTMLSelectElement>("default-assignee-select")
  const discoveredList = byId("discovered-users-list")
  const customList = byId("custom-users-list")
  const renderNotificationUsers = initNotificationsPanel(signal)
  if (!select && !renderNotificationUsers) return

  let usersRead = 0

  async function readUsersJson(path: string): Promise<Record<string, unknown> | null> {
    try {
      const response = await fetch(path, { signal })
      return response.ok ? ((await response.json()) as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  function renderCustomUsers(users: WorkspaceUser[]): void {
    if (!customList) return
    customList.replaceChildren()
    if (users.length === 0) {
      customList.append(domEl("span", "settings-description", "No custom users added yet"))
      return
    }

    for (const u of users) {
      const row = userRow(u, true)
      if (u.kind === "agent") row.append(domEl("span", "badge bg-secondary-lt", "AI agent"))

      const delBtn = domEl("button")
      delBtn.type = "button"
      delBtn.className = "btn-icon text-danger"
      delBtn.style.cssText = "font-size: 16px; cursor: pointer;"
      delBtn.textContent = "×"
      delBtn.title = "Remove user"
      delBtn.setAttribute("aria-label", `Remove ${u.display_name || u.name || "user"}`)
      delBtn.setAttribute("data-user-id", u.id)
      delBtn.addEventListener(
        "click",
        () => {
          fetch(`/api/users/custom?id=${encodeURIComponent(u.id)}`, { method: "DELETE", signal })
            .then((response) => {
              if (!response.ok) throw new Error(`Delete custom user failed: ${response.status}`)
              return refreshUsers()
            })
            .catch((err) => {
              if (!signal.aborted) log.error("Delete custom user error:", err)
            })
        },
        { signal },
      )
      row.appendChild(delBtn)
      customList.appendChild(row)
    }
  }

  function renderPeople(
    allUsers: WorkspaceUser[],
    defaultAssignee: string | null | undefined,
    customUsers: WorkspaceUser[],
    mergedUnavailable: boolean,
  ): void {
    if (!select) return
    select.replaceChildren(new Option("None (unassigned)", ""))
    for (const user of allUsers) select.add(new Option(formatWorkspaceUserLabel(user), user.id))
    if (defaultAssignee) {
      if (!allUsers.some(user => user.id === defaultAssignee)) {
        select.add(new Option(select.dataset.unavailableAssignee ?? "", defaultAssignee))
      }
      select.value = defaultAssignee
    }

    const haUsers = allUsers.filter((u) => u.source === "home_assistant")
    if (discoveredList) {
      discoveredList.replaceChildren()
      if (haUsers.length === 0) {
        discoveredList.append(domEl("span", "settings-description",
          mergedUnavailable ? "Could not load Home Assistant users" : "No HA users found (standalone mode?)"))
      } else {
        for (const user of haUsers) {
          const row = userRow(user, false)
          row.append(domEl("span", "settings-text-xs text-text-secondary font-mono", user.id))
          discoveredList.append(row)
        }
      }
    }

    renderCustomUsers(customUsers)
  }

  async function refreshUsers(): Promise<void> {
    const read = ++usersRead
    const merged = await readUsersJson("/api/users")
    if (signal.aborted) return
    const users = Array.isArray(merged?.users) ? (merged.users as WorkspaceUser[]) : null
    const [defaultAssigneeData, customUsersData] = await Promise.all([
      merged && Object.hasOwn(merged, "default_assignee")
        ? Promise.resolve(merged.default_assignee as string | null | undefined)
        : readUsersJson("/api/users/default").then((data) => data?.default_assignee as string | null | undefined),
      users
        ? Promise.resolve(users.filter((user) => user.source === "custom"))
        : readUsersJson("/api/users/custom").then((data) => (data?.users as WorkspaceUser[] | undefined) ?? []),
    ])

    if (signal.aborted || read !== usersRead) return
    renderPeople(users ?? customUsersData, defaultAssigneeData, customUsersData, users === null)
    renderNotificationUsers?.(users ?? customUsersData)
  }

  byId("save-default-assignee")?.addEventListener(
    "click",
    () => {
      if (!select || select.disabled) return
      fetch("/api/users/default", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: select.value || null }),
        signal,
      })
        .then((response) => {
          if (!response.ok) throw new Error(`Save default assignee failed: ${response.status}`)
          window.showToast?.("Default assignee saved")
        })
        .catch((err) => {
          if (!signal.aborted) log.error("Save default assignee error:", err)
        })
    },
    { signal },
  )

  byId("add-custom-user-btn")?.addEventListener(
    "click",
    () => {
      const input = byId<HTMLInputElement>("new-custom-user-name")
      const name = (input?.value || "").trim()
      if (!name) {
        input?.focus()
        return
      }
      fetch("/api/users/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
        signal,
      })
        .then((res) => {
          if (res.ok && input) {
            input.value = ""
            return refreshUsers()
          }
          return undefined
        })
        .catch((err) => {
          if (!signal.aborted) log.error("Add custom user error:", err)
        })
    },
    { signal },
  )

  void refreshUsers()
}

export function initSettingsWorkspace(signal: AbortSignal): void {
  initTaskPreferences(signal)
  initBoardPreferences(signal)
  initFeatureToggles(signal)
  initPeopleAndNotifications(signal)
}
