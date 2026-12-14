---
type: "Runbook"
title: "Operations Runbook"
description: "Diagnose and recover from operating problems."
---

# Operations Runbook

## Check repeated task updates and search

On a disposable Board, give two tasks the same title and add the title as a label on one of them. Search for the title with Labels selected. Check that the labelled task ranks first and that the other result shows only a title match. Complete each task separately and verify both records. A second update with a stale task version must return a conflict. Read the current task before retrying.

## Check a Routine preview

Use a disposable Board with daily, weekly, selected-day and monthly Routines. In standalone and Home Assistant ingress, open **Calendar → Routine preview** before visiting Today. Refresh and restart the app. Check that the task count, ticket numbers, check-ins, reminders and connected calendars stay unchanged. Compare the dates with the household timezone, including a clock change and a short month.

Open Today to generate a due task. Return to Calendar and open its ticket. Close the inspector and check keyboard focus. Complete the Routine twice. Only one task should show the completed check-in. Edit the cadence, check the last allowed occurrence and close the Project. Check that an account outside the Routine audience sees no preview. Run `tests/e2e/calendar-routine-preview.spec.ts` with the built app and `MEITHEAL_TEST_BROWSER=1` for the local fixture checks.

## Check Event dates between calendars

On a test Board, import a three-day all-day event from CalDAV or Home Assistant. For 28 through 30 March the provider end is 31 March. Check that the ticket and Plan time show 30 March and that Today includes the final day. Create a separate local Event for those same dates. Check that manual and automatic exports each send 31 March as the end on separate test calendars. See the [Home Assistant event contract](https://contributors.home-assistant.io/core/entities/calendar/) and [iCalendar event definition](https://www.rfc-editor.org/rfc/rfc5545#section-3.6.1).

Set the household to Europe/Dublin and use a browser in another time zone. Edit only the end of a timed Event with an explicit offset. Confirm the saved start still has that offset and its seconds. Check a floating time during each clock change. A missing or ambiguous time should block export before delivery. Check the provider payload for an Event location only when task details are explicitly enabled.

On a task with a timed deadline, delay the date update and select **Create event**. The calendar request must wait for the save and use the returned task version. A failed save or invalid date must stop the request. A manual export with a stale `task_version` must return HTTP 409 without a calendar write.

Run the calendar event dates, bridge delivery, calendar bridge, calendar export guard and `tests/e2e/calendar-save-before-export.spec.ts` checks. Set `MEITHEAL_TEST_BROWSER=1` for the browser checks. Run the event dates spec again with `TZ=Asia/Kolkata` to check a different server offset.

## Check a planned task

Use an editable test task with a deadline. Set a block for the preceding day. Verify the planned hours in Calendar, move the block onto the deadline day, then clear the block. The task should appear once on the deadline day and keep its due date. A planning-only edit does not write to a connected calendar or to-do list.

If availability is incomplete, check the selected Board, administrator status, Calendar binding and Core connection. Retry after an access or timezone change. A changed task requires a fresh read before another save. Check the original task after a lost response.

Check the same free slot for two different tasks. Save both. The second save should return 409 and require a new check. Repeat with a new event on an approved calendar between check and save. Verify that the event stays unchanged and the user can review the overlap.

For API updates, send `time_block_start` and `time_block_end` together as UTC timestamps with milliseconds. Set `updated_at` to the current `task_version`. Send two nulls to clear the block. A partial interval or missing version returns 400. A stale version returns 409. The browser uses `POST /api/tasks/{id}/work-block-conflicts` to check a proposal before saving.

## Check an overdue notification

Compare the test task deadline with `due_date` in the delivered event. The overdue record and the webhook omit planned work hours. If a new delivery includes either time block field, check the installed build and stop forwarding that payload until the sender is updated.

## Local build inputs and sign-in support

Working-tree image builds exclude local `.keys` signing material, `.data` directories, `.db` databases and sidecars, and Python caches through `.dockerignore`. Keep these files outside the build inputs even when preparing a build from a working checkout. These exclusions do not replace backups or remove files from the checkout.

For passkeys, use a qualified [OpenID Connect provider](browser-sessions.md) on the standalone HTTPS service. The provider handles registration and authentication. The App uses Home Assistant ingress. Scoped API credentials cannot sign a person in. The offline license signature verifier remains separate from sign-in.

### Check recovery during Home Assistant sign-in

Start a network trace before opening the App. Use disposable data in the Home Assistant devcontainer. Repeat in a panel and an installed shortcut on approved hardware. Keep credentials, session paths, proofs and task text out of diagnostic reports.

1. Open a Board task form, then repeat with Quick add and a Project checklist shortcut. Change focus, hide and show the page, reconnect and leave it visible for 15 minutes. Check that Meitheal sends no Supervisor `validate_session` requests. A health response does not establish access.
2. Compare an App permission denial with an unmarked ingress 401 or 403. The action should report its own permission error. An unmarked denial should hide the editor and show one recovery prompt. Check the response markers on real ingress HEAD requests.
3. Open Home Assistant separately and return to the original page. Repeat **Retry verification** while the first check is pending. Expect one uncached Board HEAD and matching authority for the original account and Board. Where personal labels were rendered with a proof, also require a matching `/api/organization-labels` HEAD. Withhold either proof, time out or return HTTP 429 and verify that the input stays hidden. Restore access and check text, checklist steps, placement and the last save result.
4. Confirm there is no automatic page replacement or task submission. Drop a save reply and check its receipt where available. Repeat with a stale access reply after a successful write. Verify that **Check save** still reads the original receipt. Run `offline-resume.spec.ts` with one saved offline task and a second unfinished title. Only the saved entry should sync after verification. Retry an unchanged shortcut entry deliberately. Confirm a single task. Trigger worker sync while access is uncertain and verify the outbox stays pending. Change accounts or remove Board access during verification and confirm the old fields never return.

Run the built App browser cases in `planning-ingress.spec.ts`, `named-board-verification.spec.ts`, `pwa-board-capture.spec.ts`, `organization-labels.spec.ts` and `task-draft-browser.spec.ts`. After an update, save work before reopening old tabs to load the new behavior. Rolling back to a build with session probes restores those requests.

Check `board-workspace-navigation.spec.ts` and `ordinary-sidebar-hierarchy-actions.spec.ts` for interrupted task entry. Save a second task while the first form is open. The first title and Project should return before a page refresh. A shared link with an unavailable parent must request a decision. A sidebar title on the current Board should return only to the same account, Board, Area and Project after verification. Check that the retry uses the original key and that revocation removes the form.

### Launch the correct installation

| Deployment | Entry point | Who may connect |
| --- | --- | --- |
| Home Assistant App | Default Supervisor service | Verified ingress users and authorized integrations |
| Isolated operator | `/run-local.sh` with `MEITHEAL_MODE=local` | One trusted operator on loopback. Keep this port off shared hosts, tunnels and reverse proxies. |
| Independent sign-in | `/run-local.sh` with `MEITHEAL_MODE=standalone` and `MEITHEAL_ORIGIN=https://tasks.example` | Local accounts on the exact configured origin. Use HTTPS at a dedicated reverse proxy and preserve the original Host. Only a loopback origin can use HTTP for testing. |

Use a separate data volume per installation. On Linux, run an isolated local container with host networking, `MEITHEAL_HOST=127.0.0.1` and a free `PORT`. The packaged local launcher runs as user 10001. A new empty volume is prepared automatically. Existing data must already be writable by this account. Source development also defaults to loopback.

If an older installation needs the stopped Board recovery procedure for migration 0016, expect it to finish at schema 29. Restart with the original installation settings. The verified writer applies migration 0020 and binds the installation in one transaction. If ownership is still unresolved, use the recovery diagnostics before retrying.

For a local database from before schema 30, stop its previous writer and verify the volume, original operator and Board grants. Set `MEITHEAL_CONFIRM_LOCAL_OWNER=true` on the first local upgrade only. A change from local operator to independent sign-in requires the same confirmation. Remove this variable on the next launch. Run the host account setup before sharing the address. The App checks its installation identity on restart. A changed sign-in address, App slug, or attempt to reopen a standalone database as the local operator fails. Restore the original deployment settings. Never clear the identity row to force a migration.

Check that `/api/health` reports both `status=ok` and `db_integrity=ok`. If the default service starts without verified Supervisor access it returns degraded liveness, denies private routes and skips migration and discovery. After a successful image check the locked service retries Supervisor access at increasing intervals up to one minute. When access returns, the service restarts and checks the installation again. If it stays locked, check the installed App version and Supervisor access, then restart through Home Assistant. Losing Supervisor authority during service stops the web process. A change to a standalone HA integration does not grant browser access. Run `tests/e2e/installation.spec.ts` against disposable data before a rollout.

### Verify browser sign-in

Before reopening a standalone restore, compare the [retired login checksum](local-accounts.md) with the latest owner-approved value. On a disposable installation, take a snapshot, retire a lost sign-in and check that the earlier snapshot fails the new checksum. Keep that copy offline.

Check [local setup and recovery](local-accounts.md) and [browser sessions](browser-sessions.md) on a disposable volume. Use an owner and an invited person in separate browsers. Verify that only an explicit grant reveals a private Board. Select 365 days, then change to unlimited and sign out everywhere. Verify stale writes fail, including in another tab. Restart with the same volume and origin. Renew a revoked session only through a new sign-in. If the origin or installation does not match, correct the service configuration before retrying.

On an HTTPS test installation, configure the issuer before setup. Verify that enrolment, invitation and session changes use the provider and show no local password fields. Check the same issuer and subject after callback. Test a different account and a cancelled attempt. Confirm neither can change duration. Remove the provider configuration and check that access stays closed. Restore it. Use explicit mixed mode to stage an upgrade from passwords. Switch back and verify the previous cookies and invitation codes stay invalid.

For [paired Home Assistant sign-in](browser-sessions.md#link-home-assistant-to-a-standalone-profile), test two different people on a disposable household. Link one. Confirm the second cannot use the link. Verify the first sees the same Boards as with independent sign-in. Check the HA security page for leftover client sessions. Cancel a link, unlink, restart and verify the link stays unavailable. Repeat after rotating the pairing key. During a failure, keep independent access available. Check both HTTPS hostnames, clocks, Core support, file permissions and proxy WebSocket upgrades before retrying. Remove outstanding temporary sessions in Home Assistant if cleanup failed. Never log codes, query strings, cookies, keys or tokens.

In local operator mode and HA ingress, change **Pause Meitheal after**. Check Cancel, confirmation, reload and Continue with an unsaved draft. Verify that the warning explains who controls access.

In the HA App, verify the existing ingress URL, Board membership and Companion entry. Share a calendar date from a day view opened with `calView=DAY`. Confirm that the panel link preserves the day view and excludes the ingress path, credentials and private filters. Direct sign-in routes must stay unavailable there. Check the no-credential startup separately from the isolated operator smoke test.

Use the direct scoped agent connection for MCP tool calls. The HA ingress session includes a human principal that the internal tool transport cannot carry. Meitheal refuses execution there. Keep browser cookies off direct agent requests.

### Standalone Home Assistant startup

When Home Assistant is unconfigured, startup checks retry at most once every five seconds for the same database, settings revision and environment. Normal settings saves, an environment change or a different database admit a new check immediately. An external database edit is discovered on the next request after that pause. Local due-date reminders start independently; configured connection failures retain the existing next-request retry.

For repeated startup logging or delayed activation, check `ha.startup.skipped`, then save complete Home Assistant URL and token settings and confirm connection status. Never copy token values into diagnostics. Run `e2e/ha-standalone-connection.spec.ts` to verify repeated unconfigured requests, configuration changes, database replacement and failed-authentication recovery. Physical Green qualification still uses the unchanged resource and latency limits.

## Scoring Triage saves

Scoring Triage reads the task's existing framework values from the selected Board before saving. A failed or malformed read keeps the dialog and its inputs open so you can retry after the connection recovers. Null and empty objects are valid for an unscored task. Missing fields, arrays, scalar values and responses for another task reject the save. If someone edits the task while triage is open, reopen the dialog to review its latest score. If the save response is interrupted, check the current score before retrying. When Board access is temporarily hidden, the score view updates after that Board is verified again. Weekly Review uses the updated quadrants before showing the next task.

RICE Triage accepts confidence from 0% to 100%. A complete set of estimates with 0% confidence has a score of zero and appears in Kanban's Low group.

A review action saves its primary change first. The optional review timestamp does not block a successful action. If its metadata read fails, no timestamp update is sent. Deleted tasks receive no metadata update. Closing or replacing either wizard retires its pending metadata continuation.

After building the App, run `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/eisenhower-payload.spec.ts` to verify failure, preservation and retry against disposable task data. Client changes also require the local Astro dev check.

For matrix changes, run `e2e/eisenhower-shell.spec.ts` against a disposable Astro instance. Move the last task into an empty quadrant and check that the destination exposes a task list, the source shows its localized empty message, and the moved task link still takes keyboard focus. Check the empty message, Growth Zone label and drag hint in both themes.

Run `e2e/eisenhower-lifecycle.spec.ts` to check mixed batch results. Not Now removes confirmed completions and keeps unconfirmed tasks visible. Moving a task to Backlog updates its status badge and keeps it available for matrix triage. Retrying either action skips the tasks already changed. Check the remaining tasks before retrying. The date and assignment actions report the number of confirmed saves and leave their tasks in their quadrants.

At mobile widths, the quadrant tabs show one panel. Use Left and Right to cycle through tabs, Home and End to reach either end, and Tab to enter the selected panel. At desktop widths the matrix shows all four quadrants until you turn on Focus mode. With JavaScript disabled the matrix keeps all quadrants available.

## Custom icon uploads

The icon picker accepts SVG and PNG files up to 64 KiB. SVG uploads use DOMPurify's SVG profile before application code reads their DOM. Scripts, event handlers, embedded HTML, styles and external links are removed, including attributes on the SVG root. Local fragment references remain supported. Unicode text is encoded as UTF-8 in the saved image. PNG icons must be no larger than 128 × 128 pixels.

If an SVG is rejected, export a single SVG and retry. If its appearance changes, replace embedded images or CSS with paths and presentation attributes. Verify with `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/icon-upload-security.spec.ts` after building the web app, or point `E2E_BASE_URL` at a local Astro dev server.

## Logging Pipeline Health

1. Confirm app emits JSON logs to stdout.
2. Confirm Alloy can read journal stream.
3. Confirm Loki receives labeled streams.
4. Confirm Grafana dashboards resolve data source.

## Live Updates

Open `GET /api/sse` through an authorized Home Assistant ingress session or the standalone app. The response should start with a `connected` event and send a heartbeat comment every 30 seconds. To verify Home Assistant delivery, use two Board members and change a disposable calendar or to-do entity bound to an active Area or Project that only one member can access. The member with placement access should receive one `ha:entity_changed` event. Both members should receive updates from a Board-wide binding they can access. Retiring the first binding's destination should stop its events for both members. Closing the final stream releases the Meitheal event listeners.

Calendar and to-do updates use the Home Assistant entity subscription. Event-bus subscriptions are limited to Companion notification actions and Meitheal-specific events. To check the notification path, complete a disposable task from a configured notification and confirm its status in Meitheal. Use Home Assistant's automation traces for service call diagnostics.

The app retains a scoped entity snapshot limited to enabled `calendar.*`, `todo.*`, and explicit `onEntityChange` listener entity IDs (`< 1.5 MiB`), seeded from the Home Assistant entity registry plus a one-time startup domain scan for YAML entities without `unique_id`. Dynamic entity additions, renames, and reloads update the subscription through `entity_registry_updated`, `component_loaded`, WebSocket reconnects, and listener registration without subscribing to unfiltered `state_changed` events.

Meitheal closes a stream when a frame would put more than 64 KiB in its application queue. The packaged server also counts pending Node HTTP output toward that budget and terminates a backed-up socket. HTTP framing and one frame being written by the adapter can add to the observed buffer size. EventSource can reconnect. If the browser repeatedly reconnects, check the proxy's stream buffering and the size and frequency of the entity updates.

## Home Assistant connection heartbeat

The App checks its Home Assistant WebSocket every 30 seconds and allows 10 seconds for a pong. Credential rotation or removal, manual close and reconnect retire both the old heartbeat interval and any pending deadline. A delayed pong, rejected ping or retired callback cannot close a replacement connection or clear its heartbeat deadline. Independently opened Core connections keep their own lifecycle.

A genuine timeout closes only the connection whose ping expired and reports a heartbeat error. Check Core availability and the configured credentials, then retry the operation; the App opens a fresh connection on demand. Credential and entity-subscription generation guards remain in place.

Run `pnpm --filter @meitheal/tests test e2e/ha-connection-generation.spec.ts` for the deterministic loopback regression, including a real stalled close handshake and late ping settlement. This source fixture does not replace Supervisor verification in the [Home Assistant devcontainer](home-assistant-devcontainer.md).

## Dashboard Shell Verification

Use this after changing dashboard shell, search-launcher, or top-level navigation behavior.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/dashboard-shell.spec.ts`.
2. Query `GET /api/search?scope=all` and confirm it returns `200` because the dashboard shell now depends on SearchHub.
3. Confirm the dashboard URL can move between:

- `#dashboard-overview`
- `#dashboard-momentum`
- `#dashboard-capture`
- `#dashboard-open`
- `#dashboard-recent`

4. Confirm the shell `New Task` button still opens the shared task modal and not a page-local implementation.
5. Check the Dashboard heading and workload tiles at 320 px and on desktop. Active and Overdue show keyboard focus and open their corresponding task filters inside ingress.
6. Follow a Dashboard achievement badge and the Best streak link. Confirm each retains its Board query and achievement fragment, opens the Achievements section, and moves focus to the gallery or streaks. Reload the destination and check that the bookmark still restores the target.
7. In a disposable Board, submit a Project task from Capture. Start a new draft while it saves. Check that the draft stays in the field and the link opens the saved task on that Board through ingress. Check Recent tasks for one copy. Repeat with Recent tasks hidden. A failed save must leave the draft and counts unchanged.

### Check Dashboard task links

On a named Board, promote an open task. Tab to it in Promoted and in Focus Queue. Check the focus outline on desktop and at 375 px. Press Enter, change the title, then close Details. Confirm focus stays in the list you used. In a fresh tab, open the Dashboard with `#dashboard-open`. Open a queue task, press Escape, then check focus after the browser returns to the bookmarked section. Open the link in a new tab through Home Assistant ingress and check the Board and title. Complete the task from Focus Queue. Close Details and confirm the person filter has focus.

## Habits Shell Verification

Use this after changing habits shell, shell navigation, or the habits controller path.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/habits-shell.spec.ts`.
2. Query `GET /habits` and confirm it returns `200`.
3. Confirm the habits URL can move between:

- `#habits-overview`
- `#habits-rhythm`
- `#habits-library`
- `#habits-flow`

4. Confirm the shell **New Routine** button opens the Household Routine modal. The Household library retains its **New Habit** action.
5. Confirm the shell search launcher still opens SearchHub instead of a page-local search surface.

Through Home Assistant, also verify **Routines on your Boards** in the library and Today. Use the named Board verification below to check permissions, Project placement and repeat completion.

## Today Shell Verification

Use this after changing the Today shell, Today controller, or task-detail handoff logic.

Run `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/today-read-recovery.spec.ts` after the web build. The test interrupts a read in its own temporary database. Keep household storage intact. A failed initial task read returns private, uncached HTML with status 503. Check the App log for `api.today.error`. Verify that **Retry** keeps the Board, Area, filters and Work bookmark. Confirm a denied account cannot recover another account’s tasks.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/today-shell.spec.ts`.
2. Confirm the Today URL can move between:

- `#today-overview`
- `#today-focus`
- `#today-triage`
- `#today-work`
- `#today-habits`

3. Confirm the shell search launcher opens SearchHub and `#ask-ha-btn` is still present.
4. Confirm the shell `New Task` button opens the shared task modal.
5. Confirm clicking a Today task still opens the shared task detail surface.
6. Confirm section buttons announce the visible section title, the item count and their expanded or collapsed state.

### Check page entry contrast

Today and Settings keep text and controls at full opacity during their entry motion. When changing shared page or card styles, run `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/shared-shell-ux.spec.ts` after building the web app. Check both routes with default motion and with reduced motion enabled. Verify readable content from the first frame and a visible outline when tabbing to controls.

For shared task rows, check that Today and the Eisenhower matrix show all five priority labels at 4.5:1 contrast or higher in light and dark themes. The task type icon exposes a name in the row, and filter icons leave the adjacent button text as its name.

When changing translucent theme colors, check dropdown selection, task focus and filters in both light and dark themes. RGB token fallbacks should also render when the token is absent.

Check the plain links back from Deferred, Inactivity and Triage in both themes, including pointer hover. In Planning, Progress and Habits, each visible section link is reachable with Tab. Enter opens the destination, and the current link announces its location. Verify arrow navigation and Planning history with `e2e/parent-page-shell.spec.ts` and `e2e/habits-shell.spec.ts`.

In disposable Home Assistant ingress, open **Boards → Household → Areas**, then open an Area and Project. Confirm its task view and settings stay inside ingress. Repeat an older Area and Project bookmark, including a supported settings fragment, and verify the matching Household context. Run `e2e/area-management.spec.ts` against a built App to verify the Area editor, contextual Goal creation and a Household Routine that creates work in the selected Area. Explicit personal naming preferences can change the displayed labels.

For navbar navigation, open the Boards dropdown and check the same branch when it overflows into **More**, including a long saved Areas label at 769 px and an Area with more than twenty Projects. Expand Boards and Areas with the keyboard; their links must remain reachable inside the owning menu and Settings must stay visible. Escape first cancels an inline editor, action popup or deletion confirmation immediately and restores its trigger; a subsequent Escape dismisses the owning navigation. On the phone, use Tab and Shift+Tab within an open Area or Project action menu to move between its edit link and Rename without leaving the menu. If focused Boards moves from More into the primary navbar, More must close without covering the Boards dropdown. Check Area and Project Rename cancellation and Project Delete cancellation in both menus.

Resize to a wide navbar and then a phone drawer, checking that the original links and disclosure state survive and keyboard focus stays visible. Opening the phone drawer normally uses its existing focus handoff. A focused sidebar link or editor keeps its context visible by opening the drawer on resize, without saving the editor. This handoff must survive in-app navigation while the next page is loading when the control remains available in the same sidebar. Closing the drawer returns focus to the menu toggle. If the user chooses another sidebar control while the page loads, preserve that newer choice. If a new-page input or dialog takes focus, preserve that focus and keep the drawer closed; a later unrelated navigation must not reopen it. Resize an open action popup to the navbar; it must dismiss and restore a visible trigger.

Repeat Project editing with a pinned copy present; the editable row and pinned title/icon must stay consistent. Create a Project from its Area, then open Add task without reloading and cancel with Escape. Confirm focus returns to Add task. With Boards collapsed, N opens the shared New Task modal rather than a hidden Project editor. Check popup dismissal in both phone-to-navbar and navbar-to-phone resizing; the closed phone drawer returns focus to its visible menu opener.

For hover navigation, open Area and Project actions with the pointer outside the sidebar, then cancel Rename and task capture with the keyboard. The owning sidebar must stay expanded. At a short phone viewport, every Color & Icon control and Save must remain reachable by keyboard and pointer.

At phone width, select Project options and verify the menu opens without navigating to the Project. With Boards in the primary desktop navbar, the first Escape from a pointer- or keyboard-opened menu returns focus to its trigger. The next Escape closes the Boards disclosure and focuses its button.

While a changed Area draft has focus, change font or navigation style from another tab. The same draft must stay visible and focused without sending a save request. Escape must still cancel it; a deliberate outside-click save keeps its normal behavior.

In the Board sidebar, a screen reader must distinguish an Area link from its **Projects in [Area name]** disclosure, including after an inline rename. If retrying an empty page removes the focused retry button, return focus to the disclosure. Leave focus where the user moved it if they left the list while the retry was loading.

Run `e2e/navigation-overflow-recovery.spec.ts`, `e2e/nav-overflow-hidden-links.spec.ts`, `e2e/navbar-hierarchy-actions.spec.ts`, `e2e/sidebar-popup-layouts.spec.ts`, `e2e/sidebar-appearance-edit.spec.ts` and `e2e/appearance-preferences.spec.ts` for these journeys.

## Verify task creation

Use a disposable Board with an Area and Project. Check both a renamed Household Board and a new Board. Choose a Project manually, create two tasks in sequence, then confirm both appear once in the chosen Project. Include an email address and a weekday in the title. Check that the full form saves both literally. Repeat with a private draft through Home Assistant.

Run the repeat capture cases in `board-workspace-navigation.spec.ts` against the built App. They check interrupted replies, connection recovery, a nested editor, and a copied template in an App frame. For an unknown result, use **Check save** before any retry. Verify the original receipt on the same Board as the same user. Do not copy session paths or template contents into support tickets.

To check **Find existing** in [Quick Add](quick-add.md), open a named Board with two open tasks of the same name. Search for the title. Confirm distinct ticket numbers. Search for a ticket on another Board and confirm it stays out of the results. Close a matching task and check the draft selection and placement. If search is unavailable, verify that `GET /api/search?scope=board_tasks` returns the current Board in `meta.board_id` and uses `private, no-store`. Use the same build for the page and server. Check the service worker update if search remains unavailable. Do not copy private queries into logs.

For [Quick Add](quick-add.md), Today and Dashboard, drop the first reply in a disposable signed-in session. Confirm one creation request and an automatic receipt check. Change the Board or account before the check returns. Verify that no link appears for the original task. See `tests/e2e/today-capture.spec.ts`.

## Task Link Verification

Open a task and select **Copy task link**. If the browser cannot access the clipboard, copy the selected link from the text field. Links use the ticket key, such as `/tickets/MTH-4`. Card, list, Today, Upcoming, Activity, Review, pin and comment links use the same path, and opening the ordinary task drawer shows it in the address bar and in the Home Assistant panel route. Comment links append `?comment={id}`. Recipients use their existing installation access.

Schema 29 records previous keys when the owner changes a Board key. The update reserves the prior key and records each existing ticket with its Board and task ID in the same transaction. The first upgrade has no historical mappings. A restore only includes the mappings present when the snapshot was made. Keep later keys out of circulation if restoring an older installation. Do not start a previous App version against a schema 29 database.

On a disposable installation, create HOME-1. Change HOME to HOUSE, then create HOUSE-2. Verify that /boards/HOME, the Board ID and /boards/HOUSE open the same Board. Open /tickets/HOME-1 and /t/home-001 to verify the current task. Confirm that /tickets/HOME-2 is unavailable and that a second Board cannot claim HOME. Repeat after a restart. Remove the recipient’s access and check that neither bookmark reveals the current destination.

1. Open the copied link in a fresh authorized browser tab. Reload and confirm the same title and ticket number. Open the task's older ID link and confirm the address bar changes to the key without reopening the drawer.
2. Repeat through Home Assistant. Confirm the copied address uses the installed App panel and a single `meitheal` parameter without an ingress session path. The destination still requires Home Assistant access. Use Back and Forward to close and reopen the ordinary drawer. Modified clicks on task links open the ticket in another tab.
3. Open old `/tasks?open=…` and `/tasks#task-MTH-…` links. Confirm they open the task at its ticket URL and restore the original view when closed. Pin and search drawers keep their existing return flow.
4. Delete a disposable task and reopen its link. Confirm the unavailable message appears and **Close detail** returns to the Tasks view.
5. Run `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/task-permalink.spec.ts` after building the web app. Check the linked comment and focus in a fresh authorized tab while the App worker starts. The inspector requests independent lists and settings together after the task loads. Closing the inspector cancels those reads.

The main ticket pane includes **Scoring & frameworks**. Choose RICE or another framework, enter estimates and select **Save score**. RICE retains the existing whole-percentage score scale. Reach 10, impact 2, confidence 80 and effort 0.5 produce 3200, matching Planning and task badges. Failed saves retain the estimates for retry. Reload to verify the saved evaluation and confirm other framework values remain intact.

## Upcoming Shell Verification

Use this after changing the Upcoming shell or `upcoming-controller.ts`.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/upcoming-shell.spec.ts`.
2. Confirm the Upcoming URL can move between:

- `#upcoming-overview`
- `#upcoming-next`
- `#upcoming-week`
- `#upcoming-flow`

3. Confirm the shell search launcher opens SearchHub and `#ask-ha-btn` is still present.
4. Confirm the shell `New Task` button opens the shared task modal.
5. Confirm clicking an Upcoming task opens the shared task detail surface without routing away from `/upcoming`.
6. With a long title, check that the details link and its neighboring completion label have separate hit areas of at least 44 by 44 pixels. Click the edge of the completion label to verify it activates the checkbox while details remain closed.

## Calendar Shell Verification

Use this after changing the Calendar shell, `calendar-controller.ts`, or route-switch behavior.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/calendar-shell.spec.ts`.
2. Confirm the Calendar URL can move between:

- `#calendar-overview`
- `#calendar-month`
- `#calendar-agenda`
- `#calendar-flow`

3. Confirm `TaskViewTabs` still preserve the current query string when switching routes.

4. Confirm clicking a month cell opens the day drawer.
5. Confirm `Add Task` from the day drawer opens the shared task modal.

### Check a missing calendar appointment

Use a disposable calendar and Board. Import an appointment. Record its task ID, status and date. Move it outside the sync window and sync with no other events. Repeat with another event in the window. The original task and its last confirmed dates must survive both reads. Repeat after restarting sync. Return the appointment to the window with the same provider ID and check the original task moves. Another ID with the same title must get a separate task.

For a standalone installation, repeat with an approved CalDAV collection. Interrupt one collection read and check the partial failure. Retry and confirm the same task remains linked. Check a cancelled occurrence on a returned series separately from an absent calendar.

### Check calendar selection limits

Use a disposable installation. Run the calendar and CalDAV sync failure specs against the local fixtures. Save ten approved Home Assistant destinations. Try an eleventh and verify HTTP 400 with problem type `https://meitheal.local/problems/calendar-limit`. Confirm that Settings explains the limit and retains the selection for correction. The stored settings must stay intact. For an older selection above the limit, check `capacityReached` on the affected Board and reduce the selection.

Set a legacy 30-second schedule with no listed calendars and an import-only direction. Change only manual push and save. Check that the schedule now reads one minute and the direction remains import-only. For a linked comment, interrupt the first read and restore the connection. The first successful read should focus the requested comment. A later check must leave focus alone.

Disable Groups and Projects. A whole-Board CalDAV destination should still appear. Check `approvedIntervalMs` on that destination even when the job has stopped. Zero means manual approval. A null value means no current approval. Discovery reports the number of skipped paths in `unsupportedCollections`. Confirm that an unsupported path and a repeated collection ID cannot become approved.

### Verify calendar startup and destination access

Use a disposable Board and a synthetic CalDAV profile. Run the [calendar setup](calendar-shell-guide.md#import-a-calendar-with-or-without-home-assistant) first on standalone without Home Assistant, then with the HA socket unavailable, and finally through HA ingress.

1. Save a profile with two collections. The profile alone must cause no imports. Approve only one collection for that Board and select **Manual only**. Restart the app and confirm that no tasks appear. Use **Sync now** and check the title, Board, last success and saved count.
2. Select a positive frequency. Verify one initial import and one timer per destination. Add a third collection to the provider. Confirm the new calendar remains excluded after restart and after a manual sync.
3. Select two approved Home Assistant calendars, save and remove one. Check the remaining source and the independent CalDAV registration. Disable all HA selections, then pause CalDAV and restart. Confirm there are no new imports and that existing tasks remain.
4. Approve collections on two Boards and retire one Board. Save the same CalDAV address, username and password again. Check that the active import keeps its schedule and last successful sync time. Restore the other Board and verify that its original approval remains valid.
5. Repeat with a changed password, username and server address in separate runs. Each change must pause imports. Verify that restoring the retired Board leaves its destination disabled. An operator who cannot restore that Board must be unable to save even an identical profile.
6. Change the profile or Board approval during an import. Confirm a stale choice cannot resume the job or commit to a different Board. Check that the ordinary Settings export contains no CalDAV approvals or passwords. Verify the destination as a manager before choosing collections again.
7. Add an appointment whose original start is outside the sync window. Supply one extra date twice with `RDATE` inside the window. Run **Sync now** twice. Confirm one task, one visible date and the same ticket on both runs. Exclude that date and supply a different extra date. Confirm the excluded date no longer appears in the new import.
8. In a separate event, add an invalid period. Verify that sync reports an incomplete import while the valid appointment remains available. Repair the period and retry.
9. Select **Manual only**. Try `FREQ=HOURLY` and `FREQ=DAILY;BYHOUR=10,12` separately. Give each series an explicit start and two extra dates. Choose **Sync now**. Verify an incomplete response, one saved task, three explicit dates and a repeat warning beside the source. The last success time must stay unchanged. Remove the unsupported rule and sync again. Check that the warning clears without duplicating the task. Scheduled imports must continue after five repeat warnings.
10. Import a weekly event and a single appointment. Delete both tasks. Change only the sync interval, then repeat with first-time CalDAV approval after an upgrade. Confirm the deleted dates stay absent. Advance the weekly series by one week and reschedule the appointment under its original ID. Sync twice and verify that only one new weekly task appears. Repeat after changing accounts or removing and reselecting a collection. Both old deletions must stay in place.

To check a moved occurrence, create a weekly CalDAV event with two dates. Move the second onto the first. Sync and check for one ticket and two occurrences in both month and day views. Extend one past midnight and confirm only that occurrence continues on the next day. Cancel it and sync again. The original occurrence should remain. For older imports, run **Sync now** to recover the original dates from the provider. The agenda can return `originalStart` for a moved occurrence. Use `start` for its current time.

### Check Plan time with a standalone calendar

1. On a disposable Board without Home Assistant, approve a CalDAV collection for manual imports only. Leave a second collection unselected. Create a weekly appointment, an all-day event and a free appointment. Use **Plan time** on a local task. Verify that only busy times and the all-day reminder appear. Check that the response excludes titles, notes, locations, collection names and identifiers.
2. Change the appointment after the check. Saving must require a new check. Save, move and clear the block. The deadline, calendar events, import history and manual frequency must stay unchanged.
3. Add a Home Assistant calendar that returns the same busy interval. Check both calendars and verify one busy entry. Make one source unavailable or use an unsupported repeat rule. Confirm the partial warning and check count. Stall a source for more than three seconds and verify that other results remain available. Remove access during a read and verify that the late result stays hidden.

4. Return a valid event followed by an unclosed CalDAV response, then try a daily series with an invalid exclusion date. **Plan time** must show incomplete coverage for each case. With an unsupported repeat rule and a second collection that cannot be read, **Sync now** must report both problems.
5. On a standalone upgrade, use **Plan time** with a legacy credential before the first sync. Check that the read leaves the credential and key directory unchanged. Save the same profile. Verify that the installation key now protects the password and the previous selection remains active.

For a missing source, verify the current Board, destination and permissions. Review the encrypted profile after changing the installation key. For incomplete sync, check the selected collection paths and access, then retry the affected source. Never log passwords or household event details.

### Verify calendar schedule changes

1. Hold two Home Assistant calendar requests. Change a queued source to **Manual only** and keep another scheduled. Release both requests. Only the unchanged scheduled calendar should start automatically.
2. Reconnect Home Assistant during calendar startup. Verify a single initial import. Check that a saved 30-second interval now runs once a minute and an explicit zero waits for **Sync now**.
3. Change the selected CalDAV collection during an active request. The new schedule must start once that request finishes. Repeat with **Manual only** and check that no new request starts.
4. Interrupt a settings read before the second Board. Verify that its existing import remains active. After a successful refresh, a removed profile or approval must stop the corresponding jobs.
5. Add an unselected collection with a query string. The approved imports must remain healthy. Remove a selected collection and verify that sync reports the missing calendar.

To check Calendar Settings recovery, build the web app and run `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/calendar-settings-recovery.spec.ts`. The browser fixtures interrupt a status read after a successful write. Confirm that **Check status again** reads the latest sources without sending a second write. Check that an approved destination still offers **Pause imports** when startup fails and that a custom frequency survives a refresh.

Check eleven approved HA destinations on a disposable installation. The affected Board must show the capacity warning and ten registrations. Remove one of the first ten and save. Check that the warning clears and that the waiting source replaces it. Confirm that a legacy enable request cannot override an import-only source or resume a removed source.

### Verify live calendar access

1. Select an inbound Home Assistant calendar with a synthetic appointment. Approve one destination with task read access on the first of two Boards. Check the source in Calendar and Today as a member who can see every Area and Project. Verify that both requests carry the current Board ID through ingress.
2. Switch Boards or restrict access to an Area. Confirm the source disappears from the configured list. A direct event request must return no event details and make no calendar service call. Repeat with an automation token, an export-only source and disabled sync.
3. As an administrator, confirm that setup still lists available calendars. Verify that **Plan time** shows only busy intervals for approved sources. Remove approval while waiting for an event response and confirm that the page discards the response.
4. Use synthetic data to check that the task prompt for Assist includes only busy times from the calendar. Force an Assist failure and check that the clipboard fallback omits the calendar context. Keep prompts and private event text out of diagnostic records.

For a missing live feed, check the selected Board, source direction, destination permissions and duplicate approvals. Refresh after an access change. See [who can see live events](calendar-shell-guide.md#check-who-can-see-live-events).

### Check a Home Assistant export

Use a disposable Board and a synthetic calendar. Run `pnpm --filter @meitheal/tests test e2e/calendar-bridge-delivery.spec.ts e2e/ordinary-calendar-scope.spec.ts`. Check [the export settings](calendar-shell-guide.md#send-a-task-to-home-assistant) before a local Home Assistant test.

1. Approve one writable and one read-only calendar. Disable task details. Save a dated test task with sample notes. Check that the preview excludes notes and only the writable calendar receives a single `calendar.create_event` request. An accepted create can return no event ID.
2. Check `POST /api/integrations/calendar/push`. The response shows the new event count, prior deliveries, skipped calendars and uncertain attempts. A partial response can have HTTP 200. Check `status` and `ok`. A local receipt always has `linked: false`.
3. Restart Meitheal and reopen the task. Check that **Some calendars may be missing this event** remains visible and the send button stays hidden. Confirm that the task detail response omits calendar names and IDs. Send a different task to the writable calendar alone with `entity_id`. Reopen it and confirm **Event created**.
4. Change the title and dates. Complete and delete the task. Verify that the calendar retains the original event. Check that no update, delete or second create request occurs.
5. Simulate an interrupted acknowledgement in the fixture. Restart and check the task again. A pending attempt or legacy local reference requires a calendar check. Review the original date and title in Home Assistant. Do not remove the receipt or use its ID as a provider UID.
6. Use two writable calendars in the fixture. Restart after the first calendar accepts the event. Confirm the task still shows a partial export. Simulate a failure to save the final result after the second calendar accepts the event. Check that the warning persists and that confirming both receipts creates no additional events.
7. Check **Manual only**, import-only, disabled manual exports and the `no-sync` label separately. Confirm no automatic sends in manual mode and no sends at all for import-only or excluded tasks. Confirm standalone CalDAV import still works with Home Assistant disconnected.

### Calendar Sync Loop & Ticket Details Check

Use this after changing `calendar-bridge.ts`, `calendar-event-identity.ts`, `due-date-reminders.ts`, or `cleanup-corrupt-titles.ts`.

Repeat the duplication check with `TZ=Europe/Dublin` and `TZ=America/Los_Angeles`. Use a deadline without an offset and an Event whose start differs from its deadline. Check both send orders. Each task should produce one event in the destination calendar.

1. Run `pnpm --filter @meitheal/tests test e2e/calendar-duplication-loop.spec.ts e2e/calendar-sync-failures.spec.ts e2e/caldav-sync-failures.spec.ts e2e/due-date-reminder-shutdown.spec.ts`.
2. Confirm an imported Google Calendar or WebDAV/CalDAV event does not spawn a duplicate due-date reminder event on the same calendar and that HTML-wrapped or reminder-shaped echoes are skipped on inbound sync.
3. Confirm bidirectional calendars expose `calendar_write_ticket_details` (default on) to append a blank line, ticket key, and direct Meitheal link while preserving `Added from Meitheal` attribution when disabled.
4. Confirm outbound calendar syncs and due-date calendar reminders record a `calendar_sync` confirmation entry in `task_activity_log`. Check Activity and Timeline as a task reader. Neither response should include the calendar name or the internal receipt.
5. Set the household time zone to Europe/Dublin and use a July deadline of 09:00 without an offset. Check that the reminder uses 08:00 UTC. Send the task first, then repeat with a new task and the reminder first. Each task must create one event per destination. Restart after a reminder and check Task Details. A confirmed reminder and an uncertain delivery must have different messages. Neither should offer a duplicate send. Disable manual export and move the deadline to a later time on the same date. Confirm one reminder for the new time without restarting the scheduler. Check the external prompt dialog and clipboard. Neither should include calendar availability. Test a skipped and a repeated hour with no offset. Neither should send a reminder.
6. Select one outbound calendar and one import-only calendar. Send a task and reload it. Confirm one event and no partial warning. Select a second outbound calendar that refuses writes. A new task should show a partial warning.

For CalDAV series, run `tests/unit/caldav-series.spec.ts`. Check a range change on the first extra period, a second extra period with its own end and a normal date. Repeat with an explicit replacement duration.

## Kanban Shell Verification

Use this after changing the Kanban shell or `kanban-controller.ts`.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/kanban-shell.spec.ts`.
2. Pick a disposable area and check that its lane counts agree with the cards. Add a task in a lane and check that it appears in that area after reload.
3. Test a rejected create and confirm the title stays in the form. Move the task with the card actions and by dragging. Test a rejected move and confirm that the card stays in its original lane.
4. With a task key focused, use the arrow keys and open the focused card. Repeat the card actions at a 320 px viewport and with reduced motion enabled.
5. Confirm SearchHub, Assist, lane management, and the task view tabs still open. See the [Kanban guide](kanban-shell-guide.md) for the user workflows.
6. Run `tests/e2e/kanban-pagination.spec.ts` against a disposable server. Inspect the raw Tasks response and confirm it contains only the requested view. Check page navigation, full-board filtering, the retry state and relative card order.
7. For render changes, compare the packaged server with the same 1,000- and 2,000-card fixture. Record uncompressed HTML bytes, warm request latency and rendered card count. Use an isolated Home Assistant fixture for native performance qualification.
8. For a Household-only release, verify an unavailable Board URL returns 404 through the App panel. Use a disposable fixture to verify an explicit Board selector on bulk purge returns 400. Activate the updated service worker and check that cached Board-selected URLs are unavailable offline while ordinary Household cache entries still work.
9. Run `e2e/kanban-lane-feedback.spec.ts` and `e2e/character-shortcuts.spec.ts` on separate disposable servers. On a touch device, swipe to scroll. Hold a card, drag it to another lane and add a second finger. Confirm that the preview disappears, the card returns to its original lane and the app sends no update. Drag again with one finger and verify one saved move.
10. Focus a card in a grouped Board and hold C. Confirm the groups toggle once and Calendar stays closed. Press N, dismiss quick capture and confirm repeated key events do not open New Task.

A task write that returns `TASK_VERSION_CONFLICT` should be checked by reloading the task before retrying. A `TASK_BLOCKED` response identifies the open dependencies preventing activation. Native clients can pass the observed epoch-millisecond `updated_at` to reject stale writes. Intake decisions also pass `expected_status: "backlog"` and require an exact version and status match in SQLite.

The timestamp returned when creating a task is its initial stored version. Use it for an immediate guarded intake decision, or read the latest task version if another client may have edited the task.

In a disposable ingress session, open **Planning → Triage**. Confirm the queue is paged, then open Details and accept a card using the keyboard. Reload the queue in Hidden mode and check that it displays the Table handoff. If an older service worker controls the browser, use **Reload Triage** before verifying the live queue. See [Triage household tasks](triage-workflow.md).

## Planning RICE Verification

In a disposable ingress session, open **Planning → RICE**. Edit an open task, check the live estimate, and save it. Confirm the task appears in Ranked work with the new score. Open the editor in two sessions and save in one. Verify the other offers **Reload score** and the first score is retained. See [Rank work with RICE](planning-rice.md).

## Deferred Work Verification

In a disposable ingress session, defer an open card from the Kanban menu. Confirm the lane count and active sidebar update, and find the task through search or Table. Return to Kanban and select **Deferred**. On narrow screens, open **Board actions** first. Resume the card and confirm focus moves to the next row or queue heading. Complete a deferred task in Details and verify that its badge and queue row disappear. Use **Reload Deferred** to activate a waiting service worker before opening the live queue.

Open **Deferred** from a board with an Area selected. Check that the queue and its count cover that Area, then choose **All areas → Apply area** to include the rest of the Household Board. **Back to Tasks** returns to Kanban with the displayed Area selection.

Use the most recent `task_version` and `deferral_revision` from task Details for `PATCH /api/tasks/{id}/deferral`. On `TASK_VERSION_CONFLICT` or an interrupted response, refresh the task and inspect its current state before making another decision. `TASK_BLOCKED` includes the open prerequisites and leaves the task deferred.

A task write that returns `TASK_VERSION_CONFLICT` should be checked by reloading the task before retrying. A `TASK_BLOCKED` response identifies the open dependencies preventing activation. Native clients can pass the observed epoch-millisecond `updated_at` to reject stale writes. Intake decisions also pass `expected_status: "backlog"` and require an exact version and status match in SQLite.

The timestamp returned when creating a task is its initial stored version. Use it for an immediate guarded intake decision, or read the latest task version if another client may have edited the task.

In a disposable ingress session, open **Planning → Triage**. Confirm the queue is paged, then open Details and accept a card using the keyboard. Reload the queue in Hidden mode and check that it displays the Table handoff. If an older service worker controls the browser, use **Reload Triage** before verifying the live queue. See [Triage household tasks](triage-workflow.md).

### Verify sidebar navigation and task pins

In a disposable browser session, select **Expand on hover or focus**, open the rail with the edge arrow, and close it with the arrow. Move the pointer within the rail after closing with **Ctrl+B**, then leave and re-enter to verify hover expansion. Choose **Edit menu** in the keyboard menu, reorder **Tasks** and **Boards**, reload, and check that Household, Areas and Projects move with Boards. On a phone, check that the drawer's move handles are at least 44px.

In disposable HTTPS ingress, pin a Household task in Details. Open **Pinned tasks** from the sidebar and use the row’s thumbtack to remove the last pin. The sidebar destination should disappear. Switch to a second Home Assistant user and confirm their navigation uses their own pins. Run `e2e/sidebar-personalization.spec.ts` and `e2e/sidebar-pin-presence.spec.ts` against a built App for browser coverage.

## Planning RICE Verification

In a disposable ingress session, open **Planning → RICE**. Edit an open task, check the live estimate, and save it. Confirm the task appears in Ranked work with the new score. Open the editor in two sessions and save in one. Verify the other offers **Reload score** and the first score is retained. See [Rank work with RICE](planning-rice.md).

## Table Shell Verification

Use this after changing the Table shell or `table-controller.ts`.

1. Run `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/table-shell.spec.ts`.
2. Open `/table` with a query and confirm the redirect lands on the Table tab inside Tasks. Switch views and reload to check that the query persists.
3. Use the Table filter builder and verify matching rows and the no-results state.
4. Open SearchHub, Ask Home Assistant and New Task from the Tasks header.
5. Use the task key to open detail with a keyboard. Close the dialog and confirm focus returns to that key.

Run `e2e/character-shortcuts.spec.ts` against a disposable Astro instance after changing Tasks keyboard navigation or help. Open Table before pressing `K` and confirm that Kanban stays open. On Tasks, `1` opens Kanban, `2` Table, `3` Calendar, and `4` Timeline. Open help with `?` from a focused control. Confirm that Tab stays inside help and that Escape and **Close shortcuts** return focus to the opener.

Help and **Settings → Navigation & Shortcuts → Keyboard shortcuts** render the same list from `apps/web/src/lib/keyboard-shortcuts.ts`. Add a key there only when its handler ships, with an `en` and `ga` label. Help shows **Everywhere** (`/`, `n`, `d`, `k`, `t`, `y`, `u`, `c`, Ctrl + K, Ctrl + B, `?`, Esc) and **On the Tasks page** (`1` to `4`). Settings adds **On the Settings page** (Home). Each destination has one label: `k` and `1` both say **Kanban view**, and the `k` row notes that it moves up on Today and Timeline. The dialog takes its accessible name from the visible title (**Keyboard shortcuts**, or **Aicearraí méarchláir** in Irish). Close is a 44 px `.btn-icon`. At 667 × 375 the header stays visible while the list scrolls, and the dialog is at most 420 px wide.

Check that `K` still moves to the previous task after navigating to Today and after changing Timeline zoom. Use at least two dated tasks to verify the selection moves within the current view.

Use a touch screen to tap the middle of a dated bar and then tap a milestone. Each opens one popup. Check **View Details**. Start a drag and touch the chart with a second finger. Confirm that the bar returns to its original position, the dates stay the same after reload and the next tap still works.

In **Timeline**, group by Area at phone width. Check the named chart group with the task pane closed and open. With the pane open, use the arrows to reach a milestone, a dated task and **Unscheduled**. Collapse and reopen **Unscheduled** with Enter and Space. Confirm the count, expanded state and keyboard focus. Open a dated task with Enter, then press Escape to return focus to that task. Run `timeline-shell.spec.ts` and the 500-task case in `track-d-docked-inspector-and-gantt.spec.ts` against disposable data.

Change a Timeline filter during a drag. Confirm that the cursor resets and that the dates stay unchanged, even if the filter hides all tasks.

Open a Timeline bar popup and press `?` with **View Details** focused. Help covers the popup until Escape or **Close shortcuts** returns focus to **View Details**. Native dialogs, popovers and blocking prompts keep keyboard control while open, including when you press `K`.

In the New Task form, press Down Arrow in **Due Date** to reach the calendar choices. Repeat with the calendar button. In both cases Escape closes only the calendar, keeps the title and returns focus to the date field. Changing the due date updates the repeat presets for that weekday. If an event ends before it starts, submitting the form focuses the editable **Ends** field and leaves the task unsaved.

With a Today AI handoff request pending, open Help and hold the pointer down on its text before the confirmation arrives. When the confirmation appears, release the pointer and use Tab and Escape in the confirmation. Escape returns focus to **Close shortcuts**, and a second Escape returns to **Ask AI**.

## Cross-Page Shell Program Verification

Use this before closing the full 14.2→14.7 rollout family.

1. Run:

- `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/today-shell.spec.ts`
- `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/upcoming-shell.spec.ts`
- `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/calendar-shell.spec.ts`
- `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/kanban-shell.spec.ts`
- `E2E_BASE_URL=http://127.0.0.1:4321 pnpm --filter @meitheal/tests test tests/e2e/table-shell.spec.ts`

2. Confirm Calendar, Kanban, and Table preserve filters when switching via `TaskViewTabs`.
3. Confirm Today, Upcoming, Calendar, and Table still open the shared task detail surface.
4. Confirm no page introduces page-local search or page-local AI launchers.
5. Run Tier 2 ingress verification in the HA devcontainer before marking the full phase family complete.

## Task -> Calendar Traceability

Use `request_id` or `task_id` to follow lifecycle records:

1. `tasks` row shows `calendar_sync_state`.
2. `domain_events` includes `integration.sync.requested` and completion/failure events.
3. `integration_attempts` stores integration status and retry metadata.
4. `calendar_confirmations` stores confirmation IDs and provider event IDs.
5. `audit_trail` captures human-readable audit entries.

Both the reference Grafana Alloy collector (`meitheal-hub/rootfs/etc/alloy/config.river`) and the optional native `LOKI_URL` sender standardize on five fixed low-cardinality Loki stream labels (`{addon="meitheal", service, env, level, domain}`) while preserving the complete single-line JSON log payload:

1. `{addon="meitheal", domain="tasks"} | json` for task creation and mutations.
2. `{addon="meitheal", domain="integrations"} | json` for calendar/todo/Grocy handoff.
3. `{addon="meitheal", domain="audit"} | json` for the operator trace.
4. `{addon="meitheal", domain="observability"} | json | unwrap metadata_rss_bytes` for the 60-second `runtime.vitals` memory and SQLite contention heartbeat.

Leave `LOKI_URL` unset whenever an external Alloy collector scrapes container stdout via `config.river` so log lines are ingested once.

## HA Ingress Login Failure

1. Verify `X-Ingress-Path` and `HASSIO_TOKEN` forwarding.
2. Check middleware rejection reason in auth logs.
3. Validate add-on ingress settings in `meitheal-hub/config.yaml`.

## Startup Health and Diagnostics

1. Query `GET /api/health` to validate runtime + DB readiness.
2. Inspect add-on logs for:

- `Database migration failed` errors from `run.sh`.
- startup healthcheck pass/fail diagnostics.

3. If health is failing:

- verify `MEITHEAL_DB_URL` and add-on write permissions.
- for a manual migration check in the add-on shell, use `MEITHEAL_MODE=ha s6-setuidgid meitheal node scripts/migrate.mjs --check` from `/opt/meitheal/apps/web` with the configured database URL.

The check reports pending migrations without creating the database or migration ledger. SQLite can create WAL support files when it opens an existing database for a read-only check. If startup reports that the stored schema version requires a newer App, use an App that supports that version. Retain the older App and its matching cold backup as historical rollback material. Before any restore or start, follow the [current operator checkpoint procedure](home-assistant-backup-and-restore.md#recover-governed-access-from-a-current-operator-checkpoint); an incapable predecessor must stay stopped and an unknown snapshot remains locked. Startup checks the stored version before App schema changes, backup rotation or authentication writes. SQLite may still need to recover its own journal after an interrupted process.

Stop App writers before replacing or upgrading their database, including Apps sharing a remote libSQL database. Keep the exact predecessor App image and a verified cold database backup together outside automatic backup rotation.

The migration command and web startup share the Board and Personal Pillar migrations. One transaction reconciles task prerequisites and activity triggers, scopes Household lanes and drafts, and commits `app_settings.schema_version` together with the `0009_task_boards.mjs` ledger entry. Existing tasks, Areas, drafts, publication receipts, and ticket numbers are retained. New Household tickets advance from the highest valid number in retained tasks or task creation events. Deleting a task leaves the counter intact.

Run the migration check above with the original launch settings after the upgrade. A valid result confirms the marker pair, task prerequisites, activity triggers and Household storage. The same transaction installs immutable Personal Pillar ownership and records `0010_personal_pillars.mjs`. Pre-`0016` databases retain compatibility for the four-alias `tasks_stall_transition` trigger during validation and replace that trigger and `vikunja_labels_title_idx` during `0016_ordinary_boards.mjs`, reaching schema `30` after `0020_local_accounts.mjs`. The retained example uses the same access, task and planning model as every other Board. If SQLite reports a busy writer, let that writer finish before restarting. If the check reports mismatched markers or an unexpected table or index, retain the database and inspect it in a disposable copy. To prepare a rollback, stop the candidate and keep its closed database separately with the exact predecessor image and matching cold backup. Follow the [current operator checkpoint procedure](home-assistant-backup-and-restore.md#recover-governed-access-from-a-current-operator-checkpoint) before replacing data or starting an image. Historical image/data identity alone does not authorize recovery, and an incapable predecessor stays stopped.

Schema 18 tokens created before assignee identities were stored retain their existing scopes on the Household Board after a verified upgrade. Assigned-only writes require an approved assignee identity.

During startup, a brief SQLite lock can delay confirmation of the committed Board grant marker. A marker mismatch still leaves Board work locked.

The add-on defaults to `file:/data/meitheal.db`. Startup and migrations open file and in-memory databases with Node’s built-in SQLite. Verify the SQLite version in the actual runtime with `node -e 'console.log(new (require("node:sqlite").DatabaseSync)(":memory:").prepare("SELECT sqlite_version() AS version").get().version)'`. The app requires 3.51.3 or newer for safe WAL writes. An explicit remote database URL still selects the standard libSQL network client. [SQLite WAL fix](https://sqlite.org/wal.html#the_wal_reset_bug).

Local SQLite returns busy errors immediately so feedback can retry without blocking the event loop. Check the primary SQLite error code and the numeric `rawCode` when diagnosing a failure. The adapter also names extended busy and constraint codes.

Planning read bursts keep the existing 19-transaction connection limit. Up to 64 waiting reads acquire released slots in order, with a five-second admission deadline. Overload returns a temporary unavailable response; retry after the indicated delay. Admission never replays a query or preserves an old permission snapshot. If permissions change while a read waits, it returns a stale response without the former work: refresh the page before retrying. Daily lists, counts and archive-completed actions retain the selected Area or Project.

On a Supervisor start, s6 prepares the App’s files under `/data`, including a restored database and any SQLite sidecars, before starting migrations and the web server as `meitheal` (UID and GID `10001`). Supervisor’s `/data/options.json` keeps its ownership. If the ownership transfer fails, startup stops before opening the database and retries the transfer on the next start. Check that the volume permits writes and ownership changes. For a local database configured outside `/data`, provision directory and file access for UID and GID `10001` separately.

## Database Migrations

Schema 12 adds the personal task pin associations. The migration check verifies both pin indexes and the cascading task foreign key. For recovery, use a matching Supervisor cold app backup and image. Pair a downgrade with its pre-upgrade backup so an older app never opens a database containing private pin rows.

Personal pin requests use POST for reads, PUT for edits, and HEAD to recheck the current account. Use the Home Assistant app panel over HTTPS. A 403 can mean the account was disabled, the ingress session expired, or Core could not verify it. Open the app panel again after restoring Core connectivity or switching accounts. After a 409, reread the pin before making another change. On a shared browser, close older app tabs when signing out of Home Assistant.

Primary command path:

1. `pnpm --filter @meitheal/web db:migrate`
2. Verify applied migrations table `__meitheal_migrations`.
3. Confirm task-sync tables exist and are queryable.

CI gate:

1. `migration-check` job runs `db:migrate:check`.
2. If pending migrations exist, CI fails closed.

## Task comments

Post comments from the task detail panel or send `{"content":"Your note"}` to `POST /api/tasks/{id}/comments`. The endpoint accepts up to 5,000 characters in a JSON body of at most 32 KiB. It returns the comment created by that request. An older client can still send an `author` field. Meitheal derives attribution from the caller and preserves the recorded authors of existing comments.

Through Home Assistant, open Meitheal from a session that verifies the user. If the local Home Assistant name cache is unavailable, new comments use a short member reference. API writes use the configured automation credential label and require `tasks:write`. A standalone request uses the local user label.

To retrieve one comment, use `GET /api/tasks/{id}/comments/{commentId}`. To edit or delete it, send `PATCH` with the same JSON body or `DELETE` to that URL. The original verified Home Assistant user or the original automation credential owns the comment. API reads require `tasks:read` and mutations require `tasks:write`. An administrator, a replacement credential with the same name, or a matching display name cannot claim another author's comment. Comments recorded without a verified owner, including existing comments and anonymous standalone comments, remain readable. If an edit or deletion returns 404, check the task and comment IDs and use the original account or credential.

In the task panel, **Edit comment** and **Delete comment** appear on comments you wrote as a verified Home Assistant user. Edit opens a text field. Cancel returns to the saved comment, and a failed save keeps your draft for retry. In the deletion confirmation, Tab stays within the dialog and Escape cancels. After a successful deletion, the full comment row disappears. Keyboard focus moves to an adjacent comment or the composer. The comments list API returns a caller-specific `can_manage` boolean and is never cached.

**If Home Assistant cannot verify your account**, reopen Meitheal through Home Assistant. The app checks with Core before comment or reaction changes and before returning a keyed comment retry. A revoked, system-generated or unverifiable account gets `403 active-task-participant-required`. If the message persists, an administrator can check whether the account is active and whether the add-on can reach Core. Existing comments remain readable where the task is accessible. Management controls refresh on the next load, and drafts in an open composer or editor stay in place if a write is denied. Reaction lists and counts also require an active account and can use a Core check from the previous five seconds. Comments and reactions bypass the current worker’s Cache Storage.

Each comment timestamp is a permanent link. Copy the link from the timestamp and open it in an authorized session. The task detail opens and focuses that comment, even after the author edits it. If the comment was removed or belongs to another task, Meitheal keeps the task open and focuses an unavailable message. Links through Home Assistant keep the current ingress path and still require the recipient’s existing access.

Short ticket links use the ticket key. `/t/MTH-4` and `/mth-4` redirect to `/tickets/MTH-4`, which finds the ticket's Board and applies the usual access checks. Keys ignore case and leading zeros, and any query such as `?comment=` is kept. Other unknown paths still return the not-found page. Push notifications from the App open `/<app-slug>?meitheal=/tickets/MTH-4` inside the Home Assistant sidebar panel. If a short link shows the not-found page, check the key in the task panel header.

Typing `#` in a task description or comment uses the authenticated, private `GET /api/search` route with a five-task limit and only ID and title matching. Stored references save the task ID, such as `[MTH-4](/tickets/<task-id>)`, so they keep working after a Board prefix change. Opening one shows the current key in the address bar. The current Home Assistant ingress prefix is applied when they are displayed. If the picker asks for an update, activate it from Search or reload after the installed app updates. You can continue editing while offline.

If posting fails in the task panel, the text remains in the composer. Retry on that task after resolving the reported problem. Check that the task still exists and use an authenticated Home Assistant session or a credential with task-write scope. Check `api.comments.post.failed` for storage failures.

Open a task with an empty description and begin typing in Comments while Details loads. The description editor should keep focus in the comment composer, including while the people picker opens.

## Task history

Task activity and timeline reads return `Cache-Control: private, no-store`. They require a connection because history can contain previous field values and comment text. Automation clients continue to use `tasks:read`. Activating the updated web app removes old history responses from Meitheal’s browser caches. Reconnect before reopening **Activity Log** in Details.

## Checklist edits on recurring tasks

When a recurring task is completed, the next occurrence starts with every readable step unchecked. The completed task retains its checklist and completion marks. The new occurrence keeps existing unique step IDs and assigns IDs where older data lacks one.

Recurrence uses the date written in the due field, including dates supplied in Home Assistant timestamps. Weekday, day and month changes use that calendar date across time zones and daylight-saving transitions. A rolling repeat or a task without a scheduled date starts from the completion day in the household time zone. If the setting is missing or invalid, Meitheal uses Europe/Dublin.

For a Routine created on 6 March with `FREQ=DAILY;INTERVAL=2`, verify that 7 March shows the same check-in and that 8 March starts a new one.

To check a repeat limit, create a temporary Task in a Board and Area with `FREQ=DAILY;COUNT=2`. Complete it and check that exactly one new Task appears in the same Area for the following day. It must show `COUNT=1`. Complete that Task and check that no third Task appears. For an older series, [review the remaining count](routine-scheduling-and-recurrence.md) before completing the open Task.

For a date exception, create a local task due on a future Wednesday with `FREQ=WEEKLY;COUNT=3`. In **Upcoming dates**, skip the following Wednesday. Reload and verify the saved date. Complete the first ticket and check that only the third Wednesday appears with `COUNT=1`. View the completed ticket and choose **Undo skip** before the skipped day passes. Check that the middle Wednesday now has a single task with no repeat. Run `e2e/task-repeat-skip.spec.ts` for concurrent changes, revoked access, clock changes and end dates.

If Meitheal cannot save the next occurrence, it rolls back the completion and any checklist edits submitted with it. Reload the task and retry the completion. If the response includes a retry interval, wait for it before trying again.

If two people edit the same step differently or an older occurrence has steps without IDs, Details can ask you to **Load latest checklist**. Review your draft against the saved checklist, then reapply the changes that still belong. See [Edit a checklist in two sessions](task-lifecycle-glossary.md#edit-a-checklist-in-two-sessions).

## Public link previews

`POST /api/unfurl` accepts JSON with a public HTTP or HTTPS URL of up to 2,048 characters. Use the final page address and keep credentials out of the URL. A private or special-purpose address, a host with any restricted DNS answer, and a redirect receive HTTP 400. Link previews connect using the validated DNS answers for that request.

The JSON body limit is 16 KiB. The App reads the first 256 KiB of decoded HTML and extracts metadata found there. A non-HTML page receives HTTP 415. The five-second deadline covers the incoming body, name resolution and response reading. If an upstream lookup or fetch times out, check the final address and public DNS resolution.

## Data Retention & Cleanup

User-initiated deletion of old completed or archived tasks in **Settings → Backups & Reset → Archiving & Data Retention**.

**API endpoints:**

- `GET /api/tasks/delete-completed?months=3|6|12|24` — preview count
- `DELETE /api/tasks/delete-completed?months=3|6|12|24&confirm=true` — execute

**Audit trail:**

Every retention delete is logged to `audit_trail` with event `retention-delete`, including the month threshold, cutoff date, and count of deleted tasks.

**Investigation:**

1. Query `audit_trail` for `request_id = 'retention-delete'` to see deletion history.
2. Check structured logs: `{service="meitheal-web",env="production"} | json | domain="tasks" | event="retention-delete.success"`.
3. Cascaded data: each deletion removes associated `task_activity_log`, `comments`, and `task_links` rows inside a transaction.

**Safety:** Only tasks with `status IN ('complete', 'archived')` and `updated_at < cutoff` are affected. Active work is never touched.

### IndexedDB Offline Schema Upgrades

The client-side `offline-store.ts` uses an `onupgradeneeded` handler to manage IDB schema versions:

- **V1**: `tasks` store + `pending_sync` store
- **V2**: Adds `task_attachments` store (Phase 23) with `taskId` and `createdAt` indexes

The current store separates work by installation, account and Board. Reopen the original Board and verify access. A missing task ID, a collection action or an unknown command must leave the saved edit in place and send no write. Check the Board for the last confirmed change before any manual recovery. Do not clear site data while work is pending.

## Task Activation Conflicts

When `PUT` or `PATCH` reports `Cannot activate: task is blocked by open dependencies`, check the returned `blocked_by` list for the task keys and titles of up to five open prerequisites. Resolve those tasks or remove the corresponding links from the task detail panel before retrying. If more prerequisites remain, the next attempt returns the remaining open work. See the [task lifecycle glossary](task-lifecycle-glossary.md#activate-a-task-with-dependencies) for link directions and terminal statuses.

## Compatibility API transition

The first source release serves the native task and label APIs. An installation that depends on the earlier compatibility API can keep its existing deployment during migration. Before switching, create a backup and update each caller to use the [native API](agent-automation-guide.md) with a token for its tasks. The previous label IDs and colours remain available in the native app.

## Performance and Drift Gates

The `schema-drift` CI job validates migration SQL against runtime schema expectations.

The `perf-budgets` job and local `pnpm --filter @meitheal/web perf:budget` command read [the same thresholds](../../apps/web/scripts/perf-budget-baseline.json). Run the web build first. The check starts its own production web process on an available loopback port assigned by the operating system. The check measures:

Layout groups its static shell, filters and dialog dependencies to reduce repeated imports. Keep optional editors on demand. Check Quick Add, search, setup and ticket entry when changing these groups.

- Up to 2,000,000 bytes for all generated Astro build assets and the service worker. Within that aggregate, common assets are capped at 1,950,000 bytes and the optional Setup, Quick Add and Dashboard customization assets at 50,000 bytes. The full public directory, including install screenshots and API specifications, is reported separately.
- Up to 224 MiB (`229,376 KiB`) of web process RSS after five warmup writes. This is a single process measurement on the CI host.
- Up to 250 ms at p95 across 100 consecutive requests to `POST /api/tasks` against a fresh local SQLite database. Each timed sample includes reading and validating the response body. The nearest-rank p95 is observation 95 of 100 after sorting. Read it alongside p50, p99, maximum and the number of requests over the threshold. A p95 pass permits up to five requests above the threshold. The job fails on an unexpected response or readback.
- A report-only `kanbanWarm2000` result. The check inserts 2,000 undated tasks directly into the same SQLite database, then times five warmup and 25 measured `GET /tasks` page loads. It reports the seeded and total task counts, every sample, p50, p95 and maximum. No threshold applies, but an unexpected response still fails the job. If seeding fails, the result names the reason under `skipped` instead of reporting a smaller board. Compare it with the Green 2,000-card board timings; it does not replace them.

The browser build groups static helpers that the layout and sidebar already load together. The four groups are `shell`, `work`, `dialogs` and `icons` in [the Astro configuration](../../apps/web/astro.config.mjs). After changing a group, compare the emitted JavaScript imports before and after the change. Verify that optional scripts still load on demand and that CSS preloads remain intact. Open Quick Add and the Dashboard editor through ingress and check that all their assets resolve under the ingress prefix.

Use the [Home Assistant publishing checklist](ha-publishing-checklist.md) for image size and actual Green qualification. Use Green route timings, raw App cgroup memory, and host coexistence observations as separate release evidence. The CI smoke measures a local production build.

Behind Home Assistant Supervisor Ingress, every `text/html` response streams directly through `parse5-html-rewriting-stream` without full-document pre-buffering, rewriting `href`, `src`, `action`, and `srcset` URLs while leaving `<script>`, `<style>`, `<textarea>`, and `data-*` untouched. Mid-stream client disconnects increment `ingress_stream_aborts_total`.

## Runtime Vitals, Heap Sizing, and Administrator Diagnostics

Verified Home Assistant Ingress administrators (and standalone local operator sessions) can query `GET /api/diagnostics` (`Cache-Control: private, no-store`) to inspect a live `RuntimeVitals` JSON snapshot covering RSS, V8 heap spaces (`old_space_used_bytes`, `heap_limit_bytes`), Linux cgroup memory (`cgroup_current_bytes`, `cgroup_max_bytes`, `cgroup_oom_kill_count`), Home Assistant scoped entity cache counts, active SSE clients and backpressure drops, Ingress stream aborts, and SQLite busy/read-pool counters. Unauthenticated LAN callers receive `401`/`403`, and `Bearer mth_...` agent tokens fail closed with `403`.

Container startup sizes V8 Old Space via `resolve_max_old_space_mb()` in `run.sh` and `run-local.sh`:
- Set `MEITHEAL_MAX_OLD_SPACE_MB` (`>= 96`) to force an explicit Old Space ceiling while preserving other `NODE_OPTIONS` flags.
- Otherwise, bounded cgroups (`< 1 TiB`) use `55%` of the cgroup byte limit clamped to `[96, 160]` (`105 MiB` inside a `192 MiB` Green Canary cgroup, `140 MiB` at `256 MiB`, `160 MiB` at `>= 291 MiB`).
- Unbounded hosts (`memory.max = "max"`) default to `128 MiB`.

Task list and detail reads do not load the task text sanitizer. It loads when a task is created or its title or description changes. Use a fresh process to distinguish the read-only footprint from a process that already handled a text write.

Successful native task lists send a Content-Length measured in UTF-8 bytes. When diagnosing list latency, compare time to first byte with time to read the complete body and record the framing headers on the app connection.

For calibration, the check accepts these overrides.

- `MEITHEAL_PERF_BUDGET_CLIENT_BYTES_MAX`
- `MEITHEAL_PERF_BUDGET_RSS_KB_MAX`
- `MEITHEAL_PERF_BUDGET_P95_MS_MAX`
- `MEITHEAL_PERF_BUDGET_FILE`

Custom budget files can set `budgets.workspaceUiBytesMax`. Files that omit it use the default 50,000-byte ceiling for optional workspace assets.

## Label storage

The native Labels API and task views use the original label tables. Updates keep existing IDs, names, colours, and task links. After an upgrade, open a task that has a coloured label. Confirm the label still appears in the task and in the label picker.

The Settings editor mounts at most 25 definitions. Search covers the complete loaded list of saved names; the range shows matching and total definitions. Names are compared without letter case and with NFC Unicode normalization. Search is disabled until the full list validates, so a failed load cannot display a partial count as complete. Use **Retry** on a load failure. Verify a definition beyond the first page can be found, then clear search and move between pages.

Paging, search and unused-label cleanup preserve other rows’ unsaved names, colours and write results during the current visit. An off-page Save still completes; return to its page to inspect its badge and row message. Cleanup removes only acknowledged IDs and prevents late responses from restoring them. Unsaved edits are held in memory, and leaving or reloading Settings discards them. After a rename, the row can leave the current search because matching uses committed names. A create result may be on another page or outside the search; the creation status confirms the result without changing your position.

Settings uses an explicit **Save** for shared names and colours. The badge represents the committed definition. A failed write retains the previous badge and unsaved input; inspect the row message before retrying. Confirm **Delete** deliberately. A successful rename atomically rewrites published task labels, the current actor’s private draft selections and template labels in the selected Board along with the definition. Other actors’ private draft bodies remain unchanged and never affect the preview. Their next save or publication returns a stale-label conflict with retained inputs when a selection needs review; it does not recreate the removed label. Deleting the final equivalent definition removes those references; deleting one duplicate keeps shared name references while another definition survives. Unrelated draft/template content and completed publication receipts are preserved. The current actor’s affected private drafts advance their revision and clear stale save-attempt metadata, so another tab must reload before overwriting an older revision.

Historical label-object metadata retains exact JSON numeric values, including identifiers larger than JavaScript's safe integer range. The packaged Node runtime must support JSON parse source context and JSON.rawJSON. A runtime missing that capability blocks affected metadata rather than rounding it. Include a large numeric reference in package and restore checks; inspecting the stored JSON text avoids accidentally rounding the value in the verification client.

Renames and final deletions scan bounded label selections inside one writer transaction. Invalid, ambiguous or oversized selections return `409 blocked` without a partial change. A rename that would expand either rewritten label array beyond 64 KiB of UTF-8 also rolls back; choose a shorter name or reduce the affected task/template selection through its supported workflow. Equivalent old/new definitions return `409 conflict` for a rename. A colour-only change does not scan selections. Follow the backup-based repair procedure below; do not erase private drafts to bypass the guard. Affected task modification timestamps advance by one millisecond without changing their human-activity timestamp, so label maintenance does not restart inactivity policy. Existing task compare-and-set writes must reload the changed timestamp.

`PUT /api/labels/{id}` accepts a strict JSON object containing `title`, `hex_color`, or both; the UTF-8 body is limited to 4 KiB and five seconds. HTML is stripped from titles before trimming and validating well-formed Unicode of 1–100 UTF-16 code units. Colours use six hexadecimal digits, with an optional leading `#`. `DELETE` accepts no body. Both retain their existing success response shapes and use private, no-store errors. Household edits and removals through Home Assistant check the current administrator role again after body parsing. Named Boards check the current Board manager. Agent tokens are denied. If Core cannot verify access at admission or before the write, the request fails and makes no change. A demoted administrator cannot save from a retained page.

For upgrade and recovery, retain a task, a private saved draft and a template with the same label in a disposable copy. Rename and verify all three, restart, then restore the candidate App backup and check the new name and draft revision. Include an emoji in the new name to verify valid UTF-16 pairs survive the round trip. Restore the exact predecessor image and data backup and verify the old name, revision and links. A data-only restore against a different image is not predecessor rollback proof. After any uncertain network response, reload Labels before retrying.

Administrators can review unused definitions in **Settings → Tasks & Boards → Labels**. Review shows up to 25 eligible labels per page. Selection clears on pagination, refresh, disconnection or account verification failure. Removal rechecks current usage and metadata together before committing the complete selection. A changed or newly used label leaves the selection intact in storage and asks for a new preview.

If cleanup reports that stored label selections need attention, inspect a verified backup in a disposable installation. Check task label JSON arrays, version-1 draft label selections and template label arrays for malformed or oversized data. Cleanup preserves all definitions when it cannot determine usage safely. Repair through the corresponding supported task, draft or template workflow, or restore a known-good App backup, then review again. Do not erase private draft data to make cleanup pass. Large unrelated descriptions do not prevent cleanup; each label selection is limited to 64 KiB.

Use HTTPS Home Assistant ingress and a current administrator session. An unavailable Home Assistant verification asks for retry and removes the preview from view. An interrupted removal may already have committed: **Review unused labels** again before selecting another removal. Cleanup previews are not retained in offline storage. App-only database backup and restore retain definitions and their task links. After restoration, repeat the still-used-label check and confirm an unused label can be reviewed and deliberately removed.

### Inactivity Verification

Use a disposable dataset. Confirm the Board default starts Off and a specific Area can remain Off under an enabled default. Preview a change, verify the ready and upcoming counts, and confirm a stale preview cannot save after another Board manager changes the policy. A stale or denied browser session should show a retry state with no preview rows.

Open **Inactivity** from Kanban (under **Board actions** on narrow screens). Confirm the selected Area carries over, then change the Area and open **Deferred**. Use **Back to Tasks** to return to the same Board with that selection. Repeat with **All Areas** and check that the previous Area stays cleared.

On a test Board without an approved **Inactivity rules** source, verify that saving a policy alone moves no tasks. In **Board settings → Integrations and automation**, approve **Inactivity rules** for the test destination. Restart the App and allow one five-minute sweep. Verify up to 25 eligible cards move and protected or recently edited cards stay in place. Confirm each move has one system audit event and appears in **Deferred** with the inactivity label. Resume one card and confirm its status is preserved and its next inactivity deadline uses the new activity window. App-only SQLite backups retain the policy, including explicit Area inheritance and its revision.

Use HTTPS for Home Assistant ingress so the browser can send same-origin request metadata. If preview stays unavailable and the database integrity check reports a malformed inactivity policy, restore a verified App backup with a valid policy before re-enabling the rule.

For the Stalled cue, check the applicable Inactivity policy first. A qualifying assignment, reopen or at least three recent comments from two verified Home Assistant members creates the marker. The comment window is 33% of the configured inactivity period. Existing cards keep their original activity history and begin recording markers when qualifying events occur. On a disposable dataset, verify the Stalled filter, clear a cue by editing its card, and confirm a protected scheduled task stays out of automatic deferral.

Card quick-action menus use viewport-bounded positions and 44-pixel color targets. Check a color change at a 320-pixel viewport when verifying board cues. The menu styles cover elements created by the client controller.

### Kanban assignment troubleshooting

In **Assign User**, a failed directory request shows **Could not load assignees**. The Home Assistant lookup waits up to three seconds for the Core roster. During an unverified lookup, cached names from the current source and custom assignees remain selectable. An uncached saved Home Assistant assignee is marked unverified. Use **Retry** after a failed or unverified lookup. The Board keeps the choices already shown selectable while it checks again. A confirmed missing assignee shows **Assignee unavailable**. A verified empty directory shows **No users configured** when the card has no unresolved assignment. These messages preserve the saved assignee.

## Checklist edits from multiple sessions

When another session saves a checklist, Meitheal merges compatible edits by item ID. A merge preserves the focused editor, its unsaved text and its selection. Adding an item keeps the placeholder selected so typing replaces it after a background merge. If edits conflict, the app keeps the draft and offers the latest saved version for review. Verify this with `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/checklist-concurrency.spec.ts` after building the web app.

### Triage acknowledgements while a ticket is open

Ticket drawers retain the background queue URL in history state. Match an in-flight decision against that background URL so opening a ticket does not discard its acknowledgement. Returning to Triage revalidates the queue; accepted decisions must not reappear as available actions. The Triage browser suite covers a held acknowledgement, closing the ticket, and changing the queue location.

Ticket drawers keep their canonical URL while editing. On standalone pages, Layout registers the drawer history guard before Astro ClientRouter so Back and Forward restore the existing drawer and queue rather than replacing the page. The guard only handles history entries owned by the currently mounted drawer. Home Assistant ingress retains its native navigation path. If Triage receives a decision acknowledgement while a ticket is open, its background route remains the comparison target; the saved status stays visible after closing the drawer.

Label removal confirmations render the count and each selected name as plain text in a bounded list. Markup in a stored label name must be visible as text and never create elements. Successful card-color changes refresh the board after acknowledgement; inactivity cues must revalidate without navigating away or clearing peer cues.

## First-time setup and browser storage

Confirm **Set up Meitheal** is offered on a new browser session. Finish or skip and check that the invitation disappears. **Settings → Run setup again** should reopen it even when the shared Settings request fails. Verify a second Home Assistant identity in the same browser can choose independent settings. A blocked browser storage write should leave the draft available and offer a Dashboard link. See [First-time setup](first-time-setup.md).

## Database readiness

`GET /api/health` reports HTTP 503 and `status: degraded` when the database is reachable but its startup integrity check failed. A successful connection alone does not establish healthy storage. Inspect `db_status` and `db_integrity` separately. Keep a copy of the database and its WAL together before recovery, and restore a verified backup in a disposable installation before replacing live data. `HEAD /api/health` remains a lightweight process/schema liveness check; its 200 response does not override degraded readiness.

MCP tool inputs resolve local OpenAPI component references with bounded expansion. Search uses native `q`, keeps `query` as an alias and remains task-scoped. Native operation responses must contain a valid JSON object without a rejection flag; HTTP204/205 are acknowledged empty success. A malformed or rejected completion response must produce a tool error, including completion by title. Human-only rule and framework settings mutations are not advertised as token tools. Use scoped disposable credentials when checking these paths.

## Application logging and optional Loki forwarding

The App's `log_level` and `log_categories` options (defaulting to `auth`,
`tasks`, `integrations`, `observability`, `ha`, `calendar`, `todo`, `api`,
`security`, and `search`) configure newly created
loggers, while `warn` and `error` events always bypass `log_categories`
filtering so operational failures are never dropped. Changing App options
requires a restart. An absent global option keeps the logger's own defaults.
`audit_enabled: false` disables audit events even when an individual logger
enables them; an individual logger can still opt out. Audit events are
independent of application-category filtering but follow the configured level.
The legacy `MEITHEAL_AUDIT_LOGS` environment option is used only when
`MEITHEAL_AUDIT_ENABLED` is absent.

Default credential/PII patterns and nested sensitive metadata keys are always
redacted before output. Caller patterns add protection. The retained
`log_redaction` option cannot disable this minimum protection. Stdout emits one
JSON event per line and remains the authoritative troubleshooting stream.
To verify email redaction in a disposable environment, use a synthetic address
with a plus tag. The address is redacted and surrounding punctuation remains visible.

An optional `loki_url` must be an HTTP(S) push endpoint without embedded
credentials. Both add-on manifests set `loki_url` to `""` with optional schema
`"str?"`. `meitheal-hub/run.sh` checks `bashio::config.has_value` for optional
`loki_url` and `license_key` and exports empty strings instead of `"null"` when
unset. The native sender does not follow redirects. It forwards the same
redacted lines under the five fixed low-cardinality labels (`addon`, `service`,
`env`, `level`, `domain`). It queues at most 200 waiting lines, sends batches
of 50, omits remote lines larger than 16 KiB, and uses a 250 ms flush delay
with a one-second request timeout. After a delivery failure, the sender applies
exponential backoff from 2 seconds to 60 seconds with a monotonic clock. Each
consecutive failure doubles the delay up to 60 seconds. The backoff resets
after a successful push or on the next enqueue after a trimmed `LOKI_URL`
change. Late responses or timeouts from a previous URL do not cause backoff or
warnings for the new URL. Overflow, invalid endpoints, non-success responses
and timeouts drop remote logs with a generic stderr warning at most once per
process per 60 seconds. Changing the trimmed `LOKI_URL` clears queued lines and
cancels any active backoff timer on the next enqueue. There are no retries,
durable queues or guaranteed shutdown drains. Stdout continues; remote loss
does not imply successful Loki ingestion. Check receiver ingestion separately
using synthetic data.

On startup failure, `apps/web/scripts/serve.mjs` writes a `web.startup_error`
JSON record to stderr and exits with code `1`. On a bind `error` event, it
writes a `web.listen_error` JSON record to stderr and exits with code `1`. On a
server `error` event after listening, it writes a `web.server_error` JSON
record to stderr and starts shutdown with exit code `1`. On `SIGTERM` or
`SIGINT`, `serve.mjs` writes a `web.stopping` JSON record synchronously to
stdout. It stops accepting new connections, signals active SSE streams to
close, closes idle sockets, and exits with code `0`. If connections remain
after 3 seconds, it closes all connections and exits before
`meitheal-hub/run.sh` sends `SIGKILL` at 5 seconds (`S6_SERVICES_GRACETIME` is
8 seconds in `meitheal-hub/Dockerfile`).

## Local image builds

From the repository root, run:

```sh
npm run build:image -- --tag localhost/meitheal:dev
```

The pnpm equivalent is `pnpm run build:image --tag localhost/meitheal:dev`.
Both use the add-on Dockerfile and repository context, and forward extra
arguments to `podman build`. This builds an image without publishing or replacing
a running App. If the host provides `meitheal-build`, it selects that host's
guarded build store; failure stops the command without trying another store.
Without that launcher, normal Podman configuration applies. Keep existing
container lifecycle commands on the store where those containers were created.

The performance checker has a separate temporary server. It waits for that
server to close on both passing and failing measurements and uses SIGKILL after
two seconds if SIGTERM does not close it. A printed result is complete only
when the command exits; failures retain a nonzero status. Its version/integrity
health check, five warmups, 100 validated task writes and existing budgets are
unchanged by this build-entry command.

MCP completion acknowledgements require the expected task ID or exact ticket key and a completed native status. A JSON object alone does not prove completion. Empty acknowledgements remain valid for native operations such as deletion that deliberately return204/205; they do not fabricate a completed task result.

### Help and support

Use the GitHub links in **Settings → App & Companion → Help & Support** for new
reports and questions. Earlier local reports stay in the installation database.
If the existing local API returns 503, check connectivity to Home Assistant
Core and current account availability before checking storage. A 403 indicates
that the account lacks the role for that operation.
[Feedback and support](feedback-and-support.md).

Household task lists, task exports, Routine cleanup, Calendar and Todo matching, and due-date reminders operate on Household records. Today separately links authorized due work from named Boards. Named Board task and Routine endpoints check current grants, and their ticket links open the owning Board.

### Board access storage

Schema 21 records ownership for Areas, Projects, Goals and Pillars. It adds named Board grants, personal sidebar preferences and shares pinned to the Area and its receiving Board. Existing planning records stay in Household. A shared Goal shows the Goal title and counts for eligible Projects. A missing or mismatched grant revision hides all shared Goal data. Home Assistant App backups omit the revision marker. Recover governed access only through the [independently current operator checkpoint](home-assistant-backup-and-restore.md#recover-governed-access-from-a-current-operator-checkpoint). Neither Board ownership nor an existing epochless database establishes current authority.

On an unconfigured installation, inherited feature defaults require an empty policy scope and a valid enrolled epoch and independently current matching marker. Run `pnpm --filter @meitheal/tests test e2e/organization-access-policy.spec.ts` to verify that unverified or mismatched continuity keeps the scope locked, including an existing epochless database. First installation must enroll its initial matching revision before inherited defaults become available.

### Named Board access

Use [Named Boards](./named-boards.md) to verify owner, member, viewer and send-only journeys after a schema upgrade. Exercise an active Home Assistant administrator outside the Board as well as a member with completion and deletion denied. Use [Home Assistant backups and restore](./home-assistant-backup-and-restore.md) for revision mismatches and App restore. Confirm that an interrupted live revision publication recovers and that a restored revision remains closed pending verified recovery.

### Board organization and Routine verification

After building the App, run `MEITHEAL_TEST_BROWSER=1 pnpm --filter @meitheal/tests test e2e/board-organizer.spec.ts e2e/named-board-authority.spec.ts`. Use disposable Home Assistant ingress for the complete browser journey.

1. Open a named Board, create a Area and Project, then create a task in that Project. Use **File task** to change placement within the Board and verify the ticket key and column survive.
2. Give Board and Area personal display names in **Settings → Navigation & Shortcuts → Labels**. Verify navigation, headings and search in the same account and language. Open a second account to check its own terms and repeat the saved links.
3. In **Tasks & Boards → Organization features**, exercise Everyone, Selected people and Nobody for the ten available modules. Verify the selected account’s page and API access. Board membership still governs the work on each named Board. See [Settings troubleshooting](settings-troubleshooting.md#choose-who-can-use-organization-features) for the choices and legacy-switch conflicts.
4. Offer **Home Assistant Area** to a test account. Set and clear a task’s physical location and confirm its Board, Area and Project placement stays intact.
5. Open `/planning#spaces`, an existing `/areas/{id}` bookmark and an existing `/projects/{id}` bookmark. Check the canonical Boards destinations, supported section fragments and ingress prefixes.
6. From an active named Project’s settings, submit **New Routine** through the browser. Verify the saved template and its first completed ticket retain that Project and Area. Check the Routine in both its library and Today, mark it done once and verify the same occurrence is shown as Done. A viewer can read the row and a completion-denied member cannot mark it done.
7. Close the Project and verify a new occurrence cannot be created. Retry a previously completed period with current Board permissions and confirm it returns the original ticket. Revoke Board access or change the signed-in account and confirm the Routine list clears after revalidation. Reconnect and refresh after a failed check-in before retrying.

### Historical predecessor: Board deletion and paused Household recovery (schema 25)

This section records the pre-26 migration and its compatibility checks. For the current schema-26 model, use [Boards, Areas and Projects](named-boards.md): every Board, including the editable example, uses the same work engine, lifecycle and configured audience. Its historical identifier only preserves existing storage and ticket identities. Do not use the predecessor distinction to configure new work.

Schema 25 retains the reserved Household identity and MTH ticket counter while allowing an active/retired lifecycle. It replaces the Household state guard and installs storage guards that reject writes to retired Household tasks, Areas, Projects, Goals, templates, workflow lanes, drafts, pins, reactions, comments and mention receipts, Home Assistant locations, Calendar/Todo confirmation links and shared Pillars/Principles. Personal Pillars remain available. The migration and web startup share the same transaction and validation; startup does not reseed or repair retired Household work. Activity, mentions, reminders and inactivity views exclude retired Household work. Shared Goal reads and the Routine library continue to show authorized work from active named Boards.

Run `pnpm --filter @meitheal/web perf:budget` against a fresh production build. The [checked-in budget](../../apps/web/scripts/perf-budget-baseline.json) sets the aggregate, common and optional workspace asset limits. Existing custom `clientBytesMax` settings continue to limit the aggregate. The separate common-assets allowance is configured with `commonClientBytesMax`. The benchmark starts the official `scripts/serve.mjs` wrapper and gets the local fixture operator’s Board session to measure complete authorized task-create responses. The physical Green benchmark has its own limits. See [the workspace decision](../decisions/0025-board-workspace-lifecycle.md) and [the continuity decision](../decisions/0026-board-continuity-enrollment.md) for the measured allowances.

In a disposable database, run `tests/e2e/board-lifecycle.spec.ts`. Delete populated and empty named Boards, verify owners can restore them, and confirm a member, deletion-blocked child and agent cannot delete them. Delete Household as the verified browser administrator. Confirm named Boards remain usable, global shared counts disappear, legacy capture returns the explicit paused message, and calendar/Todo import and write-back create no changes. Restart and verify Household stays deleted, then restore it and compare exact task IDs, ticket numbers, planning relationships, draft receipts and sync identifiers. Require `PRAGMA integrity_check` and `PRAGMA foreign_key_check` after restart and recovery.

Use Supervisor App backups with the separately retained [current operator checkpoint](./home-assistant-backup-and-restore.md#recover-governed-access-from-a-current-operator-checkpoint) for governed recovery. Refresh that checkpoint after every committed grant or Board lifecycle change. A cold backup includes the committed Board grant marker and excludes the pending publication journal. Verify a clean stop and an empty pending journal before backing up. A missing or mismatched restored revision keeps governed reads, writes and delivery locked. Retain the exact predecessor App and its matching cold backup. A live marker publication interruption can finish only from its exact committed pending marker.

### Board navigation and recovery controls

Verify `planning-navigation.spec.ts`, `board-project-pagination.spec.ts`, `board-lifecycle-ux.spec.ts` and `board-organizer.spec.ts` against a fresh build. Area arrow keys must select only local panels; the separate Tasks link opens the scoped Kanban. Check Settings at 320 and 375 pixels with default and long personal labels. For Project pagination, hold a real request, fail the next page, retry the same cursor and preserve loaded choices. Confirm loading/error announcements, current-pager focus handoff, no duplicate request and no focus theft after leaving the pager. A successful empty retry returns keyboard focus to its existing disclosure button. A 401, 403, 404 or actual membership revocation must clear named shortcuts.

On direct navigation, Goals and Routines retain their context through Astro navigation without replacing the document after a successful swap. Legacy Board-section fragments are canonicalized only on the actual Board page. Behind Home Assistant ingress, keep the existing full-page navigation behavior and scoped links.

Delete Board must use the danger confirmation with initial Cancel focus. Native keyboard cancellation must send no lifecycle mutation and return focus to its trigger. While that dialog is open, go offline and revoke a real test owner in a separate session. Require immediate private-dialog removal, no resumed write from its retained old button, preserved public recovery focus, and a fresh working confirmation after revalidation. Retire two disposable Boards and identify each restore action by its Board name. Verify personalized and Irish Area creation labels, and an account without Areas must retain Unfiled Projects without instructions to create an unavailable Area.

### Access rules cannot be verified after restore

Recovery lock is different from a deleted Household Board. Missing, invalid or mismatched marker state, or an existing epochless database, must block governed reads, writes and delivery while content-free health diagnostics remain available. Do not use ordinary Restore Board controls to resolve this lock. Keep the App stopped for the final current-custody check, archive restore and marker publication. Use the [backup and continuity runbook](./home-assistant-backup-and-restore.md) and preserve the failed state.

For a genuinely new database, verify initial enrollment completes in the migrator and survives a separate server process and restart. For an already enrolled installation, verify its current epoch remains compatible. For a never-enrolled legacy upgrade, require the one-shot offline current-checkpoint procedure; the identical historical data without that external proof must stay locked. Rehearse missing-marker and stale-epoch snapshots against Household API reads/writes/counts/exports, agent/MCP paths and cached background delivery. Do not start an older binary that cannot enforce later restrictions.

The public runtime database client guards direct services and timers as well as repositories. Verify `continuity-public-client.spec.ts` for task-time writes, Pomodoro callbacks and valid grant/lifecycle transitions. Content-free health remains available during lock. Grocy must stop polling and retries, refuse a newly dispatched cached task and withhold late confirmations when current Household authority is lost; concurrent calls to one active adapter coalesce. Verify `grocy-continuity.spec.ts` and the existing adapter/bridge controls. A SQLite download must stop before publication if its admitted revision changes during backup, and abort remaining reads if it changes after headers. Verify `continuity-sqlite-export.spec.ts`, retaining cancellation, temp-file cleanup and one-download-at-a-time checks. Do not describe a stream aborted after headers as an HTTP 503 response.

## Ordinary Board workspace checks

Use the same journey on a renamed example Board and a newly created Board. Verify the Board remains selected across all four task views, Today, planning, progress and capture. Check a Project without an Area and a Project under a private Area. A Project's parent Area policy still applies when the task has no direct Area field.

With a remembered Household Area and an unavailable Area list, Kanban must keep the unfiltered cards hidden while waiting for verification. When **Retry** succeeds, the active Area appears in the URL and only its cards are shown. An Area or Project in the original URL takes precedence over the remembered Area.

An explicit Board bookmark with both a Project and its Area opens normally. A mismatched Area and Project return the standard unavailable response. Verify both on Household and on a named Board. The `from` query parameter tracks the previous Area for navigation.

Restart through the actual runtime startup path, including runtime table/trigger validation. Migration-only read checks are a separate gate. Schema26 expects the exact version-aware trigger definitions and must preserve Board IDs, revisions and existing tasks. Do not replace a failed definition or publish a journal from database contents to make startup pass.

Review integrations in Board settings. A denied or retired destination pauses its job. Never retarget it to another Board as a repair. Changing a global provider profile requires management of every affected Board. Verify an old in-flight request cannot send or commit after the binding generation changes.

On a disposable Board with a calendar destination, use a Board owner account without administrator rights. Try to replace the calendar with a built-in overdue action. Confirm that Meitheal refuses the change and keeps the original destination, service grant and revisions. Verify that the owner can still create a separate built-in action.

Retire a disposable Board with a Calendar destination. Check that a different administrator without access cannot change the profile. As the owner, change the selected calendars, restore the Board and check that its destination stays disabled. Review the destination before you enable it again.

Startup no longer deletes tasks by matching recursive ticket prefixes in their titles. Provider import normalization remains in the scoped command path. Review existing duplicates and repair them through ordinary authorized task commands.

Native Home Assistant integration setup binds a credential to an explicit Board. Only unambiguous current server credential metadata can migrate an older entry. Private work stays out of global HA entities and logbook. Human calls use the official current-user Supervisor ingress path and retain the configured credential as a separate ceiling; an absent or invalid user proof cannot fall back to a broader credential. Verify this in the native Supervisor tier before acceptance.

## Check checklist conversion

On a disposable Board, give a parent two steps with the same text and different step IDs. Reverse their order in another session. Converting against the old order must leave both steps in place with no child. Load the latest checklist, select one step and confirm that exactly its ID disappears. Drop the reply and retry the unchanged request. Verify a single child under the same parent.

The browser sends the parent ID, a request key and the original checklist with a zero-based position to the task creation route. Both writes use the same Board transaction. A conflict calls for a fresh read of the parent. Keep checklist contents and request keys out of logs. Run the checklist conversion, task experience and Board viewer browser cases after building the web app.

### Comment controls after reconnect

Open a disposable task as an editor. Insert an emoji into selected text. Confirm the comment stays in the field and the task reaction count stays the same. Reconnect with the same account. If comments cannot load, check the connection and use the retry control in Comments. Send becomes available after a successful refresh. Check for an existing post before resending an interrupted draft. Verify that a read-only account cannot post.

### Task details and scheduling

Open a ticket from a Board and from its direct link. Scroll to Comments. On a wide screen, the saved title should replace the timestamps without moving Close or Mark as Done. Scroll back and check the timestamps. At a width of 320 pixels, check that a key such as `MTH-12345` stays fully visible before and after scrolling. Check all six toolbar buttons with touch input. Switch tickets and verify that the previous title clears even if the next ticket is unavailable.

Open a Shopping List on a phone. Scroll to Comments and check that Close stays on screen. Under Scheduling, expand **Event details** to add a start, end or location. The section opens automatically on an event or a task with saved event information. Expanding it does not push an event to a calendar. Due and Plan time retain their usual eligibility rules.

In a blank Description, select the writing area to show formatting controls. Use the Visual, Markdown and Preview tabs to change modes. If Preview is empty, choose Visual or Markdown to start typing.

### Check repeat dates and recovery

On a disposable Board, give an Event a start and a different deadline. Check that the weekly preset follows the start. In a 320-pixel view choose **Custom**, then **After** and two occurrences. Verify that every control fits and that **Done** remains reachable in landscape. Save and resume a last-Monday draft with **Completion date** selected. Check the choice again after publication. Reject an edit in the test fixture and confirm that the previous rule returns. A Routine and an imported series should each identify where to change the schedule.

### Calendar link recovery

Use a disposable appointment on an approved writable calendar. In [Task Details](calendar-shell-guide.md#link-a-saved-appointment), confirm one creation, a title change and a date change. Refresh the provider and verify that the same appointment changed. Restart the App and reopen the review. Compare a competing edit before applying it. Confirm that disconnect leaves the provider event and that remote deletion leaves the task. A missing event in a partial read must leave imported work intact.

If an operation is unconfirmed, check access, the original calendar, its attribution and the approved destination. Do not clear the local claim to retry. Check provider support for event IDs and individual actions in Home Assistant. For CalDAV, check collection privileges and strong entity tags. The App refuses edits when the resource is ambiguous or has become an invitation or a different series. Resolve those changes in the original calendar. Never copy credentials, calendar contents or ingress URLs into a support report.
