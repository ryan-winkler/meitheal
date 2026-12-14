---
type: "Guide"
title: "Today Shell Guide"
description: "Understand the Today view and its task controls."
---

# Today Shell Guide

## Today overview

Today starts with the date, task counts and quick capture. The date follows the selected language and household timezone. The completion indicator exposes its value to assistive technology.

The active streak and XP earned today appear when the Achievements feature is available to your account. Achievement streaks and daily XP use UTC days.

The shared navigation provides:

- a sticky `UnifiedBar`
- hash-linked Today sections
- SearchHub launch from the shell
- the shared new-task modal from the shell
- the existing clear-done action kept in the bar action cluster

The Today shell sections are:

- `#today-overview`
- `#today-focus`
- `#today-triage`
- `#today-work`
- `#today-habits`
- `#today-flow`

These anchors stay on the same route, which keeps the page ingress-safe in Home Assistant and companion-safe when reopened from the webview.

## Common Jobs

### See what is happening now

1. In **Today → Overview**, open **Right now**. The strip uses the [household calendar](calendar-shell-guide.md) for the current Board. It checks today’s appointments and planned work in the household timezone each minute while open. A deadline alone does not reserve time.
2. **Now** shows overlapping events, including all-day appointments. **Next** shows the next start today, including ties. Each group shows up to three events. Unassigned events appear under **Shared**. An empty line means no matching event was found. Other calendars may be unavailable or waiting for their next sync.
3. Choose **Show names and titles** for details on this screen. The strip starts with anonymous time blocks. Closing the strip or hiding the tab clears the choice. This only changes the strip. The rest of Today still contains personal information.
4. For a shared screen choose **Discreet wall display**. This separate view refreshes each minute. It receives anonymous labels and time blocks without names, event titles, locations, presence or links to the rest of Today. It still uses your signed-in account. Use a device with restricted navigation if others have physical access.

A current Home Assistant administrator using ingress can choose **Show Home or Away** after turning on names. Only people visible on the household calendar with matching Home Assistant user IDs qualify, up to 24 per request. **Unknown** includes a missing person link, named zone, conflicting states or unavailable Core response. No location, tracker details or zone names are shown or saved. Standalone calendars work without Home Assistant.

**If the strip is unavailable**, check that you can read the entire Board. Review hidden people and keywords in the household calendar and confirm calendar approvals and the latest sync. If access changes while the strip is open, it clears the previous result. Refresh Today after you regain access.

### Jump to the part of Today you need

1. Open `Today`.
2. Use the shell links to jump between Overview, Focus, Triage, Work, Habits, and Flow. The bar marks the linked section as current during the jump and until you scroll past it.
3. Use the title switcher on smaller screens when some links collapse.

### Capture work without leaving Today

1. Choose **New Task** or use your configured shortcut (N by default). This opens your preferred editor. The full form lets you choose **Task**, **Shopping**, **Checklist** or **Event**. The title receives focus. Tab and Shift+Tab stay inside the dialog. Escape returns focus to the control that opened it.
2. To add a task directly, type in the **Overview** field and press Enter. The task goes to the Board and any Area or Project selected on Today. You can start typing the next task while the first one saves. Wait for **Add** to become available before submitting the next task.
3. Add a date or shopping list when needed, such as “call dentist tomorrow” or “shopping: milk, eggs”. Events scheduled for today (including ongoing multi-day events) appear alongside Today's due work even when no separate due date is set.
4. Stay on the same route so the current Today context is preserved.

When a saved offline task syncs, Today updates the list and counts in place. You can keep typing your next task without reloading the page.

`Smart Task Parsing` in Settings controls natural-language dates, priorities, `#labels` and `@assignees` in Today’s and the Dashboard’s inline quick-add. Today’s default due date is the current day in the household timezone from Settings, not in UTC. With it off, these tokens stay in the ordinary task title and the preview shows the existing default due date of Today. Turning it on restores extraction in both the preview and the submitted task.

### Triage overdue work without losing the daily view

1. Jump to `Triage`.
2. Review carried-forward tasks first.
3. Move back to `Work` or `Focus` with the shell tabs instead of reloading another route.

### Evening Review

If access pauses partway through an offline sync, Today shows the tasks already saved after you verify access again. Your next draft stays in the editor. **Snooze All** uses the tasks still open when you choose it. A completed task stays complete even when an earlier refresh finishes later.

### Review due work across Boards

When you sign in through Home Assistant, **Work → Due on other Boards** lists open tasks due today or earlier on active named Boards you can access. Today uses the household timezone from Settings and shows the earliest due dates first. Open a task to work in its Board with the permissions you have there. The list shows up to 30 task links and offers **Open Boards** when more are available.

### Plan time for a task

1. Use the clock button **Plan time** on a Today task or open the same action in Task Details. You need permission to edit the task. The first suggestion uses the saved estimate or 30 minutes.
2. Set the start and duration in the household timezone. Choose **Check for overlaps**. The preview checks other visible work on this Board and the Home Assistant calendars available to you. Review any conflicts and check the coverage before you save. If calendars are unavailable, you can retry or choose **Save without a full check**.
3. Open **Plan time** again to move the block or choose **Clear time**. If the task changed while you were planning, **Reload task** lets you compare the saved plan with your proposed time.

The plan is visible to people who can read the task. The calendar check stays private. Saving a block leaves the deadline, estimate and Home Assistant calendars unchanged.

A task planned for Tuesday and due on Friday appears on both days. On Tuesday, look in **Work → Planned work**. A promoted, overdue or due task shows its plan on the existing row. A block that ends exactly at midnight ends on the previous day. **Unscheduled** lists work without a deadline or a valid plan.

**Snooze** changes the deadline. An open task with time reserved for today can stay in **Planned work**. Snoozing a completed row removes it from the list and updates the section count. If you complete the task while Today refreshes, the new deadline stays saved and Today removes the old row. If no tasks are due, the list shows its empty state.

### Read the daily counters

**Due Today** and **Carried Fwd** reflect their respective sections. **Remaining** counts each task once across these sections, **Promoted** and **Planned work**. **Completed** counts tasks in this view marked Complete and last updated on the current date in the household timezone. Open **Pinned tasks** from the sidebar to see your personal pins.

Task rows label their current status. Custom statuses keep their stored value after a save or reload. Completed project tasks keep a struck-through title and a readable **Done** badge across light and dark themes.

Today refreshes the counters and progress bar after confirmed task changes and every 30 seconds. In Knight Rider, expand **Completed today** to see up to 20 recent completions. Select a completed row anywhere on the row to open Details. To keep Today open, open the completed task link in a new tab. Reopen a task from Details to return it to the Today lists it qualifies for, even if newer completions have pushed it out of the preview. If the task was already in the Focus Stack, its card returns with the current deadline when the saved date is due today or overdue. This applies to shared favorites too. A rescheduled task returns to the lists that match its saved date. **Archive completed** applies to every completion counted for the displayed household day. Reload the page to refresh the task rows after an external change.

If Today reports that it could not refresh after reopening a task, reload Today to see the saved status and deadline. If the expanded Unscheduled list cannot refresh, it keeps the current rows and offers **Retry**.

Today uses one request time for its household day, Focus deadlines and overdue styling. A refresh that crosses midnight keeps these values consistent until the next request.

### Update several tasks

Turn on multi-select in **Focus**, select the task checkboxes, then choose **Complete**, **Snooze** or **Delete**. If only some changes are confirmed, Today refreshes the task rows and counters and keeps the remaining tasks selected. Check those tasks before retrying. If Today cannot confirm any of the changes, the current selection stays available for review.

The Dashboard **Focus Queue** and **Favorites** refresh after you save a task’s status in Details. Closed work leaves these lists, and the next eligible task can fill the open slot.

### Browse a large unscheduled queue

The collapsed queue counts tasks without loading their full rows. The counts and visible Today sections use the same database snapshot.

1. In **Work**, select the **Unscheduled** heading or focus it and press Enter. Today shows the full queue count and loads up to 50 task rows. A task created by a Home Assistant automation without a due date appears here.
2. Use **Next** and **Previous** to reach the rest of the queue. Keyboard focus moves to the matching range above the rows. During a status refresh, keyboard focus stays on the current task control or pager link while it remains available. In **Focus**, search the full queue or use **Filter by status**, **Filter by priority**, **Filter by RICE score**, and **Sort tasks**. Reload keeps the open page and filters.
3. To change a card's manual board position, open the board in **Tasks**. Unscheduled pages use the selected sort order.
4. If a page fails to load, use **Retry** in the section. The last loaded page stays visible while you retry.

## Troubleshooting

### Today cannot confirm a save

Check the selected Board for the task before trying again. Today keeps the current text in the field. If you have already started typing a second task, the earlier reply leaves that text in place.

To check the workflow on a disposable installation, open Today from a Project on a named Board. Submit one task, type a second title during the save and press Enter again. Confirm only the first task appears in the Project and the second title stays ready to edit. Repeat from an Area. The browser checks in `today-capture.spec.ts` also cover incomplete replies and a remapped shortcut.

### Today says tasks are unavailable

Select **Retry** in Overview or Work. Focus and Triage link to Work. Retry reloads the same Board, section and filters. A failed read hides the task totals, progress, lists and **Archive completed**. You can still use Quick add and open other views. If access has changed, select a Board you can open. If the problem persists, check the App log for `api.today.error`.

### The Today tabs do not move the page

1. Confirm the URL hash changes to one of the Today shell anchors.
2. Refresh once to rule out a stale client boot.
3. If the hash changes but the page does not move, capture the browser console for the shell logger output.

### Clicking a task does not open task detail

1. Confirm the task detail overlay exists in the DOM.
2. Try a second click after the page is fully loaded; the shared detail modal may still be booting.
3. If it still fails, capture any `[Meitheal][tasks/detail-handoff]` warnings from the browser console.

### Counters are slow to reflect a change

Wait for the next 30-second refresh or reload Today. If the counts stay stale, check the browser's Network panel for `GET /api/tasks/today-counts`. An HTTP 503 means the counts are temporarily unavailable. Today keeps the last values and retries on the next interval.

If the household date or timezone has changed, select **Refresh Today** to load the new completion list and counts. An archive attempt from the earlier view leaves tasks in place.
