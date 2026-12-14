---
type: "Guide"
title: "PWA and offline work"
description: "Install Meitheal and recover pending changes in the correct account and Board."
---

# PWA and offline work

Meitheal caches static assets such as scripts, CSS, fonts and icons. Work pages and APIs require network verification. The static offline fallback contains no personal work.

The existing IndexedDB engine can retain supported task edits and pending operations for the verified account, installation and Board that created them. Switching accounts or Boards does not transfer a queue. Previously unpartitioned legacy browser data stays unclaimed for manual recovery; it is not automatically assigned to the next visitor.

Open a task shortcut while connected to establish its Board context. In browsers that support opening a new app window, the shortcut opens its target there and preserves the current form. If the browser is offline when you choose to save, the shortcut can store the entry in that Board’s outbox. Look for **Saved offline**. Reopen the original Board while connected to sync it. Opening a shortcut from a closed app still requires a connection. The Routine shortcut opens the connected Routine editor.

Home Assistant ingress can open a shortcut directly in the browser. The form establishes the current Board and account before submission and requires current write permission when it saves.

Check **Adding to** before entering a title. The destination shows the Board and any selected Area or Project. Choose the task type first. Switching types opens a fresh form in that destination. If you have entered text or steps, choose **Keep editing** to stay or **Discard entry** to leave. **Back to** returns to the selected Board. After a confirmed save, choose **Open** to see the ticket in the same Home Assistant session.

If the form cannot confirm an online save, it keeps the entry on this page and leaves it out of the outbox. Check the Board first. Retrying the unchanged entry in the same open form reuses the original request. Editing the entry or reloading the page can start a different request.

If a saved edit has an unknown action or task ID, Meitheal stops before sending it. This keeps the original edit and the items that follow it in order. Check the original Board for the task before entering it again. Keep the browser data until you have recovered the work.

## Keep an unfinished task during sign-in

Keep the original page open. If Meitheal cannot verify access, it hides the Board and holds the task form, Quick add or shortcut entry in that page. Home Assistant manages sign-in.

Choose the thumbnail to preview an attached image. Use the separate trash button to delete it. Meitheal asks for confirmation before removal.

An open image preview closes so you can use the verification controls. After access returns, focus returns to the image thumbnail if it is still available. Open it again if needed. Your unfinished comment stays in the editor.

1. Choose **Open Home Assistant**. If the browser blocks the link, open Home Assistant in another tab in the same browser.
2. Open Meitheal with the original account. Return to the first page and choose **Retry verification** if the form is still hidden.
3. Check the destination and the last save result. Verification only restores access. For an uncertain result, choose **Check save** if available or look for the task on its Board. For a rejected save, correct the entry and submit it when ready.

A missing proof, a timeout or a disconnected browser leaves the form hidden. If the installed shortcut and browser use separate sessions, the original page may still need sign-in. If requests are limited, wait before retrying. If personal labels changed, **Refresh page** loads the new labels and discards unsaved work. An account change or confirmed loss of Board access removes the old editor.

Unsaved input depends on the original page staying open. Reloading, closing the tab or the browser discarding the page can lose it. An interruption creates no private draft. Existing private drafts keep their usual verification and expiry limits.

## Pending changes

A pending operation keeps its original Board, actor, placement and retry identity. Reconnect using the same account and Board. Do not create another task just because the response was lost.

If you switch away and return while the queue is loading, saved changes can resume once the original Board is verified. If access pauses between two offline saves, the first can already be on the Board. Once verification succeeds, Meitheal can resume the unsent change. Check the original Board before entering either task again.

If you close the app while a change is pending, reopen it while connected and
return to the original account and Board. Replay runs in the open app after it
verifies that context. If the connection returns while the page is hidden or waiting for verification, bring the page back into view and finish verification. Only entries you saved offline can sync. Text still in the open form stays there.

Capture receipts require a connection. The App checks the original attempt at `GET /api/tasks?captureReceipt=1`; this is the only receipt lookup route. Receipt checks bypass HTTP and service-worker caches. An offline or denied check leaves the save unconfirmed. Retry the original check when connected.

The service worker removes older cached work pages, APIs and receipts when it takes control. Another application's caches remain untouched. It does not turn a cached response into evidence of current permission.

## Conflicts and access changes

A conflict, revoked permission or switched account does not trigger an automatic last-write-wins retry. Keep the pending change, return to its original context and review the current server state. Losing access hides private content. A healthy reconnect can revalidate eligible retained drafts.

Use **Settings → App & Companion** for install and local-storage controls. Clearing storage affects the current account/Board partition only and refuses to erase pending operations. Export or recover pending work before clearing it.

## What needs a connection

Opening work pages, refreshing task lists, verifying access, checking receipts, Calendar/Todo/Grocy sync and webhook delivery need a connection. Notifications and browser storage also depend on the browser's supported APIs and permissions. Do not interpret an unavailable task list as an empty Board.

The app manifest provides the Meitheal icon and Today, Calendar and Settings shortcuts. The sync indicator distinguishes pending operations, an active upload, confirmed saves and offline state. A confirmed local save and a confirmed server acknowledgement are different states.

## Install and Service Worker updates

Meitheal prompts for PWA installation through `apps/web/src/components/pwa/PwaInstallBanner.astro` (triggered by `beforeinstallprompt` on secure origins) and **Settings → App & Companion**. Behind Home Assistant ingress, `apps/web/public/sw.js` derives its `ingressPath` scope from `self.registration.scope` and precaches `/offline.html`, `/manifest.webmanifest`, and `/icon-192.png`.

Consuming an install prompt immediately clears the shared prompt and hides both install controls while the browser choice is pending. A fresh `beforeinstallprompt` event offers installation again. Only `appinstalled` shows the installed badge; accepting or declining the prompt does not confirm installation.

When an updated Service Worker waits to activate, `#toast-container` shows a persistent update prompt (`#sw-update-btn`), and **Settings → App & Companion** exposes **Update & reload** (`#pwa-update-settings-btn`) and **Force App Update** (`#pwa-force-update-btn`). Clicking any of those controls sets `aria-disabled="true"` and `aria-busy="true"`, announces status via `#sync-announcer` (`announceStatus()`), and clears state on failure or timeout so the user can retry. If activation completes elsewhere (`update-activated`), the persistent toast and idle Settings update prompt clear automatically. See [Toast Notifications Reference](toast-notifications.md) for banner suppression and Top-Layer stacking rules.

## Verification

Choose **New Event**, set **Starts**, and enter an optional **Ends** time. An end at or before the start keeps the form open. After saving, check the date on the Board calendar.

Open a task shortcut for a Project on a named Board. Switch to **Checklist**, enter a title and one step, then save. Confirm the new ticket opens in the same Home Assistant panel and belongs to the selected Project. On a disposable installation, run `pwa-board-capture.spec.ts` to check the same flow after a missing confirmation.

Test an account switch during an IndexedDB read, a Board switch during capture, offline receipt checks, permission revocation and replay of an unchanged attempt. After building the exact candidate, run the worker cache-policy and offline-context browser suites. A source-worker check does not qualify the minified package or the installed Home Assistant ingress/PWA scope.
