# Changelog

All notable changes to **Meitheal** are documented in this file.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) for both human readability and machine parsing, and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

- **Releases & Upgrade Notes:** [GitHub Releases](https://github.com/ryan-winkler/meitheal/releases)
- **Security Advisories:** [GitHub Security Advisories](https://github.com/ryan-winkler/meitheal/security/advisories)
- **User Documentation:** [README.md](README.md)

## [0.0.6] - 2026-12-14 (Stable release)

Plan a week by person, reserve time for a task and review calendar changes before sharing them. If you already use CalDAV, choose collections for each Board in Settings → Connected Services → Calendar Sync. Pick an import frequency and select Import selected calendars to resume imports. Home Assistant users can sign in as usual.

### Added

- Open `Tasks → Calendar → Household` to see who is busy. Switch between People and Agenda, move through three days, a week or a month, and print the schedule. Turn on Countdown to see how long you have before the next timed event.
- Choose `Also for` to include another person without duplicating a ticket. Match keywords to badges or banners, highlight birthdays and school breaks, hide selected entries and optionally show daily Home Assistant forecasts.
- Check `Right now` on Today for current and upcoming plans. Home Assistant presence is optional. Open the separate discreet display on a shared screen to omit names, event titles, places and presence.
- Use `Plan time` to reserve a work block, check for overlaps and move or clear it without changing the deadline. The check includes approved Home Assistant and CalDAV calendars and warns when results are incomplete.
- Open `Scheduling → Calendar links and changes` on a saved task. Administrators can create a linked appointment on a writable Home Assistant or CalDAV calendar. Compare the last shared values with both copies, combine independent edits or choose which change to keep. Disconnect to keep both copies or remove the linked event while keeping the task.
- Review imported dates on a Board. Skip a single appointment, retire that date and later dates or retire the whole import. Restore excluded dates or split lookalike events that Home Assistant sent without reliable IDs.
- Preview a fixed local repeat, skip a future date and undo the skip. Choose whether a new repeat follows the scheduled day or the completion day. Preview a Routine without creating a ticket or checking it off.
- In Quick Add, select part of a draft and choose `Find existing` to search open tasks on this Board. Open a match or return to the draft. Review parsed dates, labels, shopping quantities and checklists in the full form.
- Convert a saved checklist step to a child task in one operation. If another person changes the list first, reload and choose the step again.
- Standalone households can set up an administrator, invite and disable people, recover an account and choose Board access separately. Use local accounts or a compatible OpenID Connect provider such as Pocket ID for password or passkey sign-in.
- Link a verified Home Assistant login to an existing standalone profile with the optional Meitheal Sign-in integration. Confirm both identities. Each installation keeps its own data and Board permissions.
- In `Settings → People & Notifications → Sign-in & security`, choose a browser session, a fixed duration up to 365 days or Unlimited. Sign out other browsers or all devices. In Home Assistant and local mode without sign-in, a separate pause timer keeps drafts in place and leaves authentication to the host.

### Changed

- Share a short Board address such as `/boards/HOME`. When you change a Board key after upgrading, existing Board and ticket bookmarks keep working. Copied Home Assistant links leave out the temporary ingress path and private calendar filters.
- Quick Add, the shorter phone form and task shortcuts keep the selected Board, Area and Project. A confirmed save links to the new ticket and refreshes the Dashboard without replacing a newer draft.
- Use the keyboard to open promoted tasks and the Focus Queue, expand Timeline groups and reach unscheduled tasks. Tap a Timeline bar or milestone to see its actions. Return to the same task after closing a panel.
- Direct CalDAV imports run without Home Assistant. Choose collections and frequency per approved Board destination. A zero interval waits for `Sync now`. Changed accounts and retired destinations require another review.
- Review the destination and saved fields before sending an appointment. Ordinary exports remain one-way. Supported CalDAV repeats can be linked as a series. Manage invitations, complex rules and provider exceptions in the original calendar.
- Search Settings for `report a problem` to find public support and a separate private security contact. Help and setup guides include recovery steps and updated English and Irish labels.
- Task updates reuse smaller database statements. Search skips empty fields. Browser assets stay within the existing size limits. Builds use pnpm 12.26.0, refreshed web dependencies and updated Home Assistant Core test profiles.

### Fixed

- When Home Assistant reconnects, an unfinished editor stays on its original page and waits for verification. A lost save response can be checked without submitting a duplicate. Today can retry a failed load while keeping the Board, filters and section.
- The Framework Wizard keeps unsaved values, including zero, when you change rows.
- The comment smile button inserts an emoji at the cursor or selection. Reactions stay separate. The task title and close action stay in view on phones, and event-only fields appear when relevant.
- Board and Area choices survive navigation between Tasks, Deferred and Inactivity. Dashboard bookmarks restore keyboard focus. A second finger cancels a Board or Timeline drag, and held keys no longer trigger repeated group actions.
- Calendar sync keeps tasks and their last confirmed dates when an event falls outside the window or a response is incomplete. Moved dates, exclusions, daylight changes and series limits keep their meaning. Imports preserve local notes and edited locations.
- Local repeat counts include the current occurrence. An existing saved count survives the upgrade. Reminders and calendar sends retain their delivery history across restarts. An uncertain result requires review before another send.
- The optional Home Assistant task integration accepts the Supervisor root used for To-do actions. Update that component separately if you use it.
- Packaged installations show the release history under `Settings → App & Companion → Changelog`. Local MCP and A2A discovery use the web package version when the host supplies no version.

### Security

- Home Assistant integration tests now use the patched meteorjson library and reject environments with the vulnerable orjson package installed. Local App builds pin the default Home Assistant base image by digest. Update Home Assistant Core separately to receive its security fixes.
- Search, calendar access and Board management respect the current person’s permissions. Sign-in changes invalidate stale sessions and setup codes. Standalone recovery snapshots lock account credentials. Verified Home Assistant App access remains automatic.
- Offline changes stay with the original account, Board and task. Unrecognized commands and unexpected destinations stay in the outbox for review. The Home Assistant launcher stays locked when it cannot verify its installation.

## [0.0.5] - 2026-12-11 (Stable release)

### Security

- Update the HTML sanitizer and CSS selector dependencies.
- Keep plugin messages within the active sandboxed panel and check package paths before adding files to a plugin archive.

## [0.0.4] - 2026-11-27 (Stable release)

- Move grouped Kanban cards and update Type in the open task details. Choose a Board on Planning or Progress & Growth and keep the active section.
- Open a new routine's task immediately. Attach images while keeping the Discussion draft in place. Find GitHub Issues and Discussions in **Settings → App & Companion → Help & Support**.
- Capture tasks offline and send pending tasks when the original account and Board reconnect. Open Home Assistant links directly to the selected view.
- Take a Home Assistant App backup before updating. See the [backup and restore guide](docs/kcs/home-assistant-backup-and-restore.md).

## [0.0.4-canary] - 2026-11-25 (Canary channel)

Continuous validation release built from `dev`. Entries below use plain, scannable descriptions grouped by change type.

### Added

- **Unified Kanban Card Across Dashboard & Boards**: Share one canonical Tabler `KanbanTaskCard` layout with the yellow corner promoted ribbon, reaction counter, more-actions menu, and 6-icon quick-action bar across both Kanban lanes and Dashboard Recent Tasks.
- **PWA Offline Outbox & Installable Quick-Capture Shortcuts**: Queue offline task creations in IndexedDB with Background Sync replay, add W3C manifest `shortcuts`, Web Share Target, `180×180` Apple touch icon, post-install notification permission prompt, and installable `/new?kind=...` task-type shortcuts with full Shopping and Checklist editors.
- **Gantt Date Navigation & Field Update Feedback**: Add Previous, Today, and Next date steppers, a live visible date-range pill, automatic edge expansion, canvas drag panning, `Shift+Wheel` horizontal scrolling, and immediate inline save status pills when ticket fields update.
- **Tabler Icon & Color Picker**: Replace raw icon and color inputs in New Area and Board Pillars with a reusable Tabler Icon & Color Picker.
- **Curated Light Themes & Per-User Notifications**: Add `Zen Paper`, `Catppuccin Latte`, `Nordic Frost`, and `Solarized Dawn` light themes with WCAG AA tokens and `96×64` Tabler preview tiles, plus browser-local notification preferences and optional alert chime in Settings.
- **Routines Time-of-Day & Curated Kind Layouts**: Add optional `BYHOUR` and `BYMINUTE` recurrence times, curated default layouts for `Quick Capture`, `Shopping`, `Checklist`, `Event`, and `Routine Task`, and a per-user `After creating a task` setting.

### Changed

- **Mobile-First Workspace & Settings**: Default mobile phone task routes to Table view, replace the stacked mobile Settings drawer with a sticky horizontal Tabler pill bar, and default mobile Calendar to an edge-to-edge Google Calendar-style Day timeline with swipe navigation.
- **Area Terminology Unification**: Remove fabricated `Default` Area badges on unassigned Dashboard cards and unify Board Groups and Settings labels from `Default Project` to `Default Area`.
- **Keyboard Shortcuts Modal, Search Keycap & Navigation Polish**: Restyle the `/` search keycap across mobile, tablet, and desktop, align `/meh·hal/` directly beneath the `meitheal.` wordmark in the sidebar header, give the Keyboard Shortcuts modal structured headers and non-wrapping footer actions, and standardize Boards `+ New Task`, Today `Archive completed`, and Settings header buttons to compact themed Tabler controls.
- **Kanban & Table SortableJS Reordering**: Upgrade Kanban and Table views to SortableJS with exact intra-lane and cross-group drop positioning, restored filled task colors at rest, and GPU-composited settle animations.
- **Editable Date/Time Picker & RICE Sliders**: Upgrade the shared Tabler Date Picker with direct keyboard typing and optional time chips, replace RICE spinners with synced range sliders, and place `Defer` directly left of `Mark as Done` in Task Detail.
- **Shopping Lists, Checklists & New Task Footer**: Place Shopping and Checklist items directly below Title with Tabler quantity steppers, Grocy-compatible units, SortableJS touch drag fallback, and a single-row Tabler split-button footer.
- **Sponsor & Support Links**: Update Become a Sponsor links to `mailto:Sponsor@meitheal.io` and security contacts to `hi@meitheal.io`.

### Fixed

- **Mobile Task Detail Modal Scroll Trap & Comment Input Clipping**: Convert mobile `#task-detail-panel` to a full-height `100dvh` flex sheet with a single `.td-scroller` container so scrolling never gets stuck or loses half the page, hide desktop-only Focus Mode on mobile, and prevent vertical text clipping in `"Add a comment"`.
- **Dashboard Recent Tasks Promote Star Overlap**: Eliminate overlap between the Promoted star/ribbon and Ask AI action button by adopting the canonical Kanban card layout with top-right ribbon and bottom quick-action bar.
- **Gantt Drag Bounce-Back**: Persist moved and resized Gantt bars optimistically across canonical and hierarchy state with clean rollback on failure so bars stay in place without refreshing.
- **Home Assistant Ingress Keepalive & Board Verification Banner**: Add a same-origin 15-minute ingress keepalive, display names from verified Home Assistant ingress or the current roster, stop detaching verified Boards on window focus/online events, and auto-recover `409` work-access conflicts.
- **Pre-0016 Database Upgrades & Calendar Sync Loops**: Accept legacy `tasks_stall_transition` triggers and `vikunja_labels_title_idx` during schema upgrades, and prevent bidirectional Home Assistant calendar sync from duplicating tickets.

### Security

- **Service Worker Cache & Token Renewal Hardening**: Prevent `401`, `403`, `5xx`, opaque, and redirected responses from entering Cache Storage, enforce explicit expiration checks during agent token renewal, require admin access on `GET /api/integrations/status`, and render Changelog inline code with escaped tokens instead of raw HTML.

## [0.0.3] - 2026-11-24 (Stable release)

### Added

- **Unified Modals & Rich Text**: Unify task creation and detail modals with the self-hosted Tabler HugeRTE editor, inline title editing, and configurable board properties, routines, events, and shopping lists.
- **Multi-Board Sharing & Access Control**: Add multi-board sharing, scoped role-based access control, and Home Assistant time-zone support for the Due Today sensor.

### Changed

- **Performance & Green Hardware Tuning**: Add SQLite connection pooling, WAL checkpoint tuning, precompiled Tabler SVG sprites, task-oriented Settings groups, and Today scroll tracking.

### Fixed

- **Calendar Sync Conflicts**: Improve bidirectional calendar sync conflict handling and error diagnostics.

### Security

- **Agent & SSRF Hardening**: Harden scoped MCP, WebMCP, and A2A agent endpoints and URL/DOM validation. No prior publicly disclosed runtime CVEs apply to this release.

## [0.0.2] - 2026-11-16 (Stable release)

### Changed

- Group Settings by task, keep the selected Today section in view and use the same Tabler icons across navigation, tables and dashboards.
- Show agent and automation updates in the activity history. Use the Home Assistant time zone for the Due today sensor.

### Fixed

- Keep shared invitations on different CalDAV calendars separate and improve recurring imports.

### Security

- Limit agent and outbound integration access and verify App upgrades.

## [0.0.1] - 2026-06-01 (Stable baseline)

### Added

- **Initial Home Assistant Add-on Release**: Launch `meitheal-hub` with Astro SSR runtime, Node.js built-in SQLite (`node:sqlite` `DatabaseSync`) storage, Home Assistant Ingress integration, calendar and to-do synchronization, and custom integration support.

### Security

- **Baseline Security Posture**: Local-first storage with no external telemetry or phone-home license checks. No prior publicly disclosed runtime CVEs apply to this baseline.

[0.0.6]: https://github.com/ryan-winkler/meitheal/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/ryan-winkler/meitheal/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/ryan-winkler/meitheal/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/ryan-winkler/meitheal/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/ryan-winkler/meitheal/compare/v0.0.1...v0.0.2
[0.0.4-canary]: https://github.com/ryan-winkler/meitheal/compare/v0.0.3...716540e36
[0.0.1]: https://github.com/ryan-winkler/meitheal/releases/tag/v0.0.1
