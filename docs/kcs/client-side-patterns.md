---
type: "Guide"
title: "Client-Side Patterns & HMR Gotchas"
description: "Implement client controls that work with the application lifecycle."
---

# Client-Side Patterns & HMR Gotchas

> **Last updated:** 2026-11-13 | **Domain:** `apps/web/src/`

## Overview

Meitheal's frontend runs entirely as Astro SSR with client-side JavaScript in `<script>` blocks. This creates specific patterns and pitfalls around event listener management, especially during development with Vite's Hot Module Replacement (HMR).

## Repeated DOM calls in production

Keep direct DOM calls readable in source. The production client build uses the TypeScript parser to find repeated direct document calls with one literal string and shares a small helper within a module before minification. It preserves the method receiver and arguments. Optional calls, callbacks and modules that might bind a replacement global keep their original calls.

If a browser interaction differs between dev and the built app, run the compact DOM tests, build the web application and reproduce it against the built script. Check the original and emitted call sites together. Run the existing asset budget after any changes to the build pass.

## Critical Pattern: AbortSignal for Listener Cleanup

Astro's `pageLifecycle.onPageLoad(signal)` provides an `AbortSignal` that aborts on page navigation. **Every `addEventListener` call must pass `{ signal }` to prevent listener accumulation.**

```ts
import { pageLifecycle } from "@lib/page-lifecycle"
pageLifecycle.onPageLoad((signal) => {
  const el = document.getElementById("my-element")
  // ✅ CORRECT: passes signal for auto-cleanup
  el?.addEventListener("click", handler, { signal })

  // ❌ WRONG: leaks across navigations
  el?.addEventListener("click", handler)
})
```

## Critical Pattern: HMR Listener Accumulation

Vite HMR re-evaluates `<script>` blocks without aborting the previous Astro lifecycle signal. This means `pageLifecycle.onPageLoad` fires again with a **new** signal, registering a **second** handler on the same DOM element.

### Solutions (pick one per case)

| Approach | When to use |
|----------|-------------|
| DOM `dataset` idempotency guard | Long-lived overlays/forms with child lifecycle controllers — e.g. `dataset.newTaskController = "ready"`, cleared on `signal` abort |
| `cloneNode(true)` + `replaceWith()` | Simple forms without child lifecycle controllers — strips ALL listeners from the element |
| Window-scoped guard flag | Cross-scope state — `(window as any).__flagName` |
| Module-scoped guard | **Does NOT work** — each HMR eval creates a new scope |

### Example: Preserved Form Lifecycle Pattern (NewTaskModal.astro)

Preserve long-lived overlays and form controls that hold child lifecycle listeners (`NewTaskModal.astro`), guarding re-entry with a DOM `dataset` attribute cleared on `pageLifecycle` signal abort before binding `{ signal }`:

```ts
pageLifecycle.onPageLoad((signal) => {
  const overlay = document.getElementById("new-task-overlay")
  if (!overlay || overlay.dataset.newTaskController === "ready") return
  overlay.dataset.newTaskController = "ready"
  signal.addEventListener("abort", () => {
    delete overlay.dataset.newTaskController
  }, { once: true })

  // Preserve the form so its child controls keep their lifecycle-bound handlers.
  const form = document.getElementById("new-task-form")
  form?.addEventListener("submit", async (e) => {
    e.preventDefault()
    // ...handler
  }, { signal })
})
```

Eisenhower keeps one window-scoped controller owner for the current page and lifecycle signal. Repeated `astro:page-load` events reuse that owner. Replacing the owner aborts its listeners, including the delegated triage and weekly review listeners. The page signal also retires that owner on navigation. Keep drag, capture, focus, tabs and action handlers on the same owned signal.

Weekly review uses the current `eisenhower-shell` task list and its button in the separate `eisenhower-bar`. Both action surfaces share the same listener lifetime. Triage filters non-deferred task responses through the canonical open-status definitions before selecting unclassified tasks.

If one Q4 or weekly review action sends multiple task updates, run `e2e/eisenhower-lifecycle.spec.ts` against a disposable Astro instance. It repeats page-load setup and checks one canonical completion request per click; weekly review still records its separate review metadata update.

## Shared navigation and theme checks

Page-shell section labels use `--accent-text` on populated and empty pages. Run `e2e/theme-accent-focus.spec.ts` to check those labels with a surface-matching custom accent in Light and Dark, and to verify keyboard focus after navigation.

The sidebar area button controls the project list named by its `aria-controls` attribute. Keep the action buttons alongside the disclosure. Update `aria-expanded` and the list's `inert` state together so collapsed project links stay out of keyboard navigation. Sidebar area actions are delegated to the persisted navigation. Dispose that listener on hot reload so Astro page swaps can keep using the existing navigation element.

Read each navigation group's gap once per overflow reflow. While **More** is closed, set its links to `tabindex="-1"` without measuring their visibility. When it opens, give one eligible link a Tab stop and preserve the original Tab stops in the primary navigation. Check resize, focus recovery, and nested disclosures with `e2e/navigation-overflow-recovery.spec.ts` and `e2e/nav-overflow-hidden-links.spec.ts`.

Use `--accent-text` for accent-colored labels on surfaces and keep the accent fill token for backgrounds. Keep the CSS and Tailwind text color channels aligned across themes. Use `--floating-action-bottom` for the Dashboard, Settings, and Habits scroll-to-top buttons. The mobile offset includes the tab bar and device safe area. Keyboard shortcut help is available with `?` and through **Settings → Navigation & Shortcuts → Keyboard shortcuts**. Both render from `apps/web/src/lib/keyboard-shortcuts.ts`. Turn off **Enable letter, number and symbol shortcuts on this device** to disable shortcuts such as `/`, `?`, and the numbered Tasks views. The choice is stored in this browser. Tab, arrow keys, Enter, Space, and shortcuts such as Ctrl or Cmd + K still work.

Tailwind scans `apps/web/src` for complete utility class names. Keep new utility names in application templates or client code. Headings and body text use self-hosted `Geist Variable` (`Outfit` stays self-hosted for optional appearance customization). The font stack can use an installed Inter font or the system fallback. The app bundles only its primary and selectable fonts. Keep the `Layout.astro` font preload and `@font-face` pointed at the same `geist-latin-wght-normal.woff2` asset, and check both standalone and Home Assistant ingress when changing font assets.

Run `pnpm --filter @meitheal/tests test e2e/shared-shell-ux.spec.ts` against a disposable Meitheal instance. The check samples desktop and mobile in light and dark themes. It exercises Dashboard, Tasks, and the Settings navigation, rule labels, integration badges, and protocol links. The keyboard check creates and removes a synthetic sidebar area and project.

## Toast System

Mounted once in [`ToastRegion.astro`](../../apps/web/src/components/ui/ToastRegion.astro) (`#toast-container`) and managed by [`toast.ts`](../../apps/web/src/lib/toast.ts). See the [Toast Notifications Reference](toast-notifications.md) for Top-Layer popover stacking, mobile safe areas, and swipe gestures.

| Function | Purpose | Auto-dismiss |
|----------|---------|-------------|
| `pushToast(options)` | Full-featured notification & persistent update prompt | Configurable (`persistent: true` pins) |
| `showToast(msg, type, options)` | Standard notification (`success`, `info`, `warning`, `error`) | 3.5s `success`/`info`, 4.5s `warning`, 5.5s `error` |
| `showUndoToast(msg, onUndo, onCommit, timeout)` | Action with Undo button (`pagehide` / `astro:before-swap` commit) | `5s` (`5000` ms default) |
| `showRetryToast(msg, onRetry)` | Error notification with Retry button | `8s` |
| `showTaskCreatedToast(ticketKey, id, title)` | Task created with clickable ticket key (nullable; localized `"Open"` fallback) | `5s` |
| `dismissToast(id?)` | Dismiss one toast by id or all active toasts | — |

### Toast Conventions

- Max 5 live toasts (`MAX_ACTIVE_TOASTS = 5`): Pass 1 evicts oldest non-persistent/non-commit toast; Pass 2 evicts uncommitted `onForceCommit` items; Pass 3 enforces the cap across persistent items
- `"error"` & `"warning"` use `role="alert"` (`aria-live="assertive"`); `"success"` & `"info"` use `role="status"` (`aria-live="polite"`); dismiss button rendered unless `dismissible: false`
- Single-arg `window.mI18n.get(key)` resolves against the SSR locale catalog set by `Layout.astro`
- `showTaskCreatedToast` renders clickable `MTH-XX` (or localized `toast.open_task` fallback) calling `window.openTaskDetail(id)`

## Task API Response Contract

```
POST /api/tasks → { id, ticket_key, title, status, ... }  // FLAT
GET  /api/tasks → { tasks: [...], total: N }               // WRAPPED
GET  /api/tasks/[id] → { id, ticket_key, ... }             // FLAT
```

> ⚠️ **Never** access `response.task.id` from POST — use `response.id` directly.

## User content in HTML and page data

Use the server sanitizer for rich text accepted by the task API. Use text nodes for plain text and keep render-time protection for data already in SQLite. The sanitizer dependency requires Node.js 22.12 or later.

When Astro embeds JSON in a script element, use `serializeForScript` from `lib/safe-html.ts` and read the element's `textContent` with `JSON.parse`. This preserves values such as labels while preventing them from closing the script element. Apply it even when values already passed write-time validation, since storage and HTML have different boundaries. Escape user-defined labels and identifiers before interpolating them into the Kanban lane markup.

For a regression check, run `pnpm --filter @meitheal/tests test e2e/sanitize.spec.ts e2e/timeline-bootstrap.spec.ts` with `E2E_BASE_URL` pointed at a disposable Meitheal instance and SQLite database. The timeline check creates and deletes a synthetic task.

The Household ticket inspector displays the description as text while it loads Markdown rendering and sanitization. It keeps the text if rich rendering fails. The renderer loads for nonempty descriptions on ticket open or after a successful save. Rich previews still use sanitized DOM nodes and ingress-aware task links. Only the latest description render can update the current drawer.

To troubleshoot an unformatted preview, check the browser console for `Could not render task description Markdown` and check whether the Markdown modules loaded. Use `task-references.spec.ts` to verify rich previews and task links through ingress and `task-detail-layout.spec.ts` to check description editing and saving.

## Custom Fields Rendering

Shopping items store complex data in `custom_fields`:
```json
{ "quantity": 2, "category": "dairy", "items": [{"name": "Milk", "qty": 1}] }
```

When rendering custom fields on kanban cards:
1. Check `task_kind === "shopping_item"` → render compact summary chips
2. For generic custom fields → filter with `typeof v !== "object"` before `String(v)`
3. Never call `String()` on arrays or objects — produces `[object Object]`

## Global Window Properties (Cleanup Required)

These are set during modal lifecycle and must be cleaned up on signal abort:

| Property | Purpose |
|----------|---------|
| `window.__meitheal_users` | User list cache for task assignment |
| `window.openNewTaskModal` | Task creation modal open function |
| `window.openTaskDetail` | Task detail modal open function |
| `window.__pwaBannerTeardown` | Active PWA banner listener & timer teardown |
| `window.startPomodoro` | Floating Pomodoro timer trigger |

## Embedded navigation and generated controls

Inside the same-origin Home Assistant panel, Meitheal keeps its current route in the outer address's `meitheal` query parameter. Opening that bookmark recreates the iframe at the saved route. Native page navigation and ticket history update the value. If Home Assistant reloads the iframe during a shortcut or Search jump, Meitheal keeps the pending destination, including its filters and section. A Settings hash jump stays in the current document and a later section choice immediately updates the saved route. Direct ingress tabs keep their normal page URL.

Controls appended by client code outside an Astro component need global CSS selectors. Check generated menus with real pointer and keyboard input near the viewport edge. Moving focus into a menu should keep its options reachable.
## Confirmation and prompt text

`confirmDialog` and `promptDialog` accept plain text. Titles, messages and button labels render through `textContent`; prompt values and placeholders use input properties. Pass raw strings, including names read from API records, DOM labels or datasets. Do not pre-escape these options: a name such as `Home & garden` or literal `&amp;` should remain exactly that text. Neither helper supports rich HTML.

The prompt’s animation-frame focus retry runs only while it owns the foreground managed dialog and focus has fallen to the document body. It preserves focus on buttons and controls in newer dialogs.

The shared static templates retain the existing dialog appearance, variant icons and colors, focus traps, Escape/backdrop cancellation and AbortSignal handling. Prompts still select the initial value, trim submitted input, enforce required/custom validation and display validation errors as text. Empty optional messages remain absent. Call the window confirmation alias with an options object, for example `window.confirmDialog?.({ message: "Remove this area?" })`.

For regressions, use a disposable App server and run `pnpm --filter @meitheal/tests test e2e/dialog-text-security.spec.ts`. Check all text options with angle brackets, literal entities, quotes and Unicode; check prompt default values and placeholders containing attribute-shaped text. The dialog must show the exact characters without creating images, SVG, scripts or event-handler attributes. Verify normal confirm/cancel, prompt validation and trimming, keyboard focus, cancellation and abort. The task permalink, saved-filter, Settings, Today and Table browser suites cover the surrounding callers.

This prevents stored task/lane names and DOM-derived labels from being interpreted as markup when a dialog opens. Keep escaping at other HTML template boundaries, such as lane and Pillar list markup; remove it only when a value is passed directly to these text-only dialog options.
