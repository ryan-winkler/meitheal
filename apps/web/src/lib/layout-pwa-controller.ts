// layout-pwa-controller.ts — Extracted from Layout.astro
// Handles: Service Worker registration, install prompt capture,
// app installed tracking, and SW update toast.

import { assertOfflinePartition, currentOfflinePartition } from "@domains/offline/offline-store"
import type { SyncEventDetail } from "@domains/offline/sync-engine"
import {
  registerServiceWorker,
  activateServiceWorker,
  type SwUpdateEventDetail,
} from "@domains/offline/sw-register"
import { dialogText } from "@lib/dialog-overlay"
import { pageLifecycle } from "@lib/page-lifecycle"
import {
  buildOfflineSyncSummary,
  OFFLINE_QUEUE_EVENT,
  replay as currentReplay,
  replayOfflineMutations,
} from "@lib/pwa-offline-sync"
import { announceStatus, dismissToast, pushToast, showToast } from "@lib/toast"

window.__meithealPwaGlobalAc?.abort()
const globalAc = new AbortController()
window.__meithealPwaGlobalAc = globalAc
const { signal: globalSignal } = globalAc
const options = { signal: globalSignal }

// Register service worker on page load (or immediately if module loaded after DOMContentLoaded)
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => registerServiceWorker(), { once: true, signal: globalSignal })
} else {
  registerServiceWorker()
}

// Capture install prompt — store globally for install banner + settings
window.addEventListener("beforeinstallprompt", (e: any) => {
  e.preventDefault()
  window.__pwa_install_prompt = e
  window.dispatchEvent(new CustomEvent("meitheal-pwa-installable"))
}, options)

// Track installation
window.addEventListener("appinstalled", () => {
  window.__pwa_install_prompt = null
  window.dispatchEvent(new CustomEvent("meitheal-pwa-installed"))
}, options)

export async function consumePwaInstallPrompt(): Promise<"accepted" | "dismissed" | "error" | "none"> {
  const prompt = window.__pwa_install_prompt
  if (!prompt) return "none"
  window.__pwa_install_prompt = null
  window.dispatchEvent(new Event("meitheal-pwa-prompt-consumed"))
  let outcome: "accepted" | "dismissed" | "error" = "error"
  try {
    await prompt.prompt()
    outcome = (await prompt.userChoice).outcome
  } catch {
    outcome = "error"
  }
  if (outcome === "accepted") {
    offerPostInstallNotifications()
  }
  return outcome
}

function offerPostInstallNotifications(): void {
  if (!("Notification" in window) || Notification.permission !== "default") return
  pushToast({
    id: "pwa-enable-notifications",
    type: "info",
    icon: "bell",
    message: "Meitheal installed! Enable task reminders and notifications?",
    duration: 10000,
    action: {
      id: "pwa-enable-notifications-btn",
      label: "Enable notifications",
      primary: true,
      onClick: async () => {
        try {
          const result = await Notification.requestPermission()
          if (result === "granted") {
            showToast("Notifications enabled", "success")
          }
          window.dispatchEvent(new Event("meitheal:notification-permission-changed"))
        } catch {
          // Ignore unsupported browser permission errors
        }
      },
    },
  })
}

export interface SwActivationButtonOptions {
  button: HTMLElement
  target: ServiceWorker | (() => Promise<ServiceWorker | null>)
  signal: AbortSignal
  onBeforeActivate?: () => boolean
  onPendingChange?: (pending: boolean) => void
}

export async function activateSwWithButtonUi({
  button,
  target,
  signal,
  onBeforeActivate,
  onPendingChange,
}: SwActivationButtonOptions): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return
  const labelEl = button.querySelector("span") ?? button
  const label = labelEl.textContent
  const pendingText = dialogText("settings.pwa_refresh_pending", "Updating…")
  onPendingChange?.(true)
  button.setAttribute("aria-disabled", "true")
  button.setAttribute("aria-busy", "true")
  labelEl.textContent = pendingText
  announceStatus(pendingText)
  let reloading = false
  try {
    if (onBeforeActivate?.()) return
    const workerOrPromise = typeof target === "function" ? target() : target
    const ready = await activateServiceWorker(workerOrPromise, signal)
    if (signal.aborted) return
    if (ready) {
      reloading = true
      window.location.reload()
      return
    }
    showToast("settings.pwa_refresh_failed", "error")
  } finally {
    if (!reloading) {
      onPendingChange?.(false)
      button.removeAttribute("aria-disabled")
      button.removeAttribute("aria-busy")
      labelEl.textContent = label
      announceStatus("")
    }
  }
}

// SW update toast — show when new version available (unless user explicitly dismissed this worker)
let offeredWorker: ServiceWorker | undefined
let shownWorker: ServiceWorker | undefined
let dismissedWorker: ServiceWorker | undefined
let toastActivationPending = false
function showUpdateToast() {
  if (!offeredWorker || offeredWorker === dismissedWorker || offeredWorker.state === "redundant" ||
    (shownWorker === offeredWorker && document.getElementById("sw-update-btn"))) return
  const targetWorker = offeredWorker
  shownWorker = targetWorker
  pushToast({
    id: "sw-update",
    type: "info",
    icon: "refresh",
    message: "toast.pwa_update_available",
    persistent: true,
    duration: Infinity,
    onDismiss: () => {
      if (shownWorker === targetWorker) shownWorker = undefined
      if (offeredWorker === targetWorker) dismissedWorker = targetWorker
    },
    action: {
      id: "sw-update-btn",
      label: "toast.pwa_refresh",
      primary: true,
      closeOnClick: false,
      onClick: async (event) => {
        const refresh = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
        if (!offeredWorker || !refresh) return
        const ac = new AbortController()
        const onPageHide = () => ac.abort()
        window.addEventListener("pagehide", onPageHide, { once: true })
        try {
          await activateSwWithButtonUi({
            button: refresh,
            target: offeredWorker,
            signal: ac.signal,
            onPendingChange: (pending) => { toastActivationPending = pending },
          })
        } finally {
          window.removeEventListener("pagehide", onPageHide)
        }
      },
    },
  })
}

window.addEventListener("meitheal-sw-update", ((e: CustomEvent<SwUpdateEventDetail>) => {
  if (e.detail?.type === "update-activated") {
    if (!toastActivationPending) {
      offeredWorker = undefined
      shownWorker = undefined
      dismissToast("sw-update")
    }
    return
  }
  if (e.detail?.type !== "update-available") return
  const worker = e.detail.worker
  if (offeredWorker !== worker) toastActivationPending = false
  offeredWorker = worker
  worker.addEventListener("statechange", () => {
    if (worker.state === "redundant" && offeredWorker === worker) {
      toastActivationPending = false
      offeredWorker = undefined
      shownWorker = undefined
      dismissToast("sw-update")
    }
  }, options)
  if (dismissedWorker !== offeredWorker) showUpdateToast()
}) as EventListener, options)
pageLifecycle.onPageLoad(() => {
  if (!globalSignal.aborted) {
    showUpdateToast()
    void flushOfflineOutbox().catch(() => {})
  }
})

// ── Offline Connectivity Indicator & Outbox Replay ──
let pendingOfflineCount = 0
let offlineReplayFailed = false
let deferredPartition: ReturnType<typeof currentOfflinePartition> = null

function syncOfflineBanner() {
  const banner = document.getElementById("meitheal-offline-banner")
  if (!banner) return
  const offline = !navigator.onLine
  banner.hidden = !offline && pendingOfflineCount === 0
  const textEl = document.getElementById("meitheal-offline-banner-text")
  if (textEl) {
    textEl.textContent = offline
      ? buildOfflineSyncSummary(pendingOfflineCount, 0)
      : offlineReplayFailed ? "Offline changes remain saved for review."
        : `Syncing ${pendingOfflineCount} pending offline ${pendingOfflineCount === 1 ? "change" : "changes"}…`
  }
}

function replayPaused() {
  return document.hidden || document.body.dataset.workPaused || document.documentElement.dataset.ingressDenied
}

async function flushOfflineOutbox(partition = currentOfflinePartition()) {
  if (!partition) return
  assertOfflinePartition(partition)
  // A worker or online event can arrive before the page finishes verifying.
  // Consume the deferral before replay, which performs its own Board check.
  if (replayPaused()) {
    deferredPartition = partition
    return
  }
  // An interrupted queue read can finish after the page is already visible.
  // Wait for that replay to release its shared promise before resuming.
  if (currentReplay) return currentReplay.finally(resumeOfflineOutbox)
  deferredPartition = null
  const result = await replayOfflineMutations()
  assertOfflinePartition(partition)
  offlineReplayFailed = result.failed > 0
  window.dispatchEvent(new CustomEvent(OFFLINE_QUEUE_EVENT, { detail: { count: result.remaining } }))
  if (result.synced > 0) {
    showToast(buildOfflineSyncSummary(0, result.synced), "success")
    document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { dataOnly: true } }))
  }
}

function resumeOfflineOutbox() {
  if (deferredPartition && navigator.onLine) void flushOfflineOutbox(deferredPartition).catch(() => {})
}
// Only an unsent operation can defer replay, even after earlier writes succeeded.
window.addEventListener("meitheal-sync", (({ detail }: CustomEvent<SyncEventDetail>) => {
  if (!detail.deferred) return
  deferredPartition = detail.deferred
  // Missing Board verification alone must wait for a positive check.
  if (detail.interrupted) resumeOfflineOutbox()
}) as EventListener, options)
document.addEventListener("meitheal:board-verified", resumeOfflineOutbox, options)
document.addEventListener("visibilitychange", resumeOfflineOutbox, options)
document.addEventListener("astro:before-swap", () => { deferredPartition = null }, options)

window.addEventListener(OFFLINE_QUEUE_EVENT, ((e: CustomEvent<{ count?: number }>) => {
  if (typeof e.detail?.count === "number") {
    pendingOfflineCount = e.detail.count
    syncOfflineBanner()
  }
}) as EventListener, options)

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    if (event.data?.type === "SYNC_TRIGGERED") {
      void flushOfflineOutbox().catch(() => {})
    }
  }, options)
}

window.addEventListener("offline", () => {
  syncOfflineBanner()
  announceStatus("Offline mode active")
}, options)

window.addEventListener("online", () => {
  syncOfflineBanner()
  announceStatus("Back online")
  void flushOfflineOutbox().catch(() => {})
}, options)

window.addEventListener("meitheal:work-access-stale", () => {
  if (document.body.dataset.workPaused || document.querySelector("#new-pwa-capture-form, #new-task-overlay.active, #workspace-quick-add.show")) return
  pushToast({
    id: "work-access-stale",
    type: "warning",
    icon: "refresh",
    message: "Work access updated in another session.",
    duration: 8000,
    action: {
      id: "work-access-stale-refresh-btn",
      label: "Refresh",
      primary: true,
      onClick: () => window.location.reload(),
    },
  })
}, options)

syncOfflineBanner()
