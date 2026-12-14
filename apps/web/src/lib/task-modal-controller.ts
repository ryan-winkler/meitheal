import { effectiveTaskScheduledDate, validateScheduleWindow } from "@meitheal/domain-tasks"
import { enhanceRecurrenceSelect } from "@lib/recurrence-picker"
import { isWorkBlockEligible, parseTaskWorkBlock } from "@domains/tasks/task-work-block"
import { calendarDayFromInput, calendarStartInstant, resolveTimezone } from "./date"
import { formatTaskWorkBlock } from "./work-block-display"
import { dashboardTaskFocus } from "./dashboard-task-focus"
import { safeFetch } from "./safe-fetch"
import { currentTaskApiContext, taskApiHeaders } from "./task-api"
import { deleteVersionedTask, publishTaskTypeChange, saveVersionedTask, sameTaskApiContext, taskRecordVersion, type SavedTaskTypeChange } from "./task-api-client"
import { formatTicketDisplay } from "./task-editor-fields"
import { enhanceDescriptionEditor, renderMarkdownPreviewInto } from "./task-description-editor"
import { loadPillarPrinciplesOptions } from "./task-taxonomy-client"
        import { askAIForTask } from "@domains/ai/ai-context-service";
        import { createClientLogger } from "@lib/client-logger";
        import { shareWorkLink } from "@lib/work-link"
        import { copyToClipboard } from "@lib/clipboard"
        import { singleKeyShortcutsEnabled } from "@lib/single-key-shortcuts"
        import {
          buildTaskPermalink, findKanbanDetailFocus, getLegacyTaskId, type SearchDetailDismissal, type SearchDetailHandoff,
        } from "@lib/task-detail-handoff"
        import { buildIngressPagePath } from "@lib/page-shell-links"
        import { restoreTaskBackgroundUrl, sameTaskLocator, taskDetailPath, ticketIdFromPath, taskBackgroundUrl } from "@lib/task-page-url"
        import { formatTicketKey, parseTicketKey } from "@lib/ticket-key"

        const log = createClientLogger("tasks", "detail-modal");
        import { saveAttachment } from "@domains/offline/offline-store";
        import { confirmDialog } from "@lib/confirm-dialog";
        import { pageLifecycle } from "@lib/page-lifecycle";
        import { onTaskCompleted } from "@lib/gamification-hook";
        import { createTypeIconElement } from "@lib/type-icon-config";
        import { showToast } from "@lib/toast"
        import { loadComments, loadAttachments } from "@lib/controllers/modal-comments-attachments";
        import { initLabelsAndSubtasks } from "@lib/controllers/modal-labels-subtasks";
        import { initCustomFields } from "@lib/controllers/modal-custom-fields";
        import { initRelatedLinks } from "@lib/controllers/modal-related-links";
        import { pendingChecklistSave, showTaskChecklist } from "@lib/controllers/modal-checklist"
        import { notifyInactivityTaskChanged } from "@lib/inactivity-client"
        import { isActiveParticipantProblem } from "@lib/task-participant-problem"
        import { bindCommentEmoji, mountReactions } from "@lib/controllers/modal-reactions"
        import { initModalDeferral } from "@lib/controllers/modal-deferral"
        import { initModalTaskPin } from "@lib/controllers/modal-task-pin"
        import { commentMentionWriteHeaders, readCommentMentionProblem } from "@lib/comment-mention-client"
        import { commentAttemptHeader, commentMentionContextHeader } from "@lib/comment-mentions"
        import { initModalTaskReferences } from "@lib/controllers/modal-task-references"
        import { resolveDescriptionTaskReferences } from "@lib/task-references"
        import { saveNavigationState } from "@lib/ingress-state-persistence"
        import { hasPriorityOverlay } from "@lib/layout-shortcuts-controller"
        import { lockTaskStatusWrite, taskApi, type AssigneeDirectory } from "@lib/task-api-client"
        import { initTaskDetailLayoutEditor, initTicketSectionOrder } from "@lib/task-detail-layout-controller"
        import { browserUuid } from "@lib/browser-uuid"
        import { assigneeFallback } from "@lib/task-assignee-display"
        import { isDoneStatus, normalizeStatus } from "@lib/status-config"

        // Use lifecycle signal for all global listeners in this module
        pageLifecycle.onPageLoad(() => {
          const __signal = pageLifecycle.signal;
          const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null

          // === Task Detail Panel ===
          const tdOverlay = byId(
            "task-detail-overlay",
          ) as HTMLDivElement;
        if (!tdOverlay || tdOverlay.dataset.namedBoard || tdOverlay.dataset.detailController === "ready") return
        tdOverlay.dataset.detailController = "ready"
        let pinnedSession: {
          reconcile: () => void; dirty: boolean; pending: number; queued?: () => void
        } | undefined
        let searchSession: {
          handoff: SearchDetailHandoff
          lifetime: AbortController
          dirty: boolean
          pending: number
          queued?: () => void
        } | undefined
        let boardWithheld = false
        let boardRevoked = false
        let ticketClose: {
          background: string
          arrived: boolean
          reopen?: { start: () => void; discard?: () => void }
        } | undefined
        document.addEventListener("meitheal:board-hidden", () => {
          boardWithheld = true
          discardTicketReopen()
          tdOverlay.hidden = true
          tdOverlay.inert = true
          _modalAbortController?.abort()
          closeTaskReferences()
          if (searchSession?.handoff.signal && !taskLoaded) closeTD("unavailable")
        }, { signal: __signal })
        document.addEventListener("meitheal:board-revoked", event => {
          const boardId = (event as CustomEvent<{ boardId?: string }>).detail?.boardId
          if (boardId && boardId !== currentTaskApiContext()?.boardId) return
          boardRevoked = true
          boardWithheld = true
          discardTicketReopen()
          _modalAbortController?.abort()
          detailGeneration++
          descriptionRenderSequence++
          searchSession?.lifetime.abort()
          searchSession?.handoff.onDismiss("history")
          searchSession = undefined
          pinnedSession = undefined
          currentTaskId = null
          currentTaskVersion = null
          currentTaskActions.clear()
          currentTicketKey = null
          sessionTicketId = null
          currentCommentTarget = null
          taskLoaded = false
          resumeLoadedTask = undefined
          pendingDescriptionSave = undefined
          queuedDescriptionTransition = undefined
          hasChecklistTextDraft = undefined
          taskSaveQueues.clear()
          failedTaskFields.clear()
          pendingAreaWrites.clear()
          commentAttempt = undefined
          _descOriginalValue = ""
          _settingsFields = []
          _previouslyFocused = null
          if (_descSavedTimer !== null) clearTimeout(_descSavedTimer)
          clearTimeout(parentSearchTimer)
          cancelCustomFieldSaves?.()
          closeTaskReferences()
          deferral.opening(false)
          pins.opening()
          for (const field of tdOverlay.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")) field.value = ""
          tdOverlay.hidden = true
          tdOverlay.inert = true
          tdOverlay.classList.remove("active", "closing")
          delete tdOverlay.dataset.openTaskId
          tdOverlay.replaceChildren()
          tdOverlay.remove()
          document.body.style.overflow = ""
          document.body.classList.remove("has-docked-inspector")
        }, { signal: __signal })
        document.addEventListener("meitheal:board-verified", () => {
          if (boardRevoked) return
          boardWithheld = false
          // A new confirmation after unchanged verification gets a fresh lifetime;
          // the cancelled confirmation and its original request remain aborted.
          if (currentTaskId && taskLoaded && _modalAbortController?.signal.aborted) {
            _modalAbortController = new AbortController()
            watchTaskTitle(_modalAbortController.signal)
            resumeLoadedTask?.()
          }
          tdOverlay.hidden = false
          tdOverlay.inert = false
        }, { signal: __signal })
        let detailGeneration = 0
        let cancelCustomFieldSaves: (() => void) | null = null
        let currentTaskKind = "standard_action"
        const KIND_BADGE_LABELS: Record<string, string> = {
          calendar_event: "Event",
          shopping_item: "Shopping",
          routine_instance: "Routine",
          checklist: "Checklist",
          quick_capture: "Quick Capture",
        }
        const dueInput = byId<HTMLInputElement>("td-due-date")!
        const repeat = byId<HTMLSelectElement>("td-recurrence")!
        const repeatAnchor = byId<HTMLSelectElement>("td-recurrence-anchor")!
        const repeatFrom = byId("td-repeat-from")!
        const skipPanel = byId<HTMLDetailsElement>("td-repeat-dates")!
        const skipDate = byId<HTMLSelectElement>("td-skip-date")!
        const skipButton = byId<HTMLButtonElement>("td-skip-button")!
        const skipHint = byId("td-skip-hint")!
        let fixedSchedule = false
        let localRepeat = false
        let savingRepeat = -1
        let savedRule = ""
        let savedAnchor = "due_date"
        let routineDue = false
        let floatingDue = false
        const startInput = byId<HTMLInputElement>("td-start-date")!
        const endInput = byId<HTMLInputElement>("td-end-date")!
        const allDayEl = byId<HTMLInputElement>("td-event-all-day")!
        let floatingEvent = false
        const eventDates = new Map<string, { raw: string, display: string }>()
        const hasOffset = (raw: string) => /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)
        function formatEventInputValue(raw: string, allDay: boolean): string {
          if (!raw) return ""
          if (allDay) return raw.slice(0, 10)
          if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T09:00`
          if (!hasOffset(raw)) return raw.replace(" ", "T")
          const d = new Date(raw)
          if (Number.isNaN(d.getTime())) return ""
          return new Date(d.valueOf() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, -1)
        }
        function restoreEventInput(input: HTMLInputElement, raw: string, allDay: boolean): void {
          input.value = formatEventInputValue(raw, allDay)
          eventDates.set(input.id, { raw, display: input.value })
        }
        function parseEventInputForSave(input: HTMLInputElement, allDay: boolean, floating = floatingEvent): string | null {
          if (!input.value) return null
          const saved = eventDates.get(input.id)
          if (saved?.display === input.value) return saved.raw
          if (allDay || floating || input.type === "date") return input.value
          return new Date(input.value).toISOString()
        }
        function syncDueNote(): void {
          const note = byId("td-due-note")
          if (!note) return
          note.hidden = !dueInput.value || dueInput.type === "date"
          note.textContent = byId("td-event-date-note")?.dataset[floatingDue ? "floating" : "time"] ?? ""
        }
        function syncEventInputsType(allDay: boolean): void {
          const note = byId("td-event-date-note")
          if (note) note.textContent = note.dataset[allDay ? "day" : floatingEvent ? "floating" : "time"] ?? ""
          const prevStart = startInput.value
          const prevEnd = endInput.value
          const sameAllDay = !allDay && /^\d{4}-\d{2}-\d{2}$/.test(prevStart) && prevEnd === prevStart
          for (const inputEl of [startInput, endInput]) {
            const prev = inputEl.value
            inputEl.type = allDay ? "date" : "datetime-local"
            if (!allDay) inputEl.step = "any"
            if (sameAllDay) {
              inputEl.value = inputEl === endInput ? `${prevStart}T10:00` : `${prevStart}T09:00`
            } else if (prev) {
              inputEl.value = formatEventInputValue(prev, allDay)
            }
          }
        }
        const deferral = initModalDeferral(tdOverlay, __signal)
        const pins = initModalTaskPin(tdOverlay, __signal, () => { if (pinnedSession) pinnedSession.dirty = true })
        const closeTaskReferences = initModalTaskReferences(tdOverlay, __signal)
        const tdClose = document.getElementById("td-close")
        const tdPanel = document.getElementById("task-detail-panel")
        const tdResizeHandle = document.getElementById("td-resize-handle")
        const SIDEBAR_WIDTH_KEY = "meitheal:task-sidebar-width:v1"
        const DEFAULT_SIDEBAR_WIDTH = 420
        const MIN_SIDEBAR_WIDTH = 360
        const maxSidebarWidth = () => Math.max(MIN_SIDEBAR_WIDTH, Math.min(840, window.innerWidth - MIN_SIDEBAR_WIDTH))
        const clampSidebarWidth = (w: number) => Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxSidebarWidth(), Math.round(w)))
        const applySidebarWidth = (width: number, persist: boolean) => {
          const clamped = clampSidebarWidth(width)
          document.documentElement.style.setProperty("--task-inspector-width", `${clamped}px`)
          if (tdResizeHandle) {
            tdResizeHandle.setAttribute("aria-valuemax", String(maxSidebarWidth()))
            tdResizeHandle.setAttribute("aria-valuenow", String(clamped))
          }
          if (persist) {
            try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped)) } catch { /* ignore storage errors */ }
          }
          return clamped
        }
        const readStoredSidebarWidth = (): number | null => {
          try {
            const raw = Number.parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY) ?? "", 10)
            return Number.isFinite(raw) && raw >= MIN_SIDEBAR_WIDTH ? raw : null
          } catch { return null }
        }
        if (tdResizeHandle) {
          let dragStartX = 0
          let dragStartWidth = DEFAULT_SIDEBAR_WIDTH
          let activeWidth = readStoredSidebarWidth() ?? DEFAULT_SIDEBAR_WIDTH
          if (readStoredSidebarWidth() !== null) applySidebarWidth(activeWidth, false)
          tdResizeHandle.addEventListener("pointerdown", (e) => {
            if (!document.body.classList.contains("has-docked-inspector")) return
            dragStartX = e.clientX
            dragStartWidth = tdOverlay.getBoundingClientRect().width || DEFAULT_SIDEBAR_WIDTH
            activeWidth = dragStartWidth
            tdResizeHandle.setAttribute("data-resizing", "")
            tdResizeHandle.setPointerCapture?.(e.pointerId)
            e.preventDefault()
          }, { signal: __signal })
          tdResizeHandle.addEventListener("pointermove", (e) => {
            if (!tdResizeHandle.hasAttribute("data-resizing")) return
            activeWidth = applySidebarWidth(dragStartWidth + (dragStartX - e.clientX), false)
          }, { signal: __signal })
          const finishDrag = () => {
            if (!tdResizeHandle.hasAttribute("data-resizing")) return
            tdResizeHandle.removeAttribute("data-resizing")
            applySidebarWidth(activeWidth, true)
          }
          tdResizeHandle.addEventListener("pointerup", finishDrag, { signal: __signal })
          tdResizeHandle.addEventListener("pointercancel", finishDrag, { signal: __signal })
          tdResizeHandle.addEventListener("dblclick", () => {
            activeWidth = DEFAULT_SIDEBAR_WIDTH
            document.documentElement.style.removeProperty("--task-inspector-width")
            tdResizeHandle.setAttribute("aria-valuenow", String(DEFAULT_SIDEBAR_WIDTH))
            try { localStorage.removeItem(SIDEBAR_WIDTH_KEY) } catch { /* ignore */ }
          }, { signal: __signal })
          tdResizeHandle.addEventListener("keydown", (e) => {
            if (!document.body.classList.contains("has-docked-inspector")) return
            const step = e.shiftKey ? 64 : 24
            const cur = tdOverlay.getBoundingClientRect().width || readStoredSidebarWidth() || DEFAULT_SIDEBAR_WIDTH
            if (e.key === "ArrowLeft") { e.preventDefault(); activeWidth = applySidebarWidth(cur + step, true) }
            else if (e.key === "ArrowRight") { e.preventDefault(); activeWidth = applySidebarWidth(cur - step, true) }
            else if (e.key === "Home") { e.preventDefault(); activeWidth = applySidebarWidth(MIN_SIDEBAR_WIDTH, true) }
            else if (e.key === "End") { e.preventDefault(); activeWidth = applySidebarWidth(maxSidebarWidth(), true) }
          }, { signal: __signal })
          window.addEventListener("resize", () => {
            const stored = readStoredSidebarWidth()
            if (stored !== null) applySidebarWidth(stored, false)
          }, { signal: __signal })
        }
        const tdHeading = document.getElementById("td-task-heading")
        const toolbarTitle = byId("td-toolbar-title")
        const tdActions = document.getElementById("td-task-actions")
        const tdTitleInput = tdPanel?.querySelector<HTMLTextAreaElement>("#td-title")
        const statusSelect = document.querySelector<HTMLSelectElement>("#td-status")
        const typeSelect = byId<HTMLSelectElement>("td-task-type")
        const doneButton = document.querySelector<HTMLButtonElement>("#td-toggle-done")
        const promoteButton = byId<HTMLButtonElement>("td-toggle-promote")
        const deleteButton = document.querySelector<HTMLButtonElement>("#td-delete")
        const tdError = byId("td-load-error")
        const copyFallback = byId("td-copy-link-fallback")
        const copyValue = document.querySelector<HTMLInputElement>("#td-copy-link-value")
        const commentInput = document.querySelector<HTMLTextAreaElement>("#td-comment-input")
        const commentButton = document.querySelector<HTMLButtonElement>("#td-comment-submit")
        const commentError = byId("td-comment-error")
        let currentTaskId: string | null = null;
        let currentTaskVersion: number | null = null
        const currentTaskActions = new Set<string>()
        let taskSaveConflict = false
        let pendingPromotionGeneration: number | undefined
        const failedTaskFields = new Set<string>()
        const taskSaveQueues = new Map<string, Promise<void>>()
        let sessionTicketId: string | null = null
        let currentTicketKey: string | null = null
        let pendingDescriptionSave: Promise<boolean> | undefined
        let hasChecklistTextDraft: ((() => boolean) & { getRaw?: () => string }) | undefined
        let flushPendingCustomFieldsSave: (() => Promise<void>) | undefined
        let checklistAbortController: AbortController | null = null
        let queuedDescriptionTransition: (() => void) | undefined
        let currentCommentTarget: string | null = null
        let postingComment: AbortSignal | undefined
        let _modalAbortController: AbortController | null = null;
        __signal.addEventListener("abort", () => {
          _modalAbortController?.abort()
          discardTicketReopen()
          ticketClose = undefined
          searchSession?.lifetime.abort()
          searchSession?.handoff.onDismiss("history")
          searchSession = undefined
          delete tdOverlay.dataset.detailController
        }, { once: true })
        let _isPopulating = false;
        // P3-4/P22: Focus management — restore focus to trigger element on panel close
        let _previouslyFocused: Element | null = null;
        let _settingsFields: Array<{
          name: string;
          type: string;
          options?: string[];
        }> = [];
        const RICE_KEYS = ["Reach", "Impact", "Confidence", "Effort"];
        const savedDrawer = history.state?.ticketDrawer
        const savedBackground = history.state?.ticketBackground
        const savedSession = savedDrawer?.pushed && typeof savedDrawer.session === "string" &&
          ticketIdFromPath(location.pathname, window.__ingress_path) !== null ? savedDrawer.session : null
        const savedEntry = savedSession && typeof savedBackground === "string" && savedBackground.startsWith(savedSession + "-")
          ? Number(savedBackground.slice(savedSession.length + 1)) : 0
        const restoreSession = Number.isSafeInteger(savedEntry) && savedEntry > 0
        const drawerSession = restoreSession && savedSession ? savedSession : browserUuid()
        let drawerEntry = restoreSession ? savedEntry : 0
        tdOverlay.dataset.ticketHistorySession = drawerSession

        const dockMedia = window.matchMedia("(min-width: 1440px)")
        const scroller = byId("td-loaded-content")
        const sections = byId("td-sections")!
        const updateSectionOrder = initTicketSectionOrder(sections, __signal)
        const focusToggle = document.querySelector<HTMLButtonElement>("#td-toggle-focus")
        const layoutToggle = document.querySelector<HTMLButtonElement>("#td-toggle-layout")
        const layoutPanel = byId("td-layout-panel")
        const loadedActions = tdOverlay.querySelector<HTMLElement>("[data-td-loaded-actions]")
        let layoutEditorMounted = false
        let layoutScrollTop = 0
        let focusMode = false
        let taskLoaded = false
        let resumeLoadedTask: (() => void) | undefined

        function setInspectorAriaLabel(label: string) {
          tdOverlay.setAttribute("aria-label", label)
          tdPanel?.setAttribute("aria-label", label)
        }

        function syncInspectorDockMode() {
          const isOpen = tdOverlay.classList.contains("active") && !tdOverlay.classList.contains("closing")
          const docked = isOpen && !focusMode && dockMedia.matches
          document.body.classList.toggle("has-docked-inspector", docked)
          tdOverlay.toggleAttribute("data-focus-mode", focusMode)
          tdPanel?.setAttribute("role", docked ? "region" : "dialog")
          if (docked) tdPanel?.removeAttribute("aria-modal")
          else tdPanel?.setAttribute("aria-modal", "true")
          document.body.style.overflow = isOpen && !docked ? "hidden" : ""
          if (loadedActions) loadedActions.hidden = !taskLoaded && !focusMode
          if (layoutToggle) layoutToggle.hidden = !taskLoaded
          syncTaskActionControls()
          const label = focusToggle?.querySelector("span")
          if (label && focusToggle) {
            label.textContent = (focusMode ? focusToggle.dataset.exitLabel : focusToggle.dataset.enterLabel) ?? ""
          }
        }

        function watchTaskTitle(signal: AbortSignal) {
          if (!tdTitleInput || !scroller || !toolbarTitle || !("IntersectionObserver" in window)) return
          const observer = new IntersectionObserver(entries => {
            const entry = entries.at(-1)
            if (signal.aborted || !entry) return
            const above = !entry.isIntersecting && entry.rootBounds && entry.boundingClientRect.bottom < entry.rootBounds.top
            toolbarTitle.textContent = above ? tdTitleInput.dataset.savedTitle ?? "" : ""
          }, { root: scroller })
          observer.observe(tdTitleInput)
          signal.addEventListener("abort", () => {
            observer.disconnect()
            toolbarTitle.textContent = ""
          }, { once: true })
        }

        function resizeTitle(): void {
          if (!tdTitleInput?.getClientRects().length) return
          tdTitleInput.style.height = "auto"
          tdTitleInput.style.height = `${tdTitleInput.scrollHeight + 2}px`
        }

        function setFocusMode(expanded: boolean): void {
          const viewport = scroller?.getBoundingClientRect()
          const isVisible = (element: Element) => {
            const rect = element.getBoundingClientRect()
            return viewport && rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom
          }
          const active = document.activeElement
          const anchor = active && scroller?.contains(active) && isVisible(active) ? active :
            [...sections.children].find(isVisible)
          const offset = anchor && viewport ? anchor.getBoundingClientRect().top - viewport.top : 0
          focusMode = expanded
          tdOverlay.setAttribute("data-focus-used", "")
          syncInspectorDockMode()
          resizeTitle()
          if (scroller && anchor) {
            const rect = anchor.getBoundingClientRect()
            const view = scroller.getBoundingClientRect()
            const margin = Math.min(32, rect.height, view.height)
            const usableOffset = Math.max(margin - rect.height, Math.min(offset, view.height - margin))
            scroller.scrollTop += rect.top - view.top - usableOffset
          }
          if (!tdPanel?.contains(document.activeElement)) focusToggle?.focus({ preventScroll: true })
        }

        // A pointer toggle can be used mid-edit without blurring the active input.
        focusToggle?.addEventListener("mousedown", event => {
          const active = document.activeElement
          if (event.button === 0 && scroller?.contains(active) && active?.matches("input, textarea, [contenteditable]")) {
            event.preventDefault()
          }
        }, { signal: __signal })
        focusToggle?.addEventListener("click", () => setFocusMode(!focusMode), { signal: __signal })

        function setLayoutPanel(open: boolean): void {
          if (!layoutPanel || !layoutToggle || !scroller) return
          if (open) {
            layoutScrollTop = scroller.scrollTop
            const editor = layoutPanel.querySelector<HTMLElement>("[data-task-layout-editor]")
            if (editor && !layoutEditorMounted) {
              initTaskDetailLayoutEditor(editor, __signal)
              layoutEditorMounted = true
            }
          }
          const wasFocused = layoutPanel.contains(document.activeElement)
          layoutPanel.hidden = !open
          layoutToggle.setAttribute("aria-expanded", String(open))
          scroller.scrollTop = open ? 0 : layoutScrollTop
          if (!open && wasFocused) layoutToggle.focus({ preventScroll: true })
        }

        layoutToggle?.addEventListener("click", () => setLayoutPanel(Boolean(layoutPanel?.hidden)), { signal: __signal })
        dockMedia.addEventListener("change", syncInspectorDockMode, { signal: __signal })
        window.addEventListener("resize", resizeTitle, { passive: true, signal: __signal })
        __signal.addEventListener("abort", () => {
          document.body.classList.remove("has-docked-inspector")
          tdOverlay.removeAttribute("data-focus-mode")
          tdOverlay.removeAttribute("data-focus-used")
          tdPanel?.setAttribute("role", "dialog")
          tdPanel?.setAttribute("aria-modal", "true")
        }, { once: true })

        function beginScopedWrite() {
          const search = searchSession
          const session = pinnedSession ?? search
          if (!session) return undefined
          session.pending++
          session.dirty = true
          return {
            signal: AbortSignal.any([__signal, AbortSignal.timeout(7_000)]),
            finish() {
              if (--session.pending !== 0) return
              const next = session.queued
              delete session.queued
              if (search && search !== searchSession && !__signal.aborted) {
                deferral.reconcileSearch()
                return
              }
              if (next && !__signal.aborted && session === (pinnedSession ?? searchSession)) queueMicrotask(next)
            },
          }
        }

        function waitForDetailWrites(next: () => void): boolean {
          const generation = detailGeneration
          const run = () => { if (generation === detailGeneration) next() }
          const session = pinnedSession ?? searchSession
          if (session?.pending) {
            session.queued = run
            return true
          }
          return deferral.waitForWrite(run) || pins.waitForWrite(run)
        }

        function setTaskLocation(taskId: string | null, replace = false, commentTarget: string | null = null) {
          if (pinnedSession || searchSession) return
          const url = new URL(window.location.href)
          const ticket = ticketIdFromPath(url.pathname, window.__ingress_path)
          if (taskId) {
            const locator = currentTicketKey !== null && sameTaskLocator(taskId, currentTaskId, currentTicketKey) ? currentTicketKey : taskId
            const target = new URL(buildIngressPagePath(taskDetailPath(locator)), url.origin)
            if (commentTarget !== null) target.searchParams.set("comment", commentTarget)
            if (target.href === url.href) return
            if (ticket !== null) {
              history.replaceState(history.state, "", target)
              saveNavigationState()
              return
            }
            const legacy = url.searchParams.has("open") || url.searchParams.has("ticket") || getLegacyTaskId(url.hash) !== null
            url.searchParams.delete("open")
            url.searchParams.delete("ticket")
            url.searchParams.delete("comment")
            if (getLegacyTaskId(url.hash) !== null) url.hash = ""
            const state = { ...history.state, ticketDrawer: { returnTo: url.href, session: drawerSession, pushed: !legacy && !replace } }
            if (legacy || replace) history.replaceState(state, "", target)
            else {
              const ticketBackground = `${drawerSession}-${++drawerEntry}`
              history.replaceState({ ...history.state, ticketBackground }, "")
              history.pushState({ ...state, ticketBackground }, "", target)
            }
            saveNavigationState()
          } else if (ticket !== null) {
            if (history.state?.ticketDrawer?.pushed) {
              const background = history.state.ticketBackground
              if (typeof background === "string" && background.startsWith(drawerSession + "-")) {
                ticketClose = { background, arrived: false }
              }
              history.back()
            } else {
              history.replaceState(history.state, "", taskBackgroundUrl(url))
              saveNavigationState()
            }
          } else if (url.searchParams.has("open") || url.searchParams.has("ticket") || getLegacyTaskId(url.hash) !== null) {
            url.searchParams.delete("open")
            url.searchParams.delete("ticket")
            url.searchParams.delete("comment")
            if (getLegacyTaskId(url.hash) !== null) url.hash = ""
            history.replaceState(history.state, "", url)
            saveNavigationState()
          }
        }

        function reopenAfterTicketClose() {
          const close = ticketClose
          if (!close?.arrived || tdOverlay.classList.contains("active")) return
          if (!close.reopen) {
            ticketClose = undefined
            return
          }
          // Finish this traversal's popstate and hashchange before opening again.
          window.setTimeout(() => {
            if (ticketClose !== close) return
            ticketClose = undefined
            close.reopen?.start()
          }, 0)
        }

        function discardTicketReopen() {
          const reopen = ticketClose?.reopen
          if (ticketClose) delete ticketClose.reopen
          reopen?.discard?.()
        }

        function queueTicketReopen(close: NonNullable<typeof ticketClose>, start: () => void, discard?: () => void) {
          const pending = close.reopen
          close.reopen = { start, discard }
          pending?.discard?.()
        }

        const pendingAreaWrites = new Map<string, Promise<string | null>>()
        let changedAreaTask: string | null = null

        function reconcileAreaGrouping() {
          if (!changedAreaTask || __signal.aborted) return
          changedAreaTask = null
          document.dispatchEvent(new CustomEvent("kanban:detail-changed", { detail: "area" }))
        }

        let epicGroupingDirty = false
        function reconcileEpicGrouping() {
          if (!epicGroupingDirty || __signal.aborted) return
          epicGroupingDirty = false
          document.dispatchEvent(new Event("meitheal:task-hierarchy-changed"))
        }

        function waitForDescriptionWrite(next: () => void): boolean {
          if (!descEditContainer?.classList.contains("hidden")) descEditor?.flushToTextarea()
          const dirty = currentTaskId && !descEditContainer?.classList.contains("hidden") &&
            tdDescription.value !== _descOriginalValue
          if (!pendingDescriptionSave && !dirty) return false
          if (dirty && _isPopulating) {
            queuedDescriptionTransition = next
            return true
          }
          const generation = detailGeneration
          const write = pendingDescriptionSave ?? exitDescEdit(true)
          void write.then(saved => {
            if (saved && !__signal.aborted && generation === detailGeneration) next()
          })
          return true
        }

        function waitForChecklistTextWrite(next: () => void): boolean {
          if (!currentTaskId) return false
          const active = document.activeElement
          if (active instanceof HTMLTextAreaElement && active.closest("#td-checklists")) active.blur()
          if (!hasChecklistTextDraft?.()) return false
          const write = pendingChecklistSave(currentTaskId)
          if (!write) {
            byId("td-checklist-recover")?.focus()
            return true
          }
          const generation = detailGeneration
          void write.then(saved => {
            if (saved && !__signal.aborted && !boardWithheld && generation === detailGeneration) next()
          })
          return true
        }

        function closeTD(reason: SearchDetailDismissal = "dismiss", updateLocation = true) {
          const search = searchSession
          const immediate = (reason === "history" || reason === "unavailable") && Boolean(search)
          if (!tdOverlay?.classList.contains("active") || (!immediate && tdOverlay.classList.contains("closing"))) return
          if (!immediate && waitForDetailWrites(() => closeTD(reason, updateLocation))) return
          if (waitForDescriptionWrite(() => closeTD(reason, updateLocation))) return
          if (!immediate && waitForChecklistTextWrite(() => closeTD(reason, updateLocation))) return
          void flushPendingCustomFieldsSave?.()
          const closing = ++detailGeneration
          const previousCard = _previouslyFocused?.closest<HTMLElement>(".kanban-card")
          const previousDay = _previouslyFocused?.closest<HTMLElement>(".cal-cell")?.dataset.date
          const previousCompletion = _previouslyFocused instanceof HTMLAnchorElement &&
            _previouslyFocused.hasAttribute("data-today-completion") ? _previouslyFocused.dataset.taskDetailLink : undefined
          closeTaskReferences()
          search?.lifetime.abort()
          deferral.opening(false)
          pins.opening()
          // Abort any in-flight fetches
          if (_modalAbortController) { _modalAbortController.abort(); _modalAbortController = null; }
          cancelCustomFieldSaves?.()
          currentTaskId = null;
          hasChecklistTextDraft = undefined
          delete tdOverlay.dataset.openTaskId
          document.dispatchEvent(new CustomEvent("meitheal:ha-location-task"))
          sessionTicketId = null
          currentTicketKey = null
          pendingDescriptionSave = undefined
          queuedDescriptionTransition = undefined
          taskLoaded = false
          resumeLoadedTask = undefined
          currentCommentTarget = null
          if (updateLocation) setTaskLocation(null)

          const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

          const finishClose = () => {
            if (closing !== detailGeneration || currentTaskId !== null || !tdOverlay.classList.contains("active")) return
            tdOverlay.classList.remove("active", "closing");
            focusMode = false
            tdOverlay.removeAttribute("data-focus-used")
            if (layoutPanel && !layoutPanel.hidden) setLayoutPanel(false)
            syncInspectorDockMode();
            // P3-4: Restore focus to the element that triggered the panel
            const cardScope = byId("kanban-board") ?? byId("task-list")
            const origin = _previouslyFocused?.hasAttribute("data-dashboard-task") ? dashboardTaskFocus(_previouslyFocused)
              : _previouslyFocused?.isConnected ? _previouslyFocused
              : _previouslyFocused?.id ? byId(_previouslyFocused.id)
              : previousCard && cardScope && _previouslyFocused ? findKanbanDetailFocus(cardScope, _previouslyFocused)
              : previousDay ? document.querySelector<HTMLElement>(`.cal-cell[data-date="${CSS.escape(previousDay)}"]`) ??
                document.querySelector<HTMLElement>("#calendar-shell .cal-today-btn")
              : previousCompletion ? Array.from(document.querySelectorAll<HTMLElement>(
                `.today-section__list a[data-task-detail-link="${CSS.escape(previousCompletion)}"]`,
              )).find(link => !link.closest("[hidden], [inert], .filtered-out")) : null
            if (!search && origin instanceof HTMLElement && origin !== document.body &&
                !origin.closest("[hidden], [inert], .filtered-out")) {
              origin.focus()
            } else if (!search) {
              document.querySelector<HTMLElement>('[data-view-tab][aria-current="page"], #triage-heading, #deferred-heading, #pinned-heading, #today-filter-status')?.focus()
            }
            _previouslyFocused = null
            const closed = pinnedSession
            pinnedSession = undefined
            searchSession = undefined
            const deferralChanged = deferral.closed(Boolean(closed), Boolean(search))
            if (closed && (closed.dirty || deferralChanged)) closed.reconcile()
            if (search?.dirty && !search.pending && !deferralChanged) deferral.reconcileSearch()
            search?.handoff.onDismiss(reason, search.dirty || deferralChanged)
            reconcileAreaGrouping()
            reconcileEpicGrouping()
            document.dispatchEvent(new Event("meitheal:task-detail-closed"))
            reopenAfterTicketClose()
          };

          if (reducedMotion || immediate || focusMode || document.body.classList.contains("has-docked-inspector")) {
            finishClose();
            return;
          }

          tdOverlay.classList.add("closing");
          const panel = byId("task-detail-panel");
          if (panel) {
            const onEnd = () => { panel.removeEventListener("animationend", onEnd); finishClose(); };
            panel.addEventListener("animationend", onEnd, { once: true, signal: __signal });
            // Safety fallback — never leave modal stuck
            setTimeout(() => { panel.removeEventListener("animationend", onEnd); finishClose(); }, 300);
          } else {
            finishClose();
          }
        }

        function statusAllowed(next: string): boolean {
          const previous = statusSelect?.dataset.savedStatus ?? "pending"
          const laneStatus = statusSelect?.querySelector<HTMLOptionElement>(`option[value="${CSS.escape(next)}"]`)?.dataset.statusMeaning ?? next
          return currentTaskActions.has("edit") &&
            (!(isDoneStatus(laneStatus) || isDoneStatus(previous)) || currentTaskActions.has("complete")) &&
            (normalizeStatus(laneStatus) !== "archived" || currentTaskActions.has("delete"))
        }

        function syncTaskActionControls() {
          const editable = taskLoaded && !_isPopulating && currentTaskActions.has("edit")
          if (tdTitleInput) tdTitleInput.readOnly = !editable
          dueInput.disabled = !editable || routineDue
          repeat.disabled = !editable || !localRepeat || savingRepeat === detailGeneration
          repeatFrom.hidden = !localRepeat || !savedRule
          skipPanel.hidden = !editable || repeatFrom.hidden || !fixedSchedule || savedAnchor !== "due_date"
          if (skipPanel.hidden) skipPanel.open = false
          repeatAnchor.disabled = !editable || repeatFrom.hidden || savingRepeat === detailGeneration
          for (const input of [startInput, endInput, allDayEl]) input.disabled = !editable
          if (typeSelect) typeSelect.disabled = !editable
          if (promoteButton) promoteButton.disabled = !editable || pendingPromotionGeneration === detailGeneration
          if (statusSelect) {
            statusSelect.disabled = !editable
            for (const option of statusSelect.options) option.disabled = !statusAllowed(option.value)
          }
          if (doneButton) {
            doneButton.hidden = !taskLoaded || !currentTaskActions.has("complete")
            doneButton.disabled = !editable || !currentTaskActions.has("complete")
          }
          if (deleteButton) {
            deleteButton.hidden = !taskLoaded || !currentTaskActions.has("delete")
            deleteButton.disabled = _isPopulating || deleteButton.hidden
          }
        }

        function setStatusBusy(busy: boolean) {
          for (const control of [statusSelect, doneButton]) {
            if (busy) control?.setAttribute("aria-disabled", "true")
            else control?.removeAttribute("aria-disabled")
          }
        }

        function renderSavedStatus(status: string) {
          if (statusSelect) {
            statusSelect.value = status
            statusSelect.dataset.savedStatus = status
          }
          if (doneButton) doneButton.textContent = isDoneStatus(status) ? "Mark as Undone" : "Mark as Done"
          syncTaskActionControls()
        }

        document.addEventListener("meitheal:today-status-committed", event => {
          const { id, status } = (event as CustomEvent<{ id: string; status: string }>).detail
          if (currentTaskId === id) renderSavedStatus(status)
        }, { signal: __signal })

        function renderSavedType(taskType: string) {
          if (typeSelect) {
            typeSelect.value = taskType
            typeSelect.dataset.savedTaskType = taskType
          }
          const icon = byId("td-type-icon")
          if (icon) {
            icon.replaceChildren(createTypeIconElement(taskType, 16, currentTaskKind))
            icon.title = KIND_BADGE_LABELS[currentTaskKind] ?? (taskType.charAt(0).toUpperCase() + taskType.slice(1))
          }
        }

        function displayPlan(task: Record<string, unknown> | null) {
          const button = byId<HTMLButtonElement>("td-work-block")
          const link = byId<HTMLAnchorElement>("td-work-block-status")
          if (!button || !link) return
          button.hidden = link.hidden = true
          delete button.dataset.workBlockTask
          link.removeAttribute("href")
          link.textContent = ""
          const label = button.querySelector("span")
          const i18n = window.mI18n
          if (!label || !i18n || !task || !isWorkBlockEligible({
            status: String(task.status), task_kind: String(task.task_kind), deferred_at: task.deferred_at == null ? null : 1,
          })) return
          const block = parseTaskWorkBlock(task.time_block_start, task.time_block_end)
          const context = currentTaskApiContext()
          if (!context || task.board_id !== context.boardId || task.id !== currentTaskId) return
          if (currentTaskActions.has("edit")) {
            button.dataset.workBlockTask = String(task.id)
            button.hidden = false
            label.textContent = i18n.get(block ? "work_block.move" : "work_block.open")
          }
          if (!block) return
          const zone = resolveTimezone(window.mSettings?.timezone)
          const day = calendarDayFromInput(block.start, zone)
          const key = document.querySelector<HTMLMetaElement>('meta[name="meitheal-board-key"]')?.content ?? context.boardId
          link.href = buildIngressPagePath(`/boards/${encodeURIComponent(key)}?view=calendar&calView=day&date=${day}`, "calendar")
          link.textContent = i18n.get("work_block.saved").replace("{time}",
            formatTaskWorkBlock(block, zone, i18n.locale === "ga" ? "ga-IE" : "en-IE", true))
          link.hidden = false
        }

        document.addEventListener("meitheal:work-block-current", event => {
          const { task, previousVersion } = (event as CustomEvent).detail ?? {}
          if (!taskLoaded || boardWithheld || !task || currentTaskId !== task.id) return
          const version = taskRecordVersion(task)
          if (version === null || version < (currentTaskVersion ?? 0)) return
          if (currentTaskVersion === previousVersion) currentTaskVersion = version
          else if (currentTaskVersion !== version) {
            taskSaveConflict = true
            showTaskWriteConflict()
          }
          displayPlan(task)
        }, { signal: __signal })

        document.addEventListener("meitheal:task-type-changed", event => {
          const { taskId, taskType, version, previousVersion, status } = (event as CustomEvent<SavedTaskTypeChange>).detail ?? {}
          if (!taskLoaded || boardWithheld || currentTaskId !== taskId ||
              typeof version !== "number" || version < (currentTaskVersion ?? 0)) return

          // Rebase local edits only when the card and the Inspector started from the same saved version.
          if (currentTaskVersion === previousVersion) currentTaskVersion = version
          renderSavedType(taskType)
          if (typeof status === "string") renderSavedStatus(status)
        }, { signal: __signal })

        async function openTaskDetail(taskId: string, commentTarget: string | null = null, search?: SearchDetailHandoff, updateLocation: boolean | "resolve" = true, opener?: HTMLAnchorElement) {
          if (boardWithheld || !tdOverlay?.isConnected || __signal.aborted || search?.signal?.aborted) return search?.onDismiss("history")
          // A close's Back traversal can arrive after this open was requested.
          if (ticketClose) {
            queueTicketReopen(ticketClose, () => { void openTaskDetail(taskId, commentTarget, search, updateLocation, opener) },
              search ? () => search.onDismiss("history") : undefined)
            return
          }
          const newSession = !tdOverlay.classList.contains("active")
          if (search && !newSession) {
            search.onDismiss("history")
            return
          }
          const requestedTicket = parseTicketKey(taskId)
          const sameTicket = !newSession && sameTaskLocator(taskId, sessionTicketId ?? currentTaskId, currentTicketKey)
          if (!sameTicket && waitForDescriptionWrite(() => {
            void openTaskDetail(taskId, commentTarget, search, updateLocation, opener)
          })) return
          if (sameTicket && pendingDescriptionSave) {
            const generation = detailGeneration
            await pendingDescriptionSave
            if (__signal.aborted || generation !== detailGeneration) return
            return openTaskDetail(taskId, commentTarget, search, updateLocation, opener)
          }
          if (waitForDetailWrites(() => { void openTaskDetail(taskId, commentTarget, search, updateLocation, opener) })) return
          if (waitForChecklistTextWrite(() => { void openTaskDetail(taskId, commentTarget, search, updateLocation, opener) })) return
          void flushPendingCustomFieldsSave?.()
          if (search) searchSession = { handoff: search, lifetime: new AbortController(), dirty: false, pending: 0 }
          detailGeneration++
          failedTaskFields.clear()
          const loadedGeneration = detailGeneration
          resumeLoadedTask = undefined
          closeTaskReferences()
          deferral.opening(newSession)
          pins.opening()
          // P3-4: Store focus origin for restore on close
          if (newSession) _previouslyFocused = search ? null : opener?.dataset.dashboardTask ? opener : document.activeElement
          delete tdOverlay.dataset.openTaskId
          document.dispatchEvent(new CustomEvent("meitheal:ha-location-task"))
          currentTaskId = taskId
          hasChecklistTextDraft = undefined
          currentTaskVersion = null
          currentTaskActions.clear()
          displayPlan(null)
          if (!sameTicket) {
            labelsApi.resetChild()
            sessionTicketId = null
            currentTicketKey = null
            pendingDescriptionSave = undefined
          }
          taskLoaded = false
          currentCommentTarget = commentTarget
          tdOverlay.dataset.openTaskId = taskId
          if (updateLocation === true) setTaskLocation(taskId, false, commentTarget)
          if (_modalAbortController) _modalAbortController.abort();
          _modalAbortController = new AbortController();
          const modalSignal = _modalAbortController.signal
          byId("td-ai-response")?.remove()
          _isPopulating = true;
          syncTaskActionControls()
          statusSelect?.removeAttribute("data-saved-status")
          setStatusBusy(false)
          const areaField = document.querySelector<HTMLSelectElement>("#td-area")
          const ticketKey = formatTicketKey(requestedTicket)
          const areaWriteAtOpen = pendingAreaWrites.get(taskId) ?? (ticketKey ? pendingAreaWrites.get(ticketKey) : undefined)
          let areaFieldReady = false
          if (areaField) {
            areaField.disabled = true
            areaField.replaceChildren()
          }
          const projectField = document.querySelector<HTMLSelectElement>("#td-project")
          let projectFieldReady = false
          if (projectField) projectField.disabled = true
          const assignSelect = document.querySelector<HTMLSelectElement>("#td-assigned-to")
          let assigneeReady = false
          if (assignSelect) assignSelect.disabled = true
          if (!sameTicket) {
            focusMode = false
            tdOverlay.removeAttribute("data-focus-used")
            if (layoutPanel && !layoutPanel.hidden) setLayoutPanel(false)
            for (const section of sections.querySelectorAll<HTMLDetailsElement>(":scope > details")) {
              section.open = section.dataset.layoutItem !== "activity"
            }
            updateSectionOrder()
            if (scroller) scroller.scrollTop = 0
          }
          if (commentTarget !== null) {
            const comments = sections.querySelector<HTMLDetailsElement>("#td-section-comments")
            if (comments) comments.open = true
          }
          tdOverlay.classList.remove("closing")
          tdOverlay.classList.add("active");
          syncInspectorDockMode();
          tdClose?.focus()
          reconcileAreaGrouping()
          // Set dynamic aria-label for screen readers
          setInspectorAriaLabel(`Task detail: loading...`);
          // Show skeleton, hide loaded content
          const tdSkeleton = byId("td-skeleton");
          const tdLoaded = byId("td-loaded-content");
           if (tdSkeleton) tdSkeleton.style.display = "";
           if (tdLoaded) tdLoaded.classList.add("hidden");
           tdHeading?.classList.add("invisible")
           tdActions?.setAttribute("hidden", "")
           tdError?.setAttribute("hidden", "")
           copyFallback?.setAttribute("hidden", "")

          function showTaskError(unavailable: boolean) {
            if (searchSession?.handoff.signal) return closeTD("unavailable")
            currentTaskId = null
            _isPopulating = false
            if (tdSkeleton) tdSkeleton.style.display = "none"
            setInspectorAriaLabel("Task detail")
            if (tdError) {
              tdError.textContent = (unavailable ? tdError.dataset.unavailable : tdError.dataset.failed) ?? null
              tdError.hidden = false
            }
          }

          try {
            if (!taskId.trim() || taskId === "." || taskId === "..") {
              showTaskError(true)
              return
            }
            const pendingChecklist = pendingChecklistSave(taskId)
            if (pendingChecklist) {
              await pendingChecklist
              if (modalSignal.aborted) return
            }
            if (areaWriteAtOpen) {
              await areaWriteAtOpen
              if (modalSignal.aborted) return
            }
            const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, { // nosemgrep
              signal: modalSignal,
              ...(pendingChecklist || areaWriteAtOpen ? { cache: "no-store" } : {}),
            })
            if (modalSignal.aborted) return
            if (!res.ok) {
              if (searchSession?.handoff.signal && [401, 403, 404, 409].includes(res.status)) {
                // A missing ticket and a Board that is no longer visible can
                // both return 404. Recheck before exposing the draft again.
                window.dispatchEvent(new Event("meitheal:verify-capture"))
                if (modalSignal.aborted) return
              }
              showTaskError([401, 403, 404].includes(res.status))
              return
            }
            const t = (await res.json()) as Record<string, unknown>
            if (modalSignal.aborted) return
            if (!t.id || (requestedTicket !== null && requestedTicket !== Number(t.ticket_number))) {
              showTaskError(false)
              return
            }
            if (Array.isArray(t.actions)) {
              for (const action of t.actions) {
                if (action === "edit" || action === "complete" || action === "delete") currentTaskActions.add(action)
              }
            }
            taskId = String(t.id)
            currentTaskId = taskId
            tdOverlay.dataset.openTaskId = taskId
            currentTaskVersion = taskRecordVersion(t)
            displayPlan(t)
            taskSaveConflict = false
            byId("td-write-conflict")?.remove()
            document.dispatchEvent(new CustomEvent("meitheal:ha-location-task", { detail: taskId }))
            sessionTicketId = taskId
            currentTicketKey = typeof t.ticket_key === "string" ? t.ticket_key : null
            if (updateLocation) setTaskLocation(taskId, true, commentTarget)

            // Start independent inspector reads together. Each field keeps its own fallback.
            const requestOptions = { signal: modalSignal }
            const lanes = fetch("/api/lanes", requestOptions)
            const backlogModeSetting = fetch("/api/settings?key=backlog_mode", requestOptions)
            const areas = areaField ? fetch("/api/areas", requestOptions) : null
            const projectRead = projectField ? fetch("/api/projects", requestOptions) : null
            const pillars = fetch("/api/pillars", requestOptions)
            if (assignSelect) {
              const assigned = String(t.assigned_to ?? "")
              assignSelect.replaceChildren(new Option("Unassigned", ""))
              if (assigned) assignSelect.add(new Option("Loading assignee…", assigned, true, true))
              const renderAssignees = (directory: AssigneeDirectory | null) => {
                if (modalSignal.aborted || currentTaskId !== taskId) return
                const options = [new Option(directory ? "Unassigned" : "Could not load assignees", "")]
                for (const user of directory?.users ?? []) {
                  const name = user.display_name || user.name || user.id
                  options.push(new Option(name + (user.kind === "agent" ? " (AI agent)" : ""), user.id))
                }
                if (assigned && !options.some(option => option.value === assigned)) {
                  options.push(new Option(assigneeFallback(assigned, directory), assigned))
                }
                assignSelect.replaceChildren(...options)
                assignSelect.value = assigned
                assigneeReady = directory !== null
                assignSelect.disabled = _isPopulating || !assigneeReady
              }
              void taskApi.listUserDirectory(modalSignal).then(renderAssignees).catch(() => renderAssignees(null))
            }
            const settings = fetch("/api/settings", requestOptions)
            // Observe rejections immediately. Field handlers consume the original promises in order.
            void Promise.allSettled([lanes, backlogModeSetting, areas, projectRead, pillars, settings])

            // Populate status dropdown from lanes API
            try {
              const [lanesRes, modeRes] = await Promise.all([lanes, backlogModeSetting])
              let backlogMode = "visible";
              try {
                if (modeRes.ok) {
                  const md = await modeRes.json();
                  if (md.value === "hidden" || md.value === "disabled")
                    backlogMode = md.value;
                }
              } catch {
                /* default */
              }
              if (lanesRes.ok && statusSelect) {
                const lanesData = await lanesRes.json()
                if (modalSignal.aborted) return
                let lanes = lanesData.lanes || [];
                // When backlog is disabled, remove it from status options
                if (backlogMode === "disabled") {
                  lanes = lanes.filter((l: any) => l.key !== "backlog");
                }
                statusSelect.replaceChildren();
                for (const lane of lanes) {
                  // Add the main key as an option
                  const opt = document.createElement("option");
                  opt.value = lane.key;
                  if (Array.isArray(lane.includes) && lane.includes.some((status: unknown) => typeof status === "string" && isDoneStatus(status))) {
                    opt.dataset.statusMeaning = "complete"
                  }
                  opt.textContent = lane.label;
                  statusSelect.appendChild(opt);
                }
              }
            } catch {
              /* keep existing options */
            }

            if (modalSignal.aborted) return

            const parentEl = byId(
              "td-parent",
            ) as HTMLAnchorElement | null;
            if (parentEl && t.parent_id) {
              parentEl.textContent = `↑ ${t.parent_ticket_key ?? t.parent_title ?? t.parent_id}`;
              parentEl.href = buildTaskPermalink({ id: String(t.parent_id), ticket_key: t.parent_ticket_key })
              parentEl.classList.remove("hidden");
              parentEl.classList.add("flex");
              parentEl.onclick = (e) => {
                e.preventDefault();
                openTaskDetail(String(t.parent_id));
              };
            } else if (parentEl) {
              parentEl.classList.add("hidden");
              parentEl.classList.remove("flex");
            }

            // Linked Tickets — parent display
            const linkParentDisplay = byId(
              "td-link-parent-display",
            ) as HTMLElement;
            let unlinkParentButton: HTMLButtonElement | undefined
            if (linkParentDisplay) {
              if (t.parent_id) {
                const parentTitle = String(
                  t.parent_ticket_key ??
                    t.parent_title ??
                    String(t.parent_id).slice(0, 8),
                );
                const parentLink = document.createElement("a");
                parentLink.href = "#";
                parentLink.className = "text-xs text-accent hover:underline td-parent-link";
                parentLink.dataset.id = String(t.parent_id);
                parentLink.textContent = parentTitle;
                const unlinkBtn = document.createElement("button");
                unlinkParentButton = unlinkBtn
                unlinkBtn.disabled = true
                unlinkBtn.type = "button";
                unlinkBtn.className = "text-xs text-danger hover:text-red-400 ml-1 td-unlink-parent";
                unlinkBtn.title = "Remove parent";
                unlinkBtn.textContent = "✕";
                linkParentDisplay.replaceChildren(parentLink, document.createTextNode(" "), unlinkBtn);
                linkParentDisplay
                  .querySelector(".td-parent-link")
                  ?.addEventListener("click", (e) => {
                    e.preventDefault();
                    openTaskDetail(String(t.parent_id));
                  }, { signal: modalSignal });
                linkParentDisplay
                  .querySelector(".td-unlink-parent")
                  ?.addEventListener("click", async () => {
                    const unlinkTaskId = currentTaskId
                    const confirmed = await confirmDialog({
                      message: t.title ? `Unlink parent from "${t.title}"?` : "Unlink parent?",
                      title: "Unlink",
                      signal: modalSignal,
                    })
                    if (!confirmed || !unlinkTaskId || currentTaskId !== unlinkTaskId) return
                    if (await saveTaskField("parent_id", null) && currentTaskId === unlinkTaskId) {
                      openTaskDetail(unlinkTaskId)
                    }
                  }, { signal: modalSignal });
              } else {
                const none = document.createElement("span")
                none.className = "text-xs text-text-muted italic"
                none.textContent = "None"
                linkParentDisplay.replaceChildren(none)
              }
            }

            // Linked Tickets — children
            const childrenDiv = byId(
              "td-link-children",
            ) as HTMLElement;
            if (childrenDiv) {
              childrenDiv.replaceChildren();
              // Progress bar elements
              const progressWrap = byId("td-subtask-progress");
              const progressLabel = byId("td-subtask-progress-label");
              const progressBar = byId("td-subtask-progress-bar");
              try {
                let children: Array<Record<string, unknown>> | null = Array.isArray(t.subtasks)
                  ? (t.subtasks as Array<Record<string, unknown>>)
                  : null;
                if (!children) {
                  const childRes = await fetch( // nosemgrep
                    `/api/tasks?parent_id=${encodeURIComponent(taskId)}`, // nosemgrep
                    requestOptions,
                  );
                  if (modalSignal.aborted) return
                  if (childRes.ok) {
                    const childData = await childRes.json()
                    if (modalSignal.aborted) return
                    children = (childData.tasks ?? []) as Array<Record<string, unknown>>;
                  }
                }
                if (children) {
                  if (children.length === 0) {
                    const empty = document.createElement("span")
                    empty.className = "text-xs text-text-muted italic"
                    empty.textContent = "No child items"
                    childrenDiv.replaceChildren(empty)
                    if (progressWrap) progressWrap.classList.add("hidden");
                  } else {
                    let doneCount = 0;
                    children.forEach((c: Record<string, unknown>) => {
                      const isDone = isDoneStatus(String(c.status ?? ""));
                      if (isDone) doneCount++;
                      const row = document.createElement("div");
                      row.className = "flex items-center justify-between gap-2 text-xs";
                      const chip = document.createElement("a");
                      chip.href = "#";
                      chip.className = `flex items-center gap-1.5 min-w-0 truncate ${isDone ? "text-text-muted line-through" : "text-accent hover:underline"}`;
                      const iconSpan = document.createElement("span");
                      iconSpan.className = "shrink-0 inline-flex";
                      iconSpan.appendChild(createTypeIconElement(String(c.task_type ?? "task"), 14));
                      const label = document.createElement("span");
                      label.className = "truncate";
                      label.textContent = formatTicketDisplay(c.ticket_key, String(c.title ?? c.id).slice(0, 60), c.id);
                      chip.append(iconSpan, label);
                      chip.addEventListener("click", (e) => {
                        e.preventDefault();
                        openTaskDetail(String(c.id));
                      }, { signal: modalSignal });

                      const detachBtn = document.createElement("button");
                      detachBtn.type = "button";
                      detachBtn.className = "text-text-muted hover:text-danger px-1 shrink-0";
                      detachBtn.title = "Detach from parent";
                      detachBtn.setAttribute("aria-label", `Detach child item ${String(c.title ?? c.id)}`);
                      detachBtn.textContent = "✕";
                      detachBtn.addEventListener("click", async () => {
                        if (detachBtn.disabled || currentTaskId !== taskId) return;
                        const ver = taskRecordVersion(c);
                        detachBtn.disabled = true;
                        const res = await saveVersionedTask(String(c.id), { parent_id: null }, ver, undefined, modalSignal);
                        if (modalSignal.aborted) return;
                        if (res.ok) {
                          document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "child-detached" } }));
                          openTaskDetail(taskId);
                        } else {
                          detachBtn.disabled = false;
                          showToast(res.message ?? "Could not detach child item", "error");
                        }
                      }, { signal: modalSignal });

                      row.append(chip, detachBtn);
                      childrenDiv.appendChild(row);
                    });
                    // Update progress bar (SUB-03)
                    if (progressWrap && progressLabel && progressBar) {
                      progressWrap.classList.remove("hidden");
                      progressLabel.textContent = `${doneCount}/${children.length}`;
                      const pct = Math.round((doneCount / children.length) * 100);
                      progressBar.style.width = `${pct}%`;
                      // Color coding: green if all done, yellow if partial, default if none
                      if (pct === 100) progressBar.className = "h-full bg-green-500 rounded-full transition-all duration-300";
                      else if (pct > 0) progressBar.className = "h-full bg-amber-500 rounded-full transition-all duration-300";
                      else progressBar.className = "h-full bg-accent rounded-full transition-[width,background-color] duration-300";
                    }
                  }
                }
              } catch {
                if (modalSignal.aborted) return
                const dash = document.createElement("span")
                dash.className = "text-xs text-text-muted italic"
                dash.textContent = "—"
                childrenDiv.replaceChildren(dash)
                if (progressWrap) progressWrap.classList.add("hidden");
              }
            }

            // Activity remains lazy and belongs to this open ticket's lifetime.
            const activityDiv = byId("td-activity")
            const activityStatus = byId("td-activity-status")
            const activityRetry = byId("td-activity-retry")
            const activityDetails = activityDiv?.closest("details")
            if (activityDetails && activityDiv && activityStatus && activityRetry) {
              activityDiv.replaceChildren()
              activityStatus.textContent = ""
              activityRetry.hidden = true
              let activityState: "idle" | "loading" | "loaded" | "failed" = "idle"
              const loadActivity = async () => {
                if (modalSignal.aborted || activityState === "loading" || activityState === "loaded") return
                activityState = "loading"
                activityStatus.textContent = activityStatus.dataset.loading ?? ""
                activityRetry.hidden = true
                try {
                  const response = await fetch( // nosemgrep
                    `/api/tasks/${encodeURIComponent(taskId)}/activity`, // nosemgrep
                    { signal: modalSignal, cache: "no-store" },
                  )
                  const directives = response.headers.get("cache-control")?.toLowerCase().split(",")
                  if (!response.ok || !directives?.some(value => value.trim() === "no-store")) {
                    throw new Error("Invalid activity response")
                  }
                  const data = await response.json()
                  if (modalSignal.aborted) return
                  const entries = Array.isArray(data) ? data : data?.activity
                  if (!Array.isArray(entries)) throw new Error("Invalid activity data")
                  activityState = "loaded"
                  activityStatus.textContent = entries.length ? "" : (activityStatus.dataset.empty ?? "")
                  for (const e of entries.slice(0, 50)) {
                    const ago = new Date(Number(e.created_at)).toLocaleString();
                    const row = document.createElement("div");
                    row.className =
                      "flex gap-2 items-baseline py-1 border-b border-border/30";
                    const agoSpan = document.createElement("span");
                    agoSpan.className = "text-text-muted shrink-0";
                    agoSpan.textContent = ago;
                    const fieldSpan = document.createElement("span");
                    fieldSpan.className = "font-medium text-text-primary";
                    fieldSpan.textContent = String(e.field ?? "");
                    const arrowSpan = document.createElement("span");
                    arrowSpan.className = "text-text-muted";
                    arrowSpan.textContent = "→";
                    const valSpan = document.createElement("span");
                    valSpan.className = "text-accent truncate";
                    valSpan.textContent = String(e.new_value ?? "—").slice(0, 60);
                    row.append(agoSpan, fieldSpan, arrowSpan, valSpan);
                    activityDiv.appendChild(row);
                  }
                } catch {
                  if (modalSignal.aborted) return
                  activityState = "failed"
                  activityStatus.textContent = activityStatus.dataset.failed ?? ""
                  activityRetry.hidden = false
                }
              }
              activityDetails.addEventListener("toggle", () => {
                if (activityDetails.open) void loadActivity()
              }, { signal: modalSignal })
              activityRetry.addEventListener("click", () => void loadActivity(), { signal: modalSignal })
              if (activityDetails.open) void loadActivity()
            }

            // Load related links (Jira-style issue linking)
            if (typeof loadRelatedLinks === "function")
              loadRelatedLinks(taskId);


            const tdIdEl = document.getElementById(
              "td-id",
            ) as HTMLElement | null;
            if (tdIdEl) {
              tdIdEl.textContent = t.ticket_key
                ? String(t.ticket_key)
                : `#${String(t.id).slice(0, 8)}`;
              tdIdEl.title = `${t.ticket_key ? String(t.ticket_key) + " • " : ""}Full ID: ${t.id}`;
              tdIdEl.classList.remove("hidden");
            }

            // Render type icon & kind badge (shared config from @lib/type-icon-config)
            const taskKind = String(t.task_kind || "standard_action").toLowerCase();
            currentTaskKind = taskKind;
            sections.dataset.taskKind = taskKind;
            updateSectionOrder();
            renderSavedType(String(t.task_type || "task").toLowerCase())
            const kindBadgeEl = byId("td-task-kind-badge") as HTMLElement | null;
            if (kindBadgeEl) {
              const label = KIND_BADGE_LABELS[taskKind] ?? "";
              kindBadgeEl.textContent = label;
              kindBadgeEl.classList.toggle("hidden", !label);
            }
            const kindSelectEl = byId("td-task-kind") as HTMLSelectElement | null;
            if (kindSelectEl) {
              const routineOpt = kindSelectEl.querySelector<HTMLOptionElement>('option[value="routine_instance"]');
              const isRoutineTask = Number(t.routine_occurrence) === 1 || taskKind === "routine_instance";
              if (routineOpt) routineOpt.hidden = !isRoutineTask;
              kindSelectEl.value = taskKind;
              kindSelectEl.disabled = isRoutineTask;
            }

            const initialTitle = String(t.title ?? "")
            if (tdTitleInput) {
              tdTitleInput.value = initialTitle
              tdTitleInput.dataset.savedTitle = initialTitle
            }
            // Update aria-label with actual task title for screen readers
            setInspectorAriaLabel(`Task detail: ${String(t.title ?? "Untitled")}`);

            // Priority dot color
            const priorityDot = byId(
              "td-priority-dot",
            ) as HTMLElement;
            const priorityColors: Record<string, string> = {
              "1": "var(--prio-critical, #ef4444)",
              "2": "var(--prio-high, #f97316)",
              "3": "var(--prio-medium, #eab308)",
              "4": "var(--prio-low, #22c55e)",
              "5": "var(--prio-none, #6b7280)",
            };
            const pVal = String(t.priority ?? 3);
            if (priorityDot) {
              priorityDot.style.color = priorityColors[pVal] || "var(--prio-medium, #eab308)";
              priorityDot.title = `Priority ${pVal}`;
            }

            // If the task's status isn't in the dropdown, add it as an option
            const taskStatus = statusSelect?.dataset.savedStatus ?? String(t.status ?? "pending");
            if (
              statusSelect &&
              !statusSelect.querySelector(`option[value="${CSS.escape(taskStatus)}"]`)
            ) {
              const opt = document.createElement("option");
              opt.value = taskStatus;
              opt.textContent = taskStatus;
              statusSelect.appendChild(opt);
            }
            renderSavedStatus(taskStatus)
            const description = String(t.description ?? "")
            if (!descEditContainer?.classList.contains("hidden")) descEditor?.flushToTextarea()
            const keepDescriptionDraft = sameTicket && !descEditContainer?.classList.contains("hidden") &&
              tdDescription.value !== _descOriginalValue
            setDescriptionSaving(false)
            if (descSaveBtn) descSaveBtn.disabled = true
            if (descSavedIndicator) descSavedIndicator.style.display = "none"
            _descOriginalValue = description
            if (!keepDescriptionDraft) {
              tdDescription.value = description
              descEditor?.syncFromTextarea()
              descEditContainer?.classList.add("hidden")
              descView?.classList.remove("hidden")
            }

            (
              byId("td-priority") as HTMLSelectElement
            ).value = String(t.priority ?? 3);

            // Eisenhower dimensions
            const urgencyEl = byId("td-urgency") as HTMLSelectElement | null;
            if (urgencyEl) urgencyEl.value = String(t.urgency ?? 0);
            const importanceEl = byId("td-importance") as HTMLSelectElement | null;
            if (importanceEl) importanceEl.value = String(t.importance ?? 0);
            const progress = Number(t.progress ?? 0);
            (byId("td-progress") as HTMLInputElement).value =
              String(progress);
            const progValEl = byId("td-progress-value");
            if (progValEl) progValEl.textContent = `${progress}%`;

            // Progress bar fill
            const progressBarFill = byId(
              "td-progress-bar-fill",
            ) as HTMLElement;
            if (progressBarFill) {
              progressBarFill.style.width = `${progress}%`;
              progressBarFill.style.background =
                progress === 100 ? "var(--success)" : "var(--accent)";
            }

            // Due date display with relative time
            const dueRow = byId("td-due-row") as HTMLElement;
            const dueDisplay = byId(
              "td-due-display",
            ) as HTMLElement;
            const dueVal = String(t.due_date ?? "");
            if (dueVal && dueRow && dueDisplay) {
              const dueDate = new Date(dueVal);
              const now = new Date();
              const diffDays = Math.ceil(
                (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
              );
              let relText = "";
              if (diffDays < 0) relText = `${Math.abs(diffDays)}d overdue`;
              else if (diffDays === 0) relText = "Today";
              else if (diffDays === 1) relText = "Tomorrow";
              else relText = `in ${diffDays}d`;
              // Use window global regional formatting or fallback
              let fmtDate = dueDate.toLocaleDateString();
              const df = window.mSettings?.dateFormat;
              if (df === "absolute-iso") {
                fmtDate = dueVal.split("T")[0] ?? dueVal;
              } else if (df === "absolute-eu") {
                fmtDate = `${String(dueDate.getDate()).padStart(2, "0")}/${String(dueDate.getMonth() + 1).padStart(2, "0")}/${dueDate.getFullYear()}`;
              } else if (df === "absolute-us") {
                fmtDate = `${String(dueDate.getMonth() + 1).padStart(2, "0")}/${String(dueDate.getDate()).padStart(2, "0")}/${dueDate.getFullYear()}`;
              }

              if (df === "relative") {
                dueDisplay.textContent = relText;
              } else {
                dueDisplay.textContent = `${fmtDate} (${relText})`;
              }
              dueDisplay.style.color =
                diffDays < 0
                  ? "var(--danger-text, var(--danger))"
                  : diffDays <= 3
                    ? "var(--warning-text, var(--warning))"
                    : "var(--text-muted)";
              dueRow.classList.remove("hidden");
            } else if (dueRow) {
              dueRow.classList.add("hidden");
            }

            const fallbackAccentHex = (() => {
              const raw = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()
              return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : "#69e3b2"
            })()
            ;(byId("td-color") as HTMLInputElement).value =
              String(t.color ?? fallbackAccentHex);
            const dueRaw = String(t.due_date ?? "")
            const timedDue = /[ T]\d{2}:\d{2}/.test(dueRaw)
            floatingDue = timedDue && !hasOffset(dueRaw)
            dueInput.type = timedDue ? "datetime-local" : "date"
            restoreEventInput(dueInput, dueRaw, !timedDue)
            syncDueNote()
            routineDue = Number(t.routine_occurrence) === 1
            byId("td-routine-date-hint")?.toggleAttribute("hidden", !routineDue)
            const startRaw = String(t.start_date ?? "");
            const endRaw = String(t.end_date ?? "");
            const first = startRaw || endRaw
            const isAllDay = /^\d{4}-\d{2}-\d{2}$/.test(first)
            floatingEvent = !!first && !isAllDay && !hasOffset(first)
            allDayEl.checked = isAllDay
            syncEventInputsType(isAllDay)
            restoreEventInput(startInput, startRaw, isAllDay)
            if (endRaw.length === 10) endInput.type = "date"
            restoreEventInput(endInput, endRaw, endInput.type === "date")
            byId("td-event-date-error")?.setAttribute("hidden", "");
            const trackedInput = byId("td-time-tracked") as HTMLInputElement
            trackedInput.value = String(t.time_tracked ?? 0)
            if (areaField && areas) {
              const savedArea = String(t.area_id ?? "")
              try {
                const response = await areas
                if (!response.ok) throw new Error("Groups unavailable")
                const { areas: choices } = await response.json() as { areas: { id: string; name: string }[] }
                if (modalSignal.aborted) return
                if (!Array.isArray(choices) || choices.some(area => typeof area?.id !== "string" || !area.id || typeof area.name !== "string")) {
                  throw new Error("Invalid Groups")
                }
                areaField.replaceChildren(new Option("Without an Area", ""), ...choices.map(({ id, name }) => new Option(name, id)))
                if (savedArea && !choices.some(area => area.id === savedArea)) {
                  const label = window.mI18n?.get("task_detail.unavailable_group_selection") ?? "Saved selection unavailable"
                  const unavailable = new Option(label, savedArea)
                  unavailable.disabled = true
                  areaField.add(unavailable)
                }
                areaFieldReady = true
              } catch {
                if (modalSignal.aborted) return
                areaField.replaceChildren(new Option(window.mI18n?.get("task_detail.group_options_load_failed") ?? "Options could not load", savedArea))
              }
              areaField.value = savedArea
              areaField.dataset.savedArea = savedArea
            }
            if (projectField && projectRead) {
              const savedProject = String(t.project_id ?? "")
              try {
                const response = await projectRead
                if (!response.ok) throw new Error("Projects unavailable")
                const data = await response.json()
                if (modalSignal.aborted) return
                const projects = (data.projects ?? data) as Array<{ id: string, title: string, icon?: string }>
                projectField.replaceChildren(new Option("No project", ""))
                for (const project of projects) {
                  projectField.add(new Option(project.title, project.id))
                }
                if (savedProject && !projects.some(project => project.id === savedProject)) {
                  const unavailable = new Option("Unavailable project", savedProject)
                  unavailable.disabled = true
                  projectField.add(unavailable)
                }
                projectField.value = savedProject
                projectField.dataset.savedProject = savedProject
                projectFieldReady = true
              } catch {
                if (!modalSignal.aborted) {
                  projectField.replaceChildren(new Option(savedProject ? "Unavailable project" : "No project", savedProject))
                }
              }
            }

            // Populate pillar dropdown
            const pillarSelect = byId(
              "td-pillar",
            ) as HTMLSelectElement;
            const currentPillarId = String(t.pillar_id ?? "");
            try {
              const pilRes = await pillars
              if (modalSignal.aborted) return
              if (pilRes.ok && pillarSelect) {
                const pilData = await pilRes.json()
                if (modalSignal.aborted) return
                const pillars = pilData.pillars ?? pilData ?? [];
                pillarSelect.replaceChildren(new Option("No pillar", ""));
                (pillars as Array<{ id: string; name: string; icon?: string }>).forEach((p) => {
                  const opt = document.createElement("option");
                  opt.value = p.id;
                  opt.textContent = p.name;
                  pillarSelect.appendChild(opt);
                });
                pillarSelect.value = currentPillarId;
              }
            } catch {
              if (modalSignal.aborted) return
              pillarSelect?.replaceChildren(new Option(currentPillarId, currentPillarId));
            }

            // Populate principle dropdown
            const principleSelect = byId(
              "td-principle",
            ) as HTMLSelectElement | null
            await loadPillarPrinciplesOptions(principleSelect, currentPillarId, {
              signal: modalSignal,
              selectedId: String(t.principle_id ?? ""),
            })
            localRepeat = !routineDue && !t.source_template_id && !t.recurrence_owner
            const ownerHint = byId("td-recurrence-desc")!
            ownerHint.hidden = localRepeat
            ownerHint.textContent = localRepeat ? "" : ownerHint.dataset[t.recurrence_owner === "calendar" ? "calendar" : "routine"] ?? ""
            savedAnchor = t.recurrence_anchor === "completion_date" ? "completion_date" : "due_date"
            repeatAnchor.value = savedAnchor
            savedRule = repeatPicker.syncValue(String(t.recurrence_rule ?? ""))
            fixedSchedule = t.calendar_sync_state !== "synced" && !!effectiveTaskScheduledDate(t)
            skipPanel.open = false
            skipDate.replaceChildren()
            skipDate.hidden = skipButton.hidden = true
            skipHint.textContent = ""

            const isPromoted = Boolean(t.is_promoted);
            if (promoteButton) {
              promoteButton.setAttribute("aria-pressed", String(isPromoted))
              const promoteLabel = isPromoted
                ? (window.mI18n?.get("kanban.demote_card") ?? "Remove promotion")
                : (window.mI18n?.get("kanban.promote_card") ?? "Promote to top")
              promoteButton.title = promoteLabel
              promoteButton.setAttribute("aria-label", promoteLabel)
            }

            // Load board-scoped custom fields (falling back to settings on household)
            _settingsFields = [];
            let allSettings: Record<string, unknown> = {};
            const cfContext = currentTaskApiContext();
            try {
              const [settingsRes, cfRes] = await Promise.all([
                settings,
                fetch("/api/custom-fields", {
                  cache: "no-store",
                  signal: modalSignal,
                  ...(cfContext ? { headers: taskApiHeaders(cfContext) } : {}),
                }).catch(() => null),
              ])
              if (cfRes?.ok) {
                const cfData = await cfRes.json().catch(() => null) as { fields?: unknown } | null
                if (modalSignal.aborted || currentTaskId !== taskId) return
                if (Array.isArray(cfData?.fields)) {
                  _settingsFields = cfData.fields as Array<{ name: string; type: string; options?: string[] }>
                }
              }
              if (settingsRes.ok) {
                allSettings = await settingsRes.json();
                if (modalSignal.aborted || currentTaskId !== taskId) return
                if (_settingsFields.length === 0 && allSettings?.custom_fields && (!cfContext || cfContext.boardId === "household")) {
                  try {
                    const parsed = JSON.parse(
                      allSettings.custom_fields as string,
                    );
                    if (Array.isArray(parsed)) _settingsFields = parsed;
                  } catch {
                    /* malformed custom_fields JSON — use defaults */
                  }
                }
              }
            } catch { /* non-fatal */ }

            // Attach Strategic Lens Evaluator Payload Hook
            if (modalSignal.aborted || currentTaskId !== taskId) return
            if (window.attachStrategicLens) {
              const lensGeneration = detailGeneration
              window.attachStrategicLens(
                taskId,
                String(t.task_type ?? "task"),
                String(t.framework_payload ?? "{}"),
                allSettings,
                {
                  signal: modalSignal,
                  save: (payload, updatedAt) => lensGeneration === detailGeneration && currentTaskId === taskId
                    ? saveTaskField("framework_payload", payload, updatedAt) : Promise.resolve(false),
                },
              );
            }

            // Labels (interactive chips)
            const labelsDiv = byId(
              "td-labels",
            ) as HTMLElement;
            labelsDiv.replaceChildren();
            labelsApi.setCurrentLabels([]);
            try {
              const labels = JSON.parse(String(t.labels ?? "[]"));
              if (Array.isArray(labels)) {
                const parsed = labels.map((l: string | { name: string }) =>
                  typeof l === "string" ? l : l.name,
                );
                labelsApi.setCurrentLabels(parsed);
                parsed.forEach((lbl: string) => addLabelChip(lbl));
              }
            } catch {
              /* skip */
            }

            // Custom fields (interactive primitive rows; structured keys preserved in controller)
            const renderedKeys = new Set<string>();
            cfApi.loadTaskCustomFields(taskId, t.custom_fields, renderedKeys, _settingsFields);
            const eventLocationEl = byId("td-event-location") as HTMLInputElement | null;
            if (eventLocationEl) {
              const savedLoc = cfApi.getStructuredField("location");
              eventLocationEl.value = typeof savedLoc === "string" ? savedLoc : "";
            }

            syncEventDisclosure(taskKind)

            // Pre-populate settings-defined fields that aren't already on this task
            for (const sf of _settingsFields) {
              if (!renderedKeys.has(sf.name) && !RICE_KEYS.includes(sf.name)) {
                addCFRow(
                  sf.name,
                  sf.type === "checkbox" ? "false" : "",
                  sf.type || "text",
                  sf.options,
                  true,
                );
                renderedKeys.add(sf.name);
              }
            }

            // Framework fields are no longer rendered as plain text custom fields

            // Timestamps
            const created = t.created_at
              ? new Date(Number(t.created_at)).toLocaleDateString()
              : "";
            const tdCreated = document.getElementById("td-created");
            if (tdCreated)
              tdCreated.textContent = created ? `Created ${created}` : "";
            const updated = t.updated_at
              ? new Date(Number(t.updated_at)).toLocaleString()
              : "";
            const tdUpdated = byId("td-updated");
            if (tdUpdated)
              tdUpdated.textContent = updated ? `Last updated ${updated}` : "";
            mountTaskChecklist(taskId, t.checklists, modalSignal, typeof t.ticket_key === "string" ? t.ticket_key : undefined)
            labelsApi.loadCalendar(t)
            const taskReactions = document.getElementById("td-task-reactions")
            let pendingComment = commentTarget
            const refreshDiscussion = (signal: AbortSignal) => {
              if (taskReactions) {
                taskReactions.replaceChildren()
                mountReactions(taskReactions, `/api/tasks/${encodeURIComponent(taskId)}/reactions`, signal, taskId)
              }
              const read = async () => {
                byId("td-comment-link-status")?.replaceChildren()
                if (commentButton) commentButton.disabled = true
                await loadComments({ id: taskId, ticket_key: currentTicketKey }, signal, pendingComment)
                if (signal.aborted || !byId("td-retry-comments")?.hidden) return
                pendingComment = null
                if (commentButton && canEditCurrentTask(taskId, signal)) commentButton.disabled = false
              }
              byId("td-retry-comments")?.addEventListener("click", read, { signal })
              void read()
            }

            // Load comments for the current task.
            byId("td-comments")?.replaceChildren()
            byId("td-comment-link-status")?.replaceChildren()
            commentError?.setAttribute("hidden", "")
            if (commentInput) commentInput.readOnly = !currentTaskActions.has("edit")
            if (commentInput && commentInput.dataset.taskId !== taskId) {
              commentInput.value = ""
              commentInput.dataset.taskId = taskId
            }
            postingComment = undefined
            refreshDiscussion(modalSignal)

            // Load attachments (Phase 23)
            loadAttachments(taskId);
            // Delay resetting _isPopulating so blur/change events that
            // fire asynchronously during focus transitions don't trigger
            // spurious save notifications
            // Hide skeleton, show loaded content
            if (modalSignal.aborted) return
            if (tdSkeleton) tdSkeleton.style.display = "none";
            tdHeading?.classList.remove("invisible")
            tdActions?.removeAttribute("hidden")
            taskLoaded = true
            watchTaskTitle(modalSignal)
            syncInspectorDockMode()
            tdLoaded?.classList.remove("hidden")
            if (!keepDescriptionDraft) {
              void renderTaskDescription(description)
              if (!description) enterDescEdit(false)
            }
            resizeTitle()
            let composerSignal: AbortSignal | undefined
            const finishLoadedTask = () => {
              const liveSignal = _modalAbortController?.signal
              if (!liveSignal || liveSignal.aborted || currentTaskId !== taskId || detailGeneration !== loadedGeneration) return
              _isPopulating = false
              if (commentInput && composerSignal !== liveSignal) {
                composerSignal = liveSignal
                if (liveSignal !== modalSignal) {
                  refreshDiscussion(liveSignal)
                  if (postingComment && commentError && canEditCurrentTask(taskId, liveSignal)) {
                    commentError.textContent = commentError.dataset.interrupted ?? ""
                    commentError.hidden = false
                  }
                  postingComment = undefined
                }
                bindCommentEmoji(commentInput, liveSignal, () => canEditCurrentTask(taskId, liveSignal))
              }
              if (descSaveBtn && !pendingDescriptionSave) descSaveBtn.disabled = false
              syncTaskActionControls()
              if (areaField) areaField.disabled = !areaFieldReady
              if (unlinkParentButton) unlinkParentButton.disabled = false
              if (projectField) projectField.disabled = !projectFieldReady
              if (assignSelect) assignSelect.disabled = !assigneeReady
              deferral.loaded(taskId, typeof t.project_id === "string" ? t.project_id : null, t.deferred_at != null, liveSignal, Boolean(searchSession))
              pins.loaded(taskId, liveSignal)
              const transition = queuedDescriptionTransition
              queuedDescriptionTransition = undefined
              transition?.()
            }
            resumeLoadedTask = finishLoadedTask
            setTimeout(finishLoadedTask, 100)
          } catch (e) {
            if (modalSignal.aborted) return
            log.error("Failed to load task detail", e);
            showTaskError(false)
          }
        }



        function showTaskWriteConflict() {
          if (byId("td-write-conflict")) return
          const notice = document.createElement("div")
          notice.id = "td-write-conflict"
          notice.className = "alert alert-warning"
          notice.setAttribute("role", "alert")
          notice.append("This task changed or its save could not be confirmed. Your input is kept here. Reload the saved task before making further changes. ")
          const refresh = document.createElement("button")
          refresh.type = "button"
          refresh.className = "btn btn-ghost"
          refresh.textContent = "Reload saved task"
          refresh.addEventListener("click", () => { if (currentTaskId) void openTaskDetail(currentTaskId) }, { signal: __signal })
          notice.append(refresh)
          byId("td-loaded-content")?.prepend(notice)
        }

        function queueTaskWrite<T>(taskId: string, write: () => T | Promise<T>): Promise<T> {
          const queued = (taskSaveQueues.get(taskId) ?? Promise.resolve()).then(write)
          const release = () => {
            if (taskSaveQueues.get(taskId) === drained) taskSaveQueues.delete(taskId)
          }
          const drained = queued.then(release, release)
          taskSaveQueues.set(taskId, drained)
          return queued
        }

        function saveTaskChecklist(taskId: string, send: (version: number | null) => Promise<Response>) {
          const generation = detailGeneration
          const context = currentTaskApiContext()
          const stillCurrent = () => generation === detailGeneration && currentTaskId === taskId &&
            !boardWithheld && currentTaskActions.has("edit") && sameTaskApiContext(context, currentTaskApiContext())
          return queueTaskWrite(taskId, async () => {
            if (!stillCurrent()) throw new Error("Task access changed")
            const version = currentTaskVersion
            const response = await send(version)
            if (version === null || !stillCurrent() || (!response.ok && response.status !== 409)) return response
            const saved = await response.clone().json().catch(() => null)
            if (!stillCurrent()) return response
            // Preserve independent checklist edits without silently adopting an external change to other fields.
            if (response.status === 409 && saved?.errorCode === "TASK_VERSION_CONFLICT") return send(null)
            if (response.ok && saved?.id === taskId) currentTaskVersion = taskRecordVersion(saved) ?? version
            return response
          })
        }

        function mountTaskChecklist(taskId: string, rawChecklist: unknown, parentSignal: AbortSignal, ticketKey?: string): void {
          checklistAbortController?.abort()
          const controller = new AbortController()
          checklistAbortController = controller
          parentSignal.addEventListener("abort", () => controller.abort(), { once: true })
          const storedShopping = cfApi.getStructuredField("items")
          const canCreate = !document.querySelector('meta[name="meitheal-task-create"][content="false"]')
          const childForm = byId("td-add-subtask")
          if (childForm) childForm.hidden = !canCreate
          hasChecklistTextDraft = showTaskChecklist(
            taskId,
            rawChecklist,
            controller.signal,
            send => saveTaskChecklist(taskId, send),
            ticketKey,
            {
              canCreate,
              canEdit: currentTaskActions.has("edit"),
              canComplete: currentTaskActions.has("complete"),
              taskKind: currentTaskKind,
              shoppingItems: Array.isArray(storedShopping) ? storedShopping : undefined,
              onShoppingItemsChange: items => {
                cfApi.setStructuredField("items", items, true)
              },
              buildShoppingCustomFields: items => {
                cfApi.setStructuredField("items", items, false)
                return cfApi.getMergedJson()
              },
            },
          )
        }

        function saveTaskField(field: string, value: unknown, updatedAt?: number): Promise<boolean> {
          return saveTaskFields({ [field]: value }, updatedAt)
        }

        function saveTaskFields(patch: Record<string, unknown>, updatedAt?: number): Promise<boolean> {
          if (!currentTaskId || _isPopulating || boardWithheld || !currentTaskActions.has("edit")) return Promise.resolve(false)
          const generation = detailGeneration
          return queueTaskWrite(currentTaskId, async () => {
            if (generation !== detailGeneration) return false
            const saved = await saveTaskPatchNow(patch, updatedAt)
            if (generation === detailGeneration) {
              for (const field of Object.keys(patch)) {
                if (saved) failedTaskFields.delete(field)
                else failedTaskFields.add(field)
              }
            }
            return saved
          })
        }

        let _tdSaveFeedbackTimer: number | null = null
        const FIELD_FEEDBACK_META: Record<string, { label: string; selector: string }> = {
          title: { label: "Title updated", selector: "#td-title" },
          description: { label: "Description updated", selector: "#td-description, #td-desc-preview-container" },
          status: { label: "Status updated", selector: "#td-status" },
          priority: { label: "Priority updated", selector: "#td-priority" },
          due_date: { label: "Due date updated", selector: "#td-due-date, [data-field-key='due_date']" },
          start_date: { label: "Start date updated", selector: "#td-start-date, [data-field-key='start_date']" },
          end_date: { label: "End date updated", selector: "#td-end-date, [data-field-key='end_date']" },
          effort_minutes: { label: "Effort updated", selector: "#td-effort" },
          area_id: { label: "Group updated", selector: "#td-area" },
          project_id: { label: "Project updated", selector: "#td-project" },
          assigned_to: { label: "Assignee updated", selector: "#td-assignee" },
          task_type: { label: "Type updated", selector: "#td-task-type" },
          task_kind: { label: "Kind updated", selector: "#td-task-kind" },
          labels: { label: "Labels updated", selector: "#td-labels-wrap" },
          color: { label: "Color updated", selector: "#td-color-picker" },
          recurrence_rule: { label: "Recurrence updated", selector: "#td-recurrence" },
          framework_payload: { label: "Score updated", selector: "#td-strategic-section" },
          custom_fields: { label: "Fields updated", selector: "#td-custom-fields-container" },
          is_promoted: { label: "Pin updated", selector: "#td-toggle-promote" },
        }

        function setTicketSaveFeedback(state: "idle" | "saving" | "saved", fieldKey?: string): void {
          const pill = document.getElementById("td-save-status")
          const textEl = document.getElementById("td-save-status-text")
          if (_tdSaveFeedbackTimer !== null) {
            window.clearTimeout(_tdSaveFeedbackTimer)
            _tdSaveFeedbackTimer = null
          }
          if (pill && textEl) {
            pill.dataset.state = state
            if (state === "saving") {
              textEl.textContent = "Saving…"
            } else if (state === "saved") {
              const meta = fieldKey ? FIELD_FEEDBACK_META[fieldKey] : undefined
              textEl.textContent = meta?.label ?? "Saved"
              _tdSaveFeedbackTimer = window.setTimeout(() => {
                if (pill.isConnected) pill.dataset.state = "idle"
                _tdSaveFeedbackTimer = null
              }, 2400)
            } else {
              textEl.textContent = ""
            }
          }
          if (state === "saved" && fieldKey) {
            const meta = FIELD_FEEDBACK_META[fieldKey]
            const target = meta ? document.querySelector<HTMLElement>(meta.selector) : null
            if (target) {
              target.classList.remove("td-field--saved")
              void target.offsetWidth
              target.classList.add("td-field--saved")
              window.setTimeout(() => target.classList.remove("td-field--saved"), 900)
            }
            showToast(meta?.label ?? "Task updated", "success", { id: "td-field-saved", duration: 1800 })
          }
        }

        async function saveTaskPatchNow(patch: Record<string, unknown>, updatedAt?: number): Promise<boolean> {
          const primaryField = Object.keys(patch)[0] ?? ""
          if (!currentTaskId || _isPopulating || boardWithheld || !currentTaskActions.has("edit") || (Object.hasOwn(patch, "status") && !statusAllowed(String(patch.status)))) return false
          if (taskSaveConflict) { showTaskWriteConflict(); return false }
          const generation = detailGeneration
          const taskId = currentTaskId
          const previousVersion = updatedAt ?? currentTaskVersion
          const search = searchSession
          const primaryValue = patch[primaryField]
          const completeDeferralWrite = deferral.nativeWrite(primaryField, primaryValue)
          const scopedWrite = search || Object.keys(patch).some(field => ["title", "status", "area_id", "project_id", "framework_payload"].includes(field)) ? beginScopedWrite() : undefined
          let saved = false
          setTicketSaveFeedback("saving", primaryField)
          try {
            const result = await saveVersionedTask(taskId, patch, previousVersion, undefined,
              scopedWrite?.signal ?? AbortSignal.timeout(7_000))
            saved = result.ok
            if (result.ok) {
              if (generation === detailGeneration) {
                currentTaskVersion = result.version
                fixedSchedule = result.task.calendar_sync_state !== "synced" && !!effectiveTaskScheduledDate(result.task)
                skipPanel.open = false
                syncTaskActionControls()
                displayPlan(result.task)
                if ("due_date" in patch) void labelsApi.refreshReminder(taskId, _modalAbortController?.signal)
                setTicketSaveFeedback("saved", primaryField)
              }
              if (Object.hasOwn(patch, "area_id")) {
                changedAreaTask = taskId
                if (!tdOverlay.classList.contains("active") ||
                    (tdOverlay.dataset.openTaskId && generation !== detailGeneration)) {
                  reconcileAreaGrouping()
                }
              } else if (Object.hasOwn(patch, "parent_id") || Object.hasOwn(patch, "task_type") || Object.hasOwn(patch, "title")) {
                epicGroupingDirty = true
                if (typeof patch.task_type === "string" && typeof result.task.task_type === "string") {
                  publishTaskTypeChange({ taskId, taskType: result.task.task_type, version: result.version, previousVersion,
                    status: result.task.status })
                }
                if (!tdOverlay.classList.contains("active")) reconcileEpicGrouping()
              }
              notifyInactivityTaskChanged(Object.hasOwn(patch, "status") ? undefined : taskId)
              if (Object.hasOwn(patch, "status")) {
                const task = result.task
                document.dispatchEvent(new CustomEvent("meitheal:task-status-saved", { detail: { id: taskId, status: task.status, deferred: task.deferred_at != null } }))
                if (isDoneStatus(String(patch.status)) && (!search || generation === detailGeneration)) onTaskCompleted(task)
              }
              return Object.hasOwn(patch, "area_id") || !search || generation === detailGeneration
            }
            const needsReload = result.errorCode === "conflict" || result.errorCode === "unconfirmed"
            if (generation === detailGeneration) {
              if (needsReload) {
                taskSaveConflict = true
                showTaskWriteConflict()
              }
              setTicketSaveFeedback("idle")
              if (Object.hasOwn(patch, "task_type")) {
                const savedType = typeSelect?.dataset.savedTaskType
                if (savedType) renderSavedType(savedType)
              }
            }
            log.warn(`Failed to save ${primaryField}:`, result.status)
            if (result.message && !needsReload) {
              const sessionBound = search || primaryField === "description"
              if (!sessionBound || generation === detailGeneration) showToast(result.message, "error")
              return false
            }
          } catch (err) {
            if (generation === detailGeneration) setTicketSaveFeedback("idle")
            log.warn(`Network error saving ${primaryField}:`, err)
          } finally {
            completeDeferralWrite(saved)
            scopedWrite?.finish()
          }
          const sessionBound = search || primaryField === "description"
          if (sessionBound && generation !== detailGeneration) return false
          if (!sessionBound || generation === detailGeneration) showToast("common.failed_update", "error")
          return false
        }

        // F11: Description Edit/Preview UX (simplified)
        const descEditContainer = byId("td-desc-edit-container");
        const descPreviewContainer = byId("td-desc-preview-container");
        const descView = descPreviewContainer?.closest(".td-description-view")
        const descPreview = byId("td-desc-preview");
        const tdDescription = byId("td-description") as HTMLTextAreaElement;
        const descEditBtnHover = byId("td-desc-edit-btn-hover");
        const descSaveBtn = document.querySelector<HTMLButtonElement>("#td-desc-save-btn")
        const descCancelBtn = document.querySelector<HTMLButtonElement>("#td-desc-cancel-btn")
        const descSavedIndicator = byId("td-desc-saved");

        let _descOriginalValue = "";
        let _descSavedTimer: number | null = null;
        let descriptionRenderSequence = 0
        const descEditor = enhanceDescriptionEditor(tdDescription, {
          signal: __signal,
          afterPreviewRender: resolveDescriptionTaskReferences,
        })

        async function renderTaskDescription(markdown: string): Promise<void> {
          if (!descPreview || __signal.aborted) return
          const generation = detailGeneration
          const sequence = ++descriptionRenderSequence
          try {
            await renderMarkdownPreviewInto(descPreview, markdown, {
              afterRender: resolveDescriptionTaskReferences,
              shouldApply: () =>
                !__signal.aborted &&
                generation === detailGeneration &&
                sequence === descriptionRenderSequence &&
                descPreview.isConnected,
            })
          } catch (error) {
            log.warn("Could not render task description Markdown", error)
          }
        }

        function syncEventDisclosure(kind: string) {
          const schedule = document.querySelector<HTMLDetailsElement>("#td-event-schedule")
          if (!schedule) return
          schedule.open = kind === "calendar_event" || [...schedule.querySelectorAll("input")].some(
            input => input.type !== "checkbox" && (input.value || input.validity.badInput),
          )
        }

        descEditContainer?.addEventListener("focusin", () => descEditContainer.removeAttribute("data-compact"), { signal: __signal })
        function enterDescEdit(focus = true) {
          descEditContainer?.toggleAttribute("data-compact", !focus && !tdDescription.value)
          _descOriginalValue = tdDescription?.value ?? "";
          descEditContainer?.classList.remove("hidden");
          descView?.classList.add("hidden");
          void descEditor?.setMode("visual", focus && !scroller?.classList.contains("hidden"));
        }

        function setDescriptionSaving(saving: boolean): void {
          tdDescription.readOnly = saving
          descEditContainer?.setAttribute("aria-busy", String(saving))
          if (descCancelBtn) descCancelBtn.disabled = saving
          if (descSaveBtn) {
            descSaveBtn.disabled = saving
            descSaveBtn.textContent = (saving ? descSaveBtn.dataset.saving : descSaveBtn.dataset.save) ?? ""
          }
        }

        async function exitDescEdit(save: boolean): Promise<boolean> {
          if (!tdDescription || descSaveBtn?.disabled) return false
          closeTaskReferences()
          if (save) {
            descEditor?.flushToTextarea()
            const generation = detailGeneration
            const raw = tdDescription.value
            setDescriptionSaving(true)
            const write = saveTaskField("description", raw)
            pendingDescriptionSave = write
            const saved = await write
            if (pendingDescriptionSave === write) pendingDescriptionSave = undefined
            if (__signal.aborted || generation !== detailGeneration) return false
            setDescriptionSaving(false)
            if (!saved) {
              tdDescription.focus()
              return false
            }
            _descOriginalValue = raw
            void renderTaskDescription(raw)
            if (descSavedIndicator) {
              descSavedIndicator.style.display = ""
              if (_descSavedTimer) clearTimeout(_descSavedTimer)
              _descSavedTimer = window.setTimeout(() => { descSavedIndicator.style.display = "none"; _descSavedTimer = null }, 1500)
            }
          } else {
            tdDescription.value = _descOriginalValue
            descEditor?.syncFromTextarea()
          }
          descEditContainer?.classList.add("hidden")
          descView?.classList.remove("hidden")
          descEditBtnHover?.focus({ preventScroll: true })
          return true
        }

        descEditBtnHover?.addEventListener("click", () => enterDescEdit(), { signal: __signal });
        // T9: Only enter edit mode when clicking preview container background, not rendered links/code
        descPreviewContainer?.addEventListener("click", (e) => {
          const target = e.target as HTMLElement;
          if (target.closest("a, code, pre, img")) return;
          enterDescEdit();
        }, { signal: __signal });
        descSaveBtn?.addEventListener("click", () => exitDescEdit(true), { signal: __signal });
        descCancelBtn?.addEventListener("click", () => exitDescEdit(false), { signal: __signal });
        // T7: Cmd/Ctrl+S shortcut in description edit mode
        tdDescription?.addEventListener("keydown", (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "s") {
            e.preventDefault();
            exitDescEdit(true);
          }
        }, { signal: __signal });

        // Auto-save on change
        if (tdTitleInput) {
          tdTitleInput.addEventListener("blur", async (e) => {
            const inputEl = e.target as HTMLTextAreaElement
            const next = inputEl.value.trim()
            const savedTitle = inputEl.dataset.savedTitle ?? ""
            if (!next) {
              inputEl.value = savedTitle
              resizeTitle()
              return
            }
            if (next === savedTitle) return
            const generation = detailGeneration
            if (await saveTaskField("title", next) && generation === detailGeneration) {
              inputEl.dataset.savedTitle = next
              if (toolbarTitle?.textContent) toolbarTitle.textContent = next
            }
          }, { signal: __signal });
          tdTitleInput.addEventListener("input", resizeTitle, { signal: __signal })
        }


        const attachmentInput = byId<HTMLInputElement>("td-attachment-input")
        let attachmentPicker: {
          taskId: string
          generation: number
          context: NonNullable<ReturnType<typeof currentTaskApiContext>>
          trigger: HTMLButtonElement
        } | undefined

        const attachmentIsCurrent = (picker: NonNullable<typeof attachmentPicker>) =>
          !__signal.aborted && !boardWithheld && taskLoaded && picker.taskId === currentTaskId
          && picker.generation === detailGeneration && sameTaskApiContext(picker.context, currentTaskApiContext())

        for (const id of ["td-add-attachment-btn", "td-chat-attach-btn"]) {
          const trigger = byId<HTMLButtonElement>(id)
          trigger?.addEventListener("click", () => {
            const context = currentTaskApiContext()
            if (!attachmentInput || !currentTaskId || !taskLoaded || boardWithheld || !context) return
            attachmentPicker = { taskId: currentTaskId, generation: detailGeneration, context, trigger }
            attachmentInput.click()
          }, { signal: __signal })
        }

        function settleAttachmentPicker() {
          const picker = attachmentPicker
          attachmentPicker = undefined
          if (!picker || !attachmentIsCurrent(picker)) return
          picker.trigger.focus({ preventScroll: true })
          return picker
        }

        attachmentInput?.addEventListener("cancel", settleAttachmentPicker, { signal: __signal })
        attachmentInput?.addEventListener("change", async () => {
          const file = attachmentInput.files?.[0]
          attachmentInput.value = ""
          const picker = settleAttachmentPicker()
          if (!file || !picker) return
          if (!attachmentInput.accept.split(",").includes(file.type)) {
            showToast("Choose a PNG, JPEG, GIF, WebP, or AVIF image.", "error")
            return
          }
          try {
            const base64Data = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result))
              reader.onerror = () => reject(reader.error)
              reader.readAsDataURL(file)
            })
            if (!attachmentIsCurrent(picker)) return
            const attachmentId = browserUuid()
            await saveAttachment({
              id: attachmentId, taskId: picker.taskId, filename: file.name,
              mimeType: file.type, base64Data, createdAt: new Date().toISOString(),
            })
            if (!attachmentIsCurrent(picker)) return
            await loadAttachments(picker.taskId, picker.trigger)
            if (!attachmentIsCurrent(picker)) return
            const preview = document.querySelector<HTMLElement>(`[data-attachment-id="${attachmentId}"]`)
            showToast("Image attached to task", "success", preview ? { action: {
              label: "View image",
              onClick: () => {
                if (!attachmentIsCurrent(picker)) return
                picker.trigger.focus({ preventScroll: true })
                preview.click()
              },
            } } : undefined)
          } catch (error) {
            log.error("Failed to save attachment", error)
            if (attachmentIsCurrent(picker)) showToast("Could not attach the image. Check browser storage and try again.", "error")
          }
        }, { signal: __signal })

        async function saveDetailStatus(next: string) {
          const id = currentTaskId
          if (!id || !statusSelect || statusSelect.disabled) return
          const previous = statusSelect.dataset.savedStatus ?? statusSelect.value
          if (!statusAllowed(next)) {
            statusSelect.value = previous
            return
          }
          const unlock = lockTaskStatusWrite(id)
          if (!unlock) {
            statusSelect.value = previous
            showToast("A status change is still saving.")
            return
          }
          const generation = detailGeneration
          setStatusBusy(true)
          try {
            const saved = await saveTaskField("status", next)
            if (generation === detailGeneration && (saved || !taskSaveConflict)) renderSavedStatus(saved ? next : previous)
          } finally {
            unlock()
            if (generation === detailGeneration) setStatusBusy(false)
          }
        }

        statusSelect?.addEventListener("change", () => void saveDetailStatus(statusSelect.value), { signal: __signal })
        document
          .getElementById("td-priority")
          ?.addEventListener("change", (e) =>
            saveTaskField("priority", Number((e.target as HTMLSelectElement).value)),
          { signal: __signal });
        // Eisenhower urgency auto-save
        document
          .getElementById("td-urgency")
          ?.addEventListener("change", (e) =>
            saveTaskField("urgency", Number((e.target as HTMLSelectElement).value)),
          { signal: __signal });
        // Eisenhower importance auto-save
        document
          .getElementById("td-importance")
          ?.addEventListener("change", (e) =>
            saveTaskField("importance", Number((e.target as HTMLSelectElement).value)),
          { signal: __signal });
        // Task kind + Event schedule auto-save
        document
          .getElementById("td-task-kind")
          ?.addEventListener("change", (e) => {
            const prevKind = currentTaskKind
            const nextKind = (e.target as HTMLSelectElement).value || "standard_action"
            currentTaskKind = nextKind
            const kindBadgeEl = byId("td-task-kind-badge")
            if (kindBadgeEl) {
              const label = KIND_BADGE_LABELS[nextKind] ?? ""
              kindBadgeEl.textContent = label
              kindBadgeEl.classList.toggle("hidden", !label)
            }
            const tt = (byId("td-task-type") as HTMLSelectElement | null)?.value || "task"
            const typeIconEl = byId("td-type-icon")
            if (typeIconEl) typeIconEl.replaceChildren(createTypeIconElement(tt, 16, nextKind))
            syncEventDisclosure(nextKind)
            sections.dataset.taskKind = nextKind
            updateSectionOrder()
            void saveTaskField("task_kind", nextKind)
            if (currentTaskId && _modalAbortController && (prevKind === "shopping_item" || nextKind === "shopping_item")) {
              mountTaskChecklist(currentTaskId, hasChecklistTextDraft?.getRaw?.() ?? "[]", _modalAbortController.signal, currentTicketKey ?? undefined)
            }
          }, { signal: __signal });
        // Phase 20: task_type auto-save
        typeSelect?.addEventListener("change", () => void saveTaskField("task_type", typeSelect.value), { signal: __signal })
        byId("td-area")?.addEventListener("change", async event => {
          const select = event.currentTarget as HTMLSelectElement
          const modalSignal = _modalAbortController?.signal
          const taskId = currentTaskId
          const areaId = select.value
          const previous = select.dataset.savedArea
          if (!taskId || !modalSignal || select.disabled || areaId === previous) return
          const ticketKey = currentTicketKey
          const hadFocus = document.activeElement === select
          select.disabled = true
          const write = saveTaskField("area_id", areaId || null).then(saved => saved ? areaId : null).finally(() => {
            if (pendingAreaWrites.get(taskId) === write) pendingAreaWrites.delete(taskId)
            if (ticketKey && pendingAreaWrites.get(ticketKey) === write) pendingAreaWrites.delete(ticketKey)
          })
          pendingAreaWrites.set(taskId, write)
          if (ticketKey) pendingAreaWrites.set(ticketKey, write)
          const savedArea = await write
          if (modalSignal.aborted) return
          if (savedArea !== null) select.dataset.savedArea = savedArea
          else if (!taskSaveConflict) select.value = previous ?? ""
          select.disabled = false
          if (hadFocus && document.activeElement === document.body) select.focus({ preventScroll: true })
        }, { signal: __signal })
        // Project change auto-save
        byId("td-project")?.addEventListener("change", async (event) => {
          const select = event.currentTarget as HTMLSelectElement
          const modalSignal = _modalAbortController?.signal
          const projectId = select.value
          select.disabled = true
          const saved = await saveTaskField("project_id", projectId || null)
          if (modalSignal?.aborted) return
          if (saved) select.dataset.savedProject = projectId
          else if (!taskSaveConflict) select.value = select.dataset.savedProject ?? ""
          select.disabled = false
        }, { signal: __signal })

        // Pillar change auto-save & dynamic Principle update
        let pillarPrinciplesController: AbortController | null = null;
        __signal.addEventListener("abort", () => pillarPrinciplesController?.abort(), { once: true });
        document.getElementById("td-pillar")?.addEventListener("change", async (e) => {
          const pillarId = (e.target as HTMLSelectElement).value || null;
          const targetTaskId = currentTaskId;
          const generation = detailGeneration;
          pillarPrinciplesController?.abort();
          const savePromise = saveTaskField("pillar_id", pillarId);
          const principleSelect = document.getElementById("td-principle") as HTMLSelectElement | null;
          if (principleSelect) {
            const controller = new AbortController();
            pillarPrinciplesController = controller;
            await loadPillarPrinciplesOptions(principleSelect, pillarId, {
              signal: AbortSignal.any([__signal, controller.signal]),
              truncate: 33,
              onError: (err) => log.warn("principles-fetch error", err),
            });
            if (__signal.aborted || controller.signal.aborted || currentTaskId !== targetTaskId || detailGeneration !== generation) return;
          }
          await savePromise;
        }, { signal: __signal });

        // Principle change auto-save
        document.getElementById("td-principle")?.addEventListener("change", (e) => {
          saveTaskField("principle_id", (e.target as HTMLSelectElement).value || null);
        }, { signal: __signal });
        // Assigned To: auto-save on change + toast feedback (UX2)
        document
          .getElementById("td-assigned-to")
          ?.addEventListener("change", async (e) => {
            const sel = e.target as HTMLSelectElement
            if (sel.disabled || _isPopulating || !currentTaskId) return
            const val = sel.value || null
            saveTaskField("assigned_to", val)
            const label = val
              ? (sel.options[sel.selectedIndex]?.textContent ?? val)
              : "Unassigned";
            showToast(val ? `Assigned to ${label}` : "Unassigned");
          }, { signal: __signal });
        // UX2: Keyboard shortcut 'A' to focus assignee dropdown in detail panel
        document.addEventListener("keydown", (e) => {
          const panel = byId("task-detail-panel");
          if (!panel || panel.style.display === "none") return;
          if (!tdOverlay.classList.contains("active") || hasPriorityOverlay() || !byId("shortcut-modal")?.classList.contains("hidden")) return;
          if (document.body.classList.contains("has-docked-inspector") && !panel.contains(document.activeElement)) return;
          if (e.key === "a" && !e.ctrlKey && !e.metaKey && !e.altKey && singleKeyShortcutsEnabled()) {
            const active = document.activeElement as HTMLElement;
            if (
              active?.tagName === "INPUT" ||
              active?.tagName === "TEXTAREA" ||
              active?.tagName === "SELECT" ||
              active?.isContentEditable
            )
              return;
            e.preventDefault();
            const assignee = byId("td-assigned-to")
            const disclosure = assignee?.closest("details")
            if (disclosure) disclosure.open = true
            assignee?.focus()

          }
        }, { signal: __signal });
        document
          .getElementById("td-progress")
          ?.addEventListener("input", (e) => {
            const v = (e.target as HTMLInputElement).value;
            const progEl = byId("td-progress-value");
            if (progEl) progEl.textContent = `${v}%`;
          }, { signal: __signal });
        document
          .getElementById("td-progress")
          ?.addEventListener("change", (e) =>
            saveTaskField("progress", Number((e.target as HTMLInputElement).value)),
          { signal: __signal });
        document
          .getElementById("td-color")
          ?.addEventListener("change", (e) =>
            saveTaskField("color", (e.target as HTMLInputElement).value),
          { signal: __signal });
        dueInput.addEventListener("change", () => {
          syncDueNote()
          void saveTaskField("due_date", parseEventInputForSave(dueInput, dueInput.type === "date", floatingDue))
        }, { signal: __signal })
        function saveEventWindow(): void {
          const allDay = allDayEl.checked
          const errEl = byId("td-event-date-error")
          const startIso = parseEventInputForSave(startInput, allDay)
          const endIso = parseEventInputForSave(endInput, allDay)
          const zone = resolveTimezone(window.mSettings?.timezone)
          const invalid = Boolean(
            startIso && endIso && (startIso.length === 10 || endIso.length === 10
              ? validateScheduleWindow(startIso, endIso)
              : calendarStartInstant(endIso, zone) <= calendarStartInstant(startIso, zone)),
          )
          errEl?.toggleAttribute("hidden", !invalid)
          if (invalid) return
          void saveTaskFields({ start_date: startIso, end_date: endIso })
        }
        allDayEl.addEventListener("change", () => {
          syncEventInputsType(allDayEl.checked)
          saveEventWindow()
        }, { signal: __signal })
        for (const input of [startInput, endInput]) input.addEventListener("change", saveEventWindow, { signal: __signal })
        document
          .getElementById("td-event-location")
          ?.addEventListener("change", (e) => {
            const loc = (e.target as HTMLInputElement).value.trim()
            cfApi.setStructuredField("location", loc || undefined, true)
          }, { signal: __signal });
        document
          .getElementById("td-time-tracked")
          ?.addEventListener("change", (e) =>
            saveTaskField(
              "time_tracked",
              Number((e.target as HTMLInputElement).value) || 0,
            ),
          { signal: __signal });

        // ───── Labels + Subtasks (extracted) ─────
        async function calendarTaskVersion(taskId: string): Promise<number | null> {
          const signal = _modalAbortController?.signal
          if (!signal || !canEditCurrentTask(taskId, signal)) return null
          await flushPendingCustomFieldsSave?.()
          const checklist = pendingChecklistSave(taskId)
          if (checklist && !await checklist) return null
          // A second field can queue a write while the first one is in flight.
          while (!signal.aborted && taskSaveQueues.has(taskId)) await taskSaveQueues.get(taskId)
          const location = cfApi.getStructuredField("location")
          if (!canEditCurrentTask(taskId, signal) || taskSaveConflict || failedTaskFields.size ||
              !byId("td-event-date-error")?.hidden || hasChecklistTextDraft?.() ||
              byId("td-checklist-recover")?.hidden === false ||
              byId<HTMLInputElement>("td-event-location")?.value.trim() !== (typeof location === "string" ? location.trim() : "")) return null
          for (const input of [dueInput, startInput, endInput]) {
            if (!input.validity.valid || input.nextElementSibling?.querySelector(".idp-text-input:invalid")) return null
          }
          if (!descEditContainer?.classList.contains("hidden")) {
            descEditor?.flushToTextarea()
            if (tdDescription.value !== _descOriginalValue) return null
          }
          return currentTaskVersion
        }

        const labelsApi = initLabelsAndSubtasks({
          calendarTaskVersion,
          saveTD: saveTaskField,
          getCurrentTaskId: () => currentTaskId,
          openTaskDetail,
          signal: __signal,
        })
        const addLabelChip = labelsApi.addLabelChip
        const repeatPicker = enhanceRecurrenceSelect(repeat, {
          getDialogSignal: () => _modalAbortController?.signal,
          getAnchorDate: () => effectiveTaskScheduledDate({
            task_kind: currentTaskKind,
            due_date: parseEventInputForSave(dueInput, dueInput.type === "date", floatingDue),
            start_date: parseEventInputForSave(startInput, allDayEl.checked),
            end_date: parseEventInputForSave(endInput, allDayEl.checked),
          }),
          signal: __signal,
        })
        for (const field of [dueInput, startInput, endInput, allDayEl, byId("td-task-kind")]) {
          field?.addEventListener("change", repeatPicker.refreshPresets, { signal: __signal })
        }
        // A preview reads the saved schedule only when it is opened. Use the
        // ticket's write queue so changing dates cannot race a skip or Undo.
        let skipVersion: number | null = null
        let skipConsumed = false
        async function previewRepeat(write: boolean) {
          const id = currentTaskId
          const context = currentTaskApiContext()
          const signal = _modalAbortController?.signal
          if (!id || !context || !signal || signal.aborted || skipPanel.hidden || boardWithheld) return
          const live = () => !signal.aborted && currentTaskId === id && !boardWithheld &&
            currentTaskActions.has("edit") && sameTaskApiContext(context, currentTaskApiContext())
          const day = skipDate.value
          const version = skipVersion
          const action = skipDate.disabled ? "undo" : "skip"
          const labels = skipPanel.dataset
          skipButton.disabled = true
          skipHint.textContent = labels.busy!
          await queueTaskWrite(id, async () => {
            if (!live()) return
            try {
              if (write && (version === null || version !== currentTaskVersion || taskSaveConflict)) throw new Error()
              const response = await safeFetch("/api/tasks/" + encodeURIComponent(currentTicketKey || id) + "/repeat", {
                signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "error",
                headers: taskApiHeaders(context, { "Content-Type": "application/json" }),
                ...(write ? { method: "POST", body: JSON.stringify({ action, day, version }) } : {}),
              })
              const state = await response.json()
              if (!live()) return
              if (!response.ok || !Number.isSafeInteger(state.version) ||
                currentTaskVersion !== (write ? version : state.version)) throw new Error()
              if (write) {
                currentTaskVersion = state.version
                if (action === "undo" && skipConsumed) document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { id, action } }))
                showToast((action === "undo" ? labels.restored : labels.skipped)!, "success")
              }
              skipConsumed = state.consumed === true
              skipVersion = state.version
              const choices: string[] = state.skipped ? [state.skipped] : state.dates
              const format = new Intl.DateTimeFormat(document.documentElement.lang || "en-IE", {
                timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric",
              })
              skipDate.replaceChildren(...choices.map(value => new Option(format.format(new Date(value)), value)))
              skipDate.disabled = !!state.skipped
              skipDate.hidden = !choices.length
              skipButton.textContent = (state.skipped ? labels.undo : labels.skip)!
              skipButton.hidden = !choices.length || (!!state.skipped && !state.canUndo)
              skipButton.disabled = false
              skipHint.textContent = (!choices.length ? labels.empty : state.skipped
                ? (state.consumed && state.canUndo ? labels.consumed : labels.skipped)
                : state.finite ? labels.finite : labels.hint)!
            } catch {
              if (!live()) return
              skipButton.hidden = skipDate.hidden = true
              skipHint.textContent = labels.error!
            }
          })
        }
        skipPanel.addEventListener("toggle", () => {
          if (skipPanel.open) void previewRepeat(false)
        }, { signal: __signal })
        skipButton.addEventListener("click", () => void previewRepeat(true), { signal: __signal })
        async function saveRepeat(event: Event) {
          const field = event.target === repeat ? "recurrence_rule" : "recurrence_anchor"
          const input = field === "recurrence_rule" ? repeat : repeatAnchor
          if (input.disabled) return
          const generation = detailGeneration
          const next = input.value
          savingRepeat = generation
          syncTaskActionControls()
          const saved = await saveTaskField(field, next || null)
          if (generation !== detailGeneration) return
          if (field === "recurrence_rule") {
            if (saved) savedRule = next
            else repeatPicker.syncValue(savedRule)
          } else if (saved) savedAnchor = next
          else repeatAnchor.value = savedAnchor
          if (!saved && !taskSaveConflict) failedTaskFields.delete(field)
          savingRepeat = -1
          syncTaskActionControls()
        }
        repeat.addEventListener("change", saveRepeat, { signal: __signal })
        repeatAnchor.addEventListener("change", saveRepeat, { signal: __signal })

        // ───── Custom Fields (extracted) ─────
        const cfApi = initCustomFields({
          saveTD: saveTaskField,
          getSettingsFields: () => _settingsFields,
          getCurrentTaskId: () => currentTaskId,
          signal: __signal,
        })
        cancelCustomFieldSaves = cfApi.cancelPendingSave
        const addCFRow = cfApi.addCFRow
        const setPreservedCFEntries = cfApi.setPreservedEntries
        flushPendingCustomFieldsSave = cfApi.flushPendingCustomFieldsSave


        // Parent search — debounced type-ahead
        let parentSearchTimer: ReturnType<typeof setTimeout> | undefined;
        __signal.addEventListener("abort", () => clearTimeout(parentSearchTimer), { once: true });
        const parentSearchInput = document.getElementById(
          "td-link-parent-search",
        ) as HTMLInputElement | null;
        const parentResultsDiv = byId(
          "td-link-parent-results",
        );

        parentSearchInput?.addEventListener("input", () => {
          clearTimeout(parentSearchTimer);
          const q = parentSearchInput.value.trim();
          if (q.length < 2) {
            if (parentResultsDiv) parentResultsDiv.style.display = "none";
            return;
          }
          parentSearchTimer = setTimeout(async () => {
            try {
              const ctx = currentTaskApiContext()
              const res = await fetch(
                `/api/tasks?q=${encodeURIComponent(q)}&limit=10`,
                ctx ? { headers: taskApiHeaders(ctx) } : undefined,
              );
              if (!res.ok || !parentResultsDiv) return;
              const data = await res.json();
              if (__signal.aborted || parentSearchInput.value.trim() !== q) return
              const tasks = (data.tasks ?? []).filter(
                (t: Record<string, unknown>) => t.id !== currentTaskId,
              );
              if (tasks.length === 0) {
                const empty = document.createElement("div")
                empty.className = "px-3 py-2 text-xs text-text-muted italic"
                empty.textContent = "No matches"
                parentResultsDiv.replaceChildren(empty)
              } else {
                parentResultsDiv.replaceChildren(
                  ...tasks.map((t: Record<string, unknown>) => {
                    const row = document.createElement("div");
                    row.className = "td-parent-result px-3 py-2 text-sm cursor-pointer hover:bg-bg-hover flex items-center gap-2";
                    row.dataset.id = String(t.id ?? "");
                    const iconSpan = document.createElement("span");
                    iconSpan.className = "shrink-0 inline-flex";
                    iconSpan.appendChild(createTypeIconElement(String(t.task_type ?? "task"), 14, typeof t.task_kind === "string" ? t.task_kind : undefined));
                    const titleSpan = document.createElement("span");
                    titleSpan.className = "truncate";
                    titleSpan.textContent = formatTicketDisplay(t.ticket_key, String(t.title ?? "").slice(0, 60), t.id);
                    const typeSpan = document.createElement("span");
                    typeSpan.className = "text-xs text-text-muted ml-auto";
                    typeSpan.textContent = String(t.task_type ?? "task");
                    row.append(iconSpan, titleSpan, typeSpan);
                    return row;
                  }),
                );
                // Click handler for each result
                parentResultsDiv
                  .querySelectorAll(".td-parent-result")
                  .forEach((el) => {
                    el.addEventListener("click", async () => {
                      const newParentId = (el as HTMLElement).dataset.id;
                      if (newParentId) {
                        const modalSignal = _modalAbortController?.signal
                        const ok = await saveTaskField("parent_id", newParentId);
                        if (modalSignal?.aborted || !ok) return
                        parentSearchInput.value = "";
                        parentResultsDiv.style.display = "none";
                        openTaskDetail(currentTaskId!);
                      }
                    }, { signal: __signal });
                  });
              }
              parentResultsDiv.style.display = "block";
            } catch {
              /* search failed silently */
            }
          }, 300);
        }, { signal: __signal });

        parentSearchInput?.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && parentResultsDiv?.style.display === "block") {
            e.preventDefault()
            clearTimeout(parentSearchTimer)
            parentResultsDiv.style.display = "none"
            parentSearchInput.value = ""
          }
        }, { signal: __signal });

        // ───── Related Links (extracted) ─────
        const relatedLinksApi = initRelatedLinks({
          getCurrentTaskId: () => currentTaskId,
          openTaskDetail,
          saveTD: saveTaskField,
          signal: __signal,
        })
        const loadRelatedLinks = relatedLinksApi.loadRelatedLinks


        doneButton?.addEventListener("click", () => {
          if (statusSelect) void saveDetailStatus(isDoneStatus(statusSelect.value) ? "pending" : "complete")
        }, { signal: __signal })

        // Toggle promoted (sash highlight & top of lane)
        promoteButton?.addEventListener("click", async () => {
          const taskId = currentTaskId
          if (!taskId || promoteButton.disabled || boardWithheld) return
          const generation = detailGeneration
          const wasPromoted = promoteButton.getAttribute("aria-pressed") === "true"
          const nextPromoted = !wasPromoted
          pendingPromotionGeneration = generation
          syncTaskActionControls()
          promoteButton.setAttribute("aria-pressed", String(nextPromoted))
          try {
            const saved = await saveTaskField("is_promoted", nextPromoted)
            if (__signal.aborted || boardWithheld || generation !== detailGeneration || currentTaskId !== taskId) return
            if (!saved) {
              promoteButton.setAttribute("aria-pressed", String(wasPromoted))
              return
            }
            const promoteLabel = nextPromoted
              ? (window.mI18n?.get("kanban.demote_card") ?? "Remove promotion")
              : (window.mI18n?.get("kanban.promote_card") ?? "Promote to top")
            promoteButton.title = promoteLabel
            promoteButton.setAttribute("aria-label", promoteLabel)
            showToast(nextPromoted
              ? (window.mI18n?.get("kanban.card_promoted") ?? "Promoted to the top of the lane")
              : (window.mI18n?.get("kanban.card_demoted") ?? "Promotion removed"))
            document.dispatchEvent(new CustomEvent("kanban:detail-changed", { detail: { id: taskId } }))
          } finally {
            if (pendingPromotionGeneration === generation) {
              pendingPromotionGeneration = undefined
              syncTaskActionControls()
            }
          }
        }, { signal: __signal })

        // Duplicate task
        document
          .getElementById("td-duplicate")
          ?.addEventListener("click", async () => {
            const taskId = currentTaskId;
            if (!taskId || boardWithheld || __signal.aborted) return;
            const ctx = currentTaskApiContext();
            const search = searchSession;
            const generation = detailGeneration;
            const write = search ? beginScopedWrite() : undefined;
            const stale = () =>
              __signal.aborted ||
              boardWithheld ||
              (search && generation !== detailGeneration) ||
              !sameTaskApiContext(ctx, currentTaskApiContext());
            try {
              const res = await fetch(
                `/api/tasks/${encodeURIComponent(taskId)}/duplicate`,
                {
                  method: "POST",
                  ...(ctx ? { headers: taskApiHeaders(ctx) } : {}),
                  ...(write ? { signal: write.signal } : {}),
                },
              );
              if (stale()) return;
              if (!res.ok) {
                showToast("Failed to duplicate", "error");
                return;
              }
              const data = await res.json();
              if (stale()) return;
              showToast(`Duplicated → ${data.title}`, "success");
              document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { id: data.id, action: "duplicate" } }));
              if (!search?.queued) void openTaskDetail(data.id);
            } catch {
              if (stale()) return;
              showToast("common.network_error", "error");
            } finally {
              write?.finish();
            }
          }, { signal: __signal });

        const askAi = document.querySelector<HTMLButtonElement>("#td-ask-ai")
        askAi?.addEventListener("click", async () => {
          const taskId = currentTaskId
          const signal = _modalAbortController?.signal
          if (!taskId || !signal || signal.aborted || askAi.getAttribute("aria-busy") === "true") return
          askAi.setAttribute("aria-disabled", "true")
          askAi.setAttribute("aria-busy", "true")
          askAi.classList.add("opacity-60")
          byId("td-ai-response")?.remove()

          function resetButton() {
            if (!askAi) return
            askAi.removeAttribute("aria-disabled")
            askAi.removeAttribute("aria-busy")
            askAi.classList.remove("opacity-60")
          }
          signal.addEventListener("abort", resetButton, { once: true })
          try {
            const result = await askAIForTask(taskId, signal)
            if (signal.aborted || currentTaskId !== taskId) return
            if (result.source === "ha-assist") {
              const response = document.createElement("div")
              response.id = "td-ai-response"
              response.className = "mt-2 p-3 bg-accent/10 border border-accent/20 rounded-md text-xs text-text-secondary leading-relaxed"
              const header = document.createElement("div")
              header.className = "flex justify-between items-center mb-1.5"
              const title = document.createElement("strong")
              title.className = "text-accent text-[11px]"
              title.textContent = "AI Response"
              const dismiss = document.createElement("button")
              dismiss.type = "button"
              dismiss.id = "td-ai-dismiss"
              dismiss.className = "text-text-muted hover:text-text-primary text-xs px-1"
              dismiss.setAttribute("aria-label", "Dismiss AI response")
              dismiss.textContent = "×"
              header.append(title, dismiss)
              const body = document.createElement("div")
              body.className = "whitespace-pre-wrap"
              body.textContent = result.response
              response.replaceChildren(header, body)
              askAi.parentElement?.after(response)
              dismiss.addEventListener("click", () => response.remove(), { signal })
            }
          } catch (err) {
            if (signal.aborted || currentTaskId !== taskId) return
            log.error("AI context error", err)
            showToast("settings.ai_handoff_context_failed", "error")
          } finally {
            signal.removeEventListener("abort", resetButton)
            if (!signal.aborted && currentTaskId === taskId) resetButton()
          }
        }, { signal: __signal })


        // Delete
        document
          .getElementById("td-delete")
          ?.addEventListener("click", async () => {
            const taskId = currentTaskId
            if (!taskId || !currentTaskActions.has("delete") || boardWithheld || !_modalAbortController || _modalAbortController.signal.aborted) return
            if (taskSaveConflict) { showTaskWriteConflict(); return }
            const version = currentTaskVersion
            const context = currentTaskApiContext()
            const search = searchSession
            const generation = detailGeneration
            const lifetime = _modalAbortController.signal
            const confirmationSignal = AbortSignal.any([__signal, lifetime, ...(search ? [search.lifetime.signal] : [])])
            const stale = () => generation !== detailGeneration || boardWithheld || confirmationSignal.aborted || !sameTaskApiContext(context, currentTaskApiContext())
            const ok = await confirmDialog({
              message: "This task will be permanently deleted.",
              variant: "danger",
              confirmText: "Delete Task",
              title: "Delete Task",
              signal: confirmationSignal,
            });
            if (!ok || stale() || taskId !== currentTaskId) return
            const scopedWrite = beginScopedWrite()
            try {
              const result = await deleteVersionedTask(taskId, version, context,
                AbortSignal.any([confirmationSignal, ...(scopedWrite ? [scopedWrite.signal] : []), AbortSignal.timeout(7_000)]))
              if (stale()) return
              if (result.ok) {
                const deferred = deferral.removing(taskId)
                hasChecklistTextDraft = undefined
                closeTD("discard")
                if (!deferred && !scopedWrite) document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "task-deleted" } }))
              } else {
                taskSaveConflict = true
                showTaskWriteConflict()
              }
            } catch {
              if (stale()) return
              taskSaveConflict = true
              showTaskWriteConflict()
            } finally {
              scopedWrite?.finish()
            }
          }, { signal: __signal });

        function canEditCurrentTask(taskId: string, signal: AbortSignal) {
          return !signal.aborted && taskLoaded && !boardWithheld && currentTaskId === taskId && currentTaskActions.has("edit")
        }

        let commentAttempt: { taskId: string, draft: string, key: string } | undefined
        commentButton?.addEventListener("click", async () => {
          const taskId = currentTaskId
          const ticketKey = currentTicketKey
          const signal = _modalAbortController?.signal
          const draft = commentInput?.value
          if (!taskId || !signal || !canEditCurrentTask(taskId, signal) || !commentInput || !draft?.trim()) return

          closeTaskReferences()
          postingComment = signal
          commentButton.disabled = true
          commentError?.setAttribute("hidden", "")
          let participantDenied = false
          let mentionFailure: Awaited<ReturnType<typeof readCommentMentionProblem>>
          const mentionHeaders = commentMentionWriteHeaders(draft)
          const hasMentions = Boolean(mentionHeaders[commentMentionContextHeader])
          if (hasMentions && (commentAttempt?.taskId !== taskId || commentAttempt.draft !== draft)) {
            commentAttempt = { taskId, draft, key: `${Date.now()}.${crypto.randomUUID()}` }
          }
          try {
            const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/comments`, {
              method: "POST",
              headers: { "content-type": "application/json", ...mentionHeaders,
                ...(hasMentions && commentAttempt ? { [commentAttemptHeader]: commentAttempt.key } : {}) },
              body: JSON.stringify({ content: draft }),
              signal,
            })
            if (!response.ok) {
              participantDenied = await isActiveParticipantProblem(response)
              mentionFailure = await readCommentMentionProblem(response)
              throw new Error("Comment request failed")
            }
            const receipt: unknown = await response.json()
            if (!receipt || typeof receipt !== "object" || !("id" in receipt) ||
              typeof receipt.id !== "number" || !Number.isSafeInteger(receipt.id) || receipt.id < 1) {
              throw new Error("Comment response did not include a valid receipt")
            }
            notifyInactivityTaskChanged(taskId)
            if (signal.aborted) return
            if (commentInput.value === draft) commentInput.value = ""
            commentAttempt = undefined
            const { id } = receipt
            postingComment = undefined
            if (!signal.aborted) await loadComments({ id: taskId, ticket_key: ticketKey }, signal, null, id)
          } catch {
            if (!signal.aborted && commentError) {
              commentError.textContent = (participantDenied ? commentError.dataset.participantRequired
                : mentionFailure === "context" ? commentError.dataset.mentionContextChanged
                : mentionFailure ? commentError.dataset.mentionFailed : commentError.dataset.failed) ?? ""
              commentError.removeAttribute("hidden")
              if ((participantDenied || mentionFailure) && [document.body, commentButton].includes(document.activeElement as HTMLElement)) commentInput.focus()
            }
          } finally {
            if (!signal.aborted) {
              postingComment = undefined
              commentButton.disabled = !byId("td-retry-comments")?.hidden
            }
          }
        }, { signal: __signal })

        byId("td-copy-link")?.addEventListener("click", async () => {
          if (!currentTaskId) return
          const taskId = currentTaskId
          const link = await shareWorkLink(taskDetailPath(currentTicketKey ?? taskId), __signal)
          if (__signal.aborted || currentTaskId !== taskId) return
          if (!link) {
            showToast("Open Meitheal in Home Assistant and try copying the link again.", "error")
            return
          }
          const copied = await copyToClipboard(link)
          if (__signal.aborted || currentTaskId !== taskId) return
          if (copied) {
            copyFallback?.setAttribute("hidden", "")
            showToast("task_modal.link_copied", "success")
          } else if (copyFallback && copyValue) {
            copyFallback.removeAttribute("hidden")
            copyValue.value = link
            copyValue.focus()
            copyValue.select()
          }
        }, { signal: __signal })

        // Close
        tdClose?.addEventListener("click", () => closeTD(), { signal: __signal })
        tdOverlay?.addEventListener("click", (e) => {
          if (e.target === tdOverlay && !focusMode && !document.body.classList.contains("has-docked-inspector")) closeTD("discard")
        }, { signal: __signal });

        function checkTaskLocation(fromHistory = false) {
          if (waitForDetailWrites(() => checkTaskLocation(fromHistory))) return
          if (fromHistory) {
            restoreTaskBackgroundUrl()
            saveNavigationState()
          }
          const url = new URL(window.location.href)
          const taskId = ticketIdFromPath(url.pathname, window.__ingress_path) ?? getLegacyTaskId(url.hash) ?? url.searchParams.get("open") ?? url.searchParams.get("ticket")
          const commentTarget = url.searchParams.get("comment")
          if (fromHistory && ticketClose) {
            if (taskId === null && history.state?.ticketBackground === ticketClose.background) {
              ticketClose.arrived = true
              reopenAfterTicketClose()
              return
            }
            discardTicketReopen()
            ticketClose = undefined
          }
          if (taskId === null) closeTD("discard", false)
          else if (tdOverlay.dataset.suppressUrlOpen !== "true" &&
            (!sameTaskLocator(taskId, currentTaskId, currentTicketKey) || commentTarget !== currentCommentTarget || !tdOverlay.classList.contains("active"))) {
            void openTaskDetail(taskId, commentTarget, undefined, fromHistory ? false : "resolve")
            if (fromHistory) {
              const generation = detailGeneration
              // The browser can restore a Settings anchor after popstate finishes.
              requestAnimationFrame(() => {
                if (!__signal.aborted && generation === detailGeneration && tdOverlay.classList.contains("active") &&
                    !tdOverlay.contains(document.activeElement)) tdClose?.focus({ preventScroll: true })
              })
            }
          }
        }
        const discardSearchDetail = () => { if (searchSession) closeTD("history") }
        window.addEventListener("popstate", discardSearchDetail, { capture: true, signal: __signal })
        window.addEventListener("hashchange", discardSearchDetail, { capture: true, signal: __signal })
        window.addEventListener("pagehide", discardSearchDetail, { signal: __signal })
        window.addEventListener("popstate", () => {
          const returning = ticketClose || tdOverlay.classList.contains("active")
          checkTaskLocation(true)
          const origin = document.activeElement
          if (!returning || !location.hash || !(origin instanceof HTMLElement) || !origin.closest("#dashboard-shell")) return

          // The browser can clear the restored row focus when it scrolls to the fragment.
          const generation = detailGeneration
          const href = location.href
          requestAnimationFrame(() => {
            if (__signal.aborted || boardRevoked || boardWithheld || generation !== detailGeneration ||
                location.href !== href || document.activeElement !== document.body || tdOverlay.classList.contains("active")) return
            const target = origin.hasAttribute("data-dashboard-task") ? dashboardTaskFocus(origin) : origin
            target?.focus({ preventScroll: true })
          })
        }, { signal: __signal })
        window.addEventListener("meitheal:ticket-history", () => checkTaskLocation(true), { signal: __signal })
        window.addEventListener("hashchange", () => checkTaskLocation(true), { signal: __signal })
        checkTaskLocation()

        // Expose openTaskDetail globally for cross-page use (table, index new-task flow)
        window.openTaskDetail = openTaskDetail;
        const openPinnedTaskDetail = (taskId: string, reconcile: () => void) => {
          if (!tdOverlay.isConnected || __signal.aborted || boardWithheld) return
          if (ticketClose) {
            queueTicketReopen(ticketClose, () => openPinnedTaskDetail(taskId, reconcile))
            return
          }
          if (tdOverlay.classList.contains("active")) return
          pinnedSession = { reconcile, dirty: false, pending: 0 }
          void openTaskDetail(taskId)
        }
        window.openPinnedTaskDetail = openPinnedTaskDetail
        __signal.addEventListener("abort", () => {
          if (window.openTaskDetail === openTaskDetail) delete window.openTaskDetail
          if (window.openPinnedTaskDetail === openPinnedTaskDetail) delete window.openPinnedTaskDetail
        }, { once: true })

        // Delegated click → open task detail for any task element
        // P1-3: Also handles keyboard activation (Enter/Space) for a11y
        function handleTaskActivation(event: Event) {
          const target = event.target
          if (event.defaultPrevented || !(target instanceof Element)) return
          const link = target.closest<HTMLAnchorElement>("a[data-task-detail-link]")
          if (link) {
            if (!(event instanceof MouseEvent) || event.type !== "click" || event.button !== 0 ||
                event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
                (link.target && link.target !== "_self") || link.hasAttribute("download")) return
            const id = link.dataset.taskDetailLink
            if (!id) return
            event.preventDefault()
            void openTaskDetail(id, new URL(link.href).searchParams.get("comment"), undefined, true, link)
            return
          }
          if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return
          if (target.closest("button, a, input, label, select, textarea, .task-actions, .action-btn")) return
          if (target instanceof HTMLElement && target.isContentEditable) return

          const taskEl = target.closest<HTMLElement>(
            ".task-item, .kanban-card, .bento-card, tr[data-id], [data-task-id]",
          )
          const taskId = taskEl && (taskEl.dataset.id || taskEl.dataset.taskId)
          if (taskEl && taskId) {
            event.preventDefault()
            event.stopPropagation()
            // Clean up search dropdown if opened from search results
            if (taskEl.closest("#search-results")) {
              const sr = byId("search-results");
              const si = byId(
                "global-search",
              ) as HTMLInputElement;
              if (sr) sr.style.display = "none";
              if (si) si.value = "";
            }
            openTaskDetail(taskId);
          }
        }
        document.body.addEventListener("click", event => {
          if (event.target instanceof Element && event.target.closest("a[data-task-detail-link]")) handleTaskActivation(event)
        }, { signal: __signal, capture: true })
        document.body.addEventListener("click", handleTaskActivation, {
          signal: __signal,
        });
        // P1-3: Keyboard activation for kanban cards and task items
        document.body.addEventListener("keydown", handleTaskActivation, {
          signal: __signal,
        });

        // === Refresh open detail panel when checklist step converts to child task ===
        document.addEventListener("meitheal:refresh-task-detail", (event) => {
          const requestedId = (event as CustomEvent<{ taskId?: string }>).detail?.taskId
          if (requestedId && requestedId === currentTaskId && tdOverlay.classList.contains("active")) {
            void openTaskDetail(requestedId)
          }
        }, { signal: __signal })
        });

