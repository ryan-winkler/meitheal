---
type: "Guide"
title: "Calendar Shell Guide"
description: "Understand the calendar view and its controls."
---

# Calendar Shell Guide

## What Changed

Calendar opens within **Tasks** at `/tasks?view=calendar`. Older `/calendar` and `/tasks#calendar` bookmarks still open that view and keep their query parameters. The **Task views** navigation marks the current view and links to Kanban, Table, Calendar and Timeline. Use Tab to reach each link and Enter to open it with the current filters. The bottom navigation highlights Calendar on mobile.

A saved Calendar shortcut with all task kinds is marked current only when Calendar is showing all kinds. A shortcut for Shopping or another subset uses the corresponding kind filter to determine its current state.

## Common Jobs

Select **Household** to [plan by person or print the household schedule](household-calendar.md). Use **Agenda** on a phone, **Three days** for a short plan or **Countdown** to see how long until the next event.

### Read and edit Event dates

**All day** includes the end date. For a trip from 28 to 30 March, enter 30 March as **End**. Home Assistant and CalDAV use 31 March as the first day after the event. Meitheal converts this date once at each boundary. An all-day event without an end covers one day. A timed event that ends at midnight stops before the next day begins.

Task Details shows times with an explicit offset in your device time zone. Editing one date preserves the other date’s original offset and precision. A time without an offset or a named zone follows the household time zone. Calendar and Plan time use household dates. Check the note under **Event Schedule** when you travel.

An imported timed event can have a start without an end. For a new timed task or Event sent to Home Assistant, set **End** to specify the duration. Otherwise, export reserves one hour. If a floating time falls in a missing or repeated hour when the clocks change, choose an unambiguous time before sending. Direct CalDAV imports use a supported duration when the provider supplies one. Check the sync status for incomplete imports.

Find the meeting place in **Location**. If you change it on the ticket, subsequent imports keep your edit. For a shared calendar, review **Include task details** before sending.

### Check the next Routine date

Open **Routine preview** above the calendar. The list shows the next date for each visible Routine on this Board, starting from today in the household timezone. Browsing another month does not move the check-in period. Select a ticket such as **MTH-4** to open its details. Close the inspector to return to the list.

The preview follows Area, Project, assignee, title and Routine type filters. Task status and priority filters apply to generated tasks on the grid. A disabled Routine feature, a restricted placement or an inactive Project can hide a Routine. The preview stays hidden when no rows match.

Opening or refreshing Calendar does not create tasks, mark a Routine complete or send reminders. Only existing tasks count toward the calendar totals. See [Routine check-ins](routine-scheduling-and-recurrence.md) for period and end rules.

### Move around the month without losing the shell context

1. Use **Previous month**, **Next month** or **Today** above the grid.
2. Filter by title, task type, status, priority, label, area, or custom rules above the month. **Overdue** shows open tasks past their due date and skips deferred work. On phones, select **Filters** to open these controls, then **Filter** to edit custom rules. **Active** shows that filters still apply when the controls are closed. **Promoted cards only** narrows the task results to work moved to the top of a Kanban lane.
3. Open any day in the displayed month to review matching due tasks and local Events that start that day. The number beside the calendar icon counts local Event starts and saved calendar occurrences for that day. The month totals each saved calendar occurrence once, even if it appears on several days. The day drawer lists saved and live events in its connected section using Meitheal’s household timezone. All-day events stay on their calendar dates. Household members can see the configured feed in Calendar. Administrators manage the sources in Settings. Tasks and local Events come from the Household Board. Open a named Board to see its tickets. Turn off **Events** in the type filters to hide local Events and connected event previews and counts.
4. The month controls keep the active filters. Use **Clear All** to start over. Its accessible name is **Clear all active filters**.

On phones, the month grid updates the inline agenda when you tap a date. Open **Filters** to focus the text search, and press Escape inside the controls to return to the filter button. Its **Filters Active** label stays visible to assistive technology while filters apply. On wider screens, the day drawer loads the agenda when you open a date.

### Plan a day on the schedule

Day groups timed Tasks by due time and Events by start time using the Household timezone, including early and late hours. Items in the same hour stack in separate rows. Date-only items appear above the hourly schedule. Saved connected Events open their linked tasks. Live feed occurrences can be read in place. If one source is unavailable, the schedule shows available entries and identifies the failed source.

Use **Add Task** or **Add Event** above the schedule. Both use the displayed date after you swipe or use the day controls. In the compact Month view, **Add Task** uses the date selected in the agenda.

### Check who can see live events

Calendar and Today use the Board open on the page. A member can see live events only with access to the whole Board, including its Areas and Projects. A source must be enabled for import or two-way sync, with one active destination on that Board that permits reading tasks. A calendar that appears in the administrator’s setup list still needs this approval. A local operator on a standalone installation can use the same feed when connected to Home Assistant. Without that connection, saved tasks and imported Events remain available under their usual Board permissions.

**Plan time** checks busy intervals for an administrator with the same access. When you ask for help with a task, Home Assistant Assist can receive busy times from up to three approved calendars. The App excludes calendar titles, notes, locations and identifiers from this context. It omits even the busy times from the external clipboard fallback. The task’s own title and description are still part of the task prompt. Check those fields before copying a prompt for an imported Event.

### Reserve time for a task

Open Task Details for an open task you can edit. Events and deferred tasks do not offer planning. Choose **Plan time** for a new block or **Move time** to change an existing one. Enter the start in household time and a duration of 1 to 1,440 whole minutes.

Select **Check for overlaps**. If the time occurs twice, choose the UTC offset when prompted and check again. If the clock skips that time, choose a different start and check again. Meitheal checks other visible task blocks on this Board. A current administrator or standalone operator who can see the entire Board can also check up to five calendars in total. Each approved Home Assistant calendar or CalDAV collection counts once. Direct CalDAV checks work without Home Assistant, including when you select **Manual only**. They do not import tasks or start a sync. Results show busy times without event names, locations or notes. Identical calendar intervals appear once even if two providers return them. An all-day entry is a reminder. A timed entry ending at your start does not overlap.

- With a full check, use **Save time** for an open slot. If times overlap, change the proposal or choose **Save anyway**.
- With a partial check, review any known overlaps and retry or choose **Save without a full check**. This option takes precedence even if times overlap. Limited access, a calendar timeout, an unreadable event time, more than five calendars, or more than 25 entries in either results list can limit the check. For CalDAV, also check the saved credentials, approved collections and unsupported repeats. Treat missing times in a partial result as unknown.
- If the check fails, retry before saving. Check again if the schedule or household timezone changes. When you save, Meitheal checks approved calendars again, then compares local overlaps inside the save transaction. If availability or coverage changed, review the new check before saving. External calendars can still change after the last read.
- After a stale or unconfirmed save, use **Reload task** when offered. Compare the saved plan with your proposal and check again if you still need to save. If the task is unavailable, close the dialog and check whether it remains open, accessible and editable.

A task can have one block. On each day the block overlaps, the day drawer shows the planned hours and the task’s due date, if set. On a separate deadline day, the drawer shows the task without the planned hours. Both can fall on the same day without counting the task twice. A block crossing midnight appears on both days unless it ends exactly at midnight. To remove it, choose **Move time** and **Clear time**. Anyone who can read the task can see its planned hours. Closing or deferring the task hides the block and removes it from overlap checks. Planning does not reserve a slot in Home Assistant or CalDAV.

### Open a day drawer and create follow-up work

1. Select a day in the month grid using a pointer, Enter or Space. The drawer focuses **Close**. Press Escape to return to the selected day.
2. Review **Scheduled items** and **Connected Calendar Events**. Local Event rows show their start time or **All day**. **Add Event** starts with the selected date. Editing the Start time saves a timed Event, including when you select midnight. Close the newly created task’s Details to return keyboard focus to the selected day. Task rows show the shared status label and icon. Connected timed events that span midnight show their original start date on days when they continue. Saved Home Assistant and CalDAV events open their linked task and remain available if the live source is unavailable. Multiple starts from a recurring event can appear on the same day. Archived tasks are hidden. Without task filters, the agenda also shows completed tasks that are absent from the month count.
3. When more than 100 tasks and local events match a day, use **Load more items** in the agenda. Changing a task’s status from Details refreshes the month counts under the current filters.
4. Use **Add Task** to open the shared form with the selected due date, or **Add Event** to start an Event on that date. A newly created Event appears on its start day even with no calendar connection.

Assistive technology announces the visible day number first, followed by the month and year and the task count when a badge is shown. The current date is identified as today. Weekend headings and the current date remain distinct in light and dark themes. On narrow touch screens, the month grid uses more of the screen width so neighboring days have separate tap targets.

An older linked event keeps its saved final day when its confirmation has a provider start but no usable end.

### Switch to another task view without dropping filters

1. Apply the filters you want on Calendar.
2. Choose **Table** or **Kanban** from the Tasks view tabs.
3. Confirm the selected filters remain in the URL after the view changes.

### Import a calendar with or without Home Assistant

To create, edit or replace a calendar destination, use an administrator account or the local standalone operator and make sure you can manage every affected Board. This also applies when you replace the calendar with a built-in action.

1. Open **Settings → Connected Services → Calendar Sync → External Calendar (CalDAV)**. Enter the HTTPS address of the collection list, the username and an app password. Choose **Test Connection**, then **Save Calendar Settings**. A saved profile by itself imports nothing.
2. As an administrator, open the destination Board and approve **CalDAV** under its integration destinations. Check the Area, Project and allowed task actions. The service needs permission to read, create and edit the imported tasks.
3. Return to **Calendar Sync** for that Board. Under **External Calendar (CalDAV)**, find the destination and select **Choose collections**. Check only the calendars you want people on that Board to see. Review the import frequency and choose **Import selected calendars**.
4. Use **Sync now** beside a source for one import. The button below the settings runs all registered inbound sources on this Board. Check each source for the last successful import, the number of tasks saved and any incomplete result.

**Manual only** waits for **Sync now**, even after restart. A scheduled import runs when registered and then at the selected interval. **Pause imports** stops this destination. To resume, choose collections and frequency again. Previously imported tasks stay on the Board. A new collection stays excluded until you select it.

After upgrading from a version that used one CalDAV profile for every collection, choose collections explicitly for each approved destination. Saving the same server address, username and password keeps the selected collections and running imports. Changing any of these values pauses imports. Choose collections again if you change the Board destination or replace a password that Meitheal can no longer read. Check the server address and account before choosing collections again.

The profile is shared across Boards. You need management access for each affected Board, including permission to restore a retired Board. After a profile change, restoring a retired Board leaves its CalDAV destination disabled. Review and enable the destination before selecting its collections.

Home Assistant calendar selection is separate. Enable each desired calendar and choose its direction. Save the settings and verify the registered sources for the current Board. A selected entity also needs an approved Board destination. Changing Home Assistant selections leaves direct CalDAV imports alone.

**Save** applies Home Assistant changes even if the CalDAV profile is incomplete. Finish the profile and save again when ready. Changes made while a save is in progress stay in the form. Review them before you save again.

If the source list is unavailable, choose **Check status again**. This only reads status. It does not repeat a save or start an import. You can still save a CalDAV profile while the list is unavailable. When the list returns, check the selected collections and frequency. If a saved import did not start, you can still choose **Pause imports**. Disabling one destination keeps your draft choices for other unchanged destinations.

Up to ten Home Assistant destinations can run at once across all Boards. If **Settings** reports paused imports or refuses a new selection, disable an unused destination and save again. When a save fails, the previous selection remains active. Check the registered sources on the affected Board. An older client can resume a selected source with the saved direction, interval and privacy settings. To change them, use **Settings**.

## Troubleshooting

### A calendar selection will not save

Home Assistant supports ten active calendar destinations across all Boards. One calendar approved on two Boards uses two places. If a selection exceeds the limit, the saved settings stay in effect. Remove an unused destination or deselect a calendar, then save again.

For CalDAV, select each collection once. If some calendars are missing, check that the server lists stable collection paths without query strings or fragments. You can still select other calendars from the same account. Whole-Board imports remain available when Groups or Projects are off.

### Calendar sync reports incomplete work or stops retrying

If you change a schedule during an import, Meitheal waits for the current request to finish before starting the new schedule. Switching to **Manual only** cancels the queued start. When you upgrade, an older Home Assistant interval shorter than one minute runs once a minute. An explicit zero remains manual.

A new CalDAV collection with an unsupported address does not interrupt other imports. If a selected collection disappears or its address changes, review the selection and approve its current path.

Open **Settings → Connected Services → Calendar Sync** and check the selected entity and its last sync error. A failed event import or stale-event reconciliation keeps the entity in an error state. Manual sync returns an incomplete result (HTTP 502), including counts for imports already saved; those saved tasks remain available.

Clearing all selected Home Assistant calendars also stops the App from picking up an older saved calendar after a restart. Choose a current source to resume its sync.

Repair the reported Home Assistant or database problem, then use **Sync now** to retry. Manual sync resets that entity's failure backoff and clears its error only after a successful attempt. Background sync pauses after five consecutive failed attempts; each attempt counts once, even when several events fail. A concurrent or export-only sync is skipped rather than reported as a completed import. Disabling and re-enabling sync also starts a fresh entity session.

The same **Sync now** action includes an active CalDAV import. A failed calendar fetch, database import, credential check or discovery keeps the CalDAV error visible and returns an incomplete result. Completed imports retain their counts. Each imported task and its confirmation commit together. When a sync combines old event links into a series, it releases them only when it saves the new link. Repair the failure and run **Sync now** to retry. Background CalDAV sync pauses after five failed attempts; manual sync retries after repair. Status identifies this source as `caldav` without exposing the server URL or password.

### A calendar change does not reach Meitheal

Meitheal syncs two kinds of calendar: Home Assistant calendar entities, and CalDAV calendars (such as Nextcloud) added under **Settings → Connected Services → External Calendar (CalDAV)**. Each point applies to both unless it names one. Use **Sync now** (see [Calendar sync reports incomplete work or stops retrying](#calendar-sync-reports-incomplete-work-or-stops-retrying)) to check a change straight away.

Check these first:

- **Sync direction (Home Assistant).** A Home Assistant calendar set to **↑ Export only** never brings changes into Meitheal. Choose **↓ Import only** or **↔ Bidirectional** with the direction selector on that calendar's card under **Settings → Connected Services → Calendar Sync**. Background CalDAV sync only imports. An administrator can separately link an event to a writable collection.
- **Background sync.** Scheduled Home Assistant calendars share the **Home Assistant sync interval**. They also sync about 10 seconds after the current or next event changes. Direct CalDAV imports use their own frequency for each destination. **Manual only** stops automatic imports, including startup and entity changes. Use **Sync now** to import.
- **Events Meitheal sent.** Meitheal adds "Added from Meitheal" to the description of events it sends to a calendar, and never imports those events back from Home Assistant or CalDAV. For a one-way send, edit the separate event in the calendar app. For a linked event, use **Calendar links and changes** in Task Details.
- **Shared CalDAV invitations.** Two calendars can contain the same invitation. Each has its own task. If a task from an older version was linked only by a display name used by more than one calendar, sync leaves that task alone and imports the two calendar copies separately. If an older link names exactly one calendar, sync attaches it to that calendar on the next import.
- **Sync window.** Sync reads events from 7 days ago to 30 days ahead. A CalDAV event that started earlier still counts if its end overlaps the window. That includes events whose calendar supplies a duration instead of an end time. Very long filtered repeats can exceed the scan limit. If that happens, sync reports an incomplete import and still saves the other events.

**A field was edited in Meitheal.** Sync does not overwrite a title or date that someone edited in Meitheal. On each sync, Meitheal compares the task's due date, start date and end date, and the title of an Event task, with what the calendar sent last time. If the field still holds that value, it takes the calendar's new value. If someone changed it, the Meitheal value stays and Meitheal does not show that it was edited. The due date and start date both follow the event's start. Sync creates Event tasks; you can also pick **Event** in the New task form.

To bring an edited title or all-day date back in step, make the calendar and Meitheal show the same value once, for example by changing the event in the calendar app. From the next sync after they match, the field follows the calendar again. The match must be exact, including the time and time zone, so timed dates rarely match again. For those, set the date in Meitheal to the value you want; it then stays as set. With Home Assistant, renaming an event usually replaces its task instead (see the next section), so titles follow the calendar reliably only for CalDAV.

A calendar sync that changes a task advances its edit version, even if someone saved another field after the sync started. If a Home Assistant edit reports a version conflict, refresh the task and retry. A sync that leaves the task unchanged keeps its version.

**Locations and notes.** Home Assistant and CalDAV imports store the event venue in **Location**. If you edit that field in Meitheal, your change stays in place. Both sources copy the description once on import. Later syncs preserve your notes, including any old location paragraph. You can remove a redundant paragraph after checking the Location field. Home Assistant sync also adds the `calendar-sync` label to linked tasks and puts it back if it is removed. Leave that label in place.

### A synced task completed itself, or a second task appeared

**An imported event is missing from the provider.** Home Assistant reads from seven days ago to thirty days ahead. An event can move outside that window. CalDAV can also return an empty collection or fail to read one of several calendars. In either case Meitheal keeps the task, its completion state and its last confirmed dates. Those dates may be out of date. Check the original calendar and run sync again. If the appointment really was cancelled, retire its dates in Task Details. The ticket and its history stay on the Board.

**An event came back.** An event with the same provider ID on the same calendar can update the existing task. Two different provider IDs keep separate tasks even if both appointments have the same title. If an earlier release completed an appointment that is still scheduled, check the original date and reopen the task manually.

**Events without an ID.** Some Home Assistant calendars omit event IDs. Meitheal groups three or more dates with the same title and local time when they form a daily, weekly, fortnightly or monthly pattern. This includes all-day events. A known series can stay together when the window shows only one or two of its dates. If Home Assistant changes the time format, Meitheal can still recognise a series from a matching title and start instant. Give unrelated appointments distinct titles when they could form a regular pattern.

**A one-off appointment moved.** Without an ID, sync can reuse an open import only when exactly one unmatched appointment and one eligible import share the same title on that calendar. The original calendar title and the task title must both match. A known series, a completed task, a renamed task or a task you created yourself cannot be reassigned this way. When the evidence is ambiguous, sync keeps the old task and can create a separate one. Compare the dates with the calendar before removing either. CalDAV uses the event ID within its collection.

**Deleting a synced task.** Sync does not restore a deleted standalone task when its calendar event is rescheduled and retains the same ID. For a repeating series, the next occurrence after the deleted one gets a new task when it comes up. You can change the sync interval or approve the same CalDAV collections again. The first collection approval after an upgrade also keeps this behavior when Meitheal can match the original Board, profile and exact collection path.

If you change accounts, pause CalDAV, change the collection selection or change the Board approval, Meitheal keeps the old deletion in place. The same applies if only a display name survives or earlier changes prevent a reliable match. If later dates are missing, check the selected Board and calendar. To start over, create a new series with a new event ID in the source calendar.

### Review imported dates

Save the task and open **Scheduling → Calendar links and changes**. Choose the calendar that supplied the appointment. Editors can retire a whole import on this Board. For a series, choose a date to skip just that occurrence or retire that date and later dates. A moved CalDAV occurrence shows its original date too. **Restore dates** clears these exclusions and shows the latest dates supplied by the calendar. No action here changes the provider's event.

If Home Assistant omitted an ID, check whether similar dates belong together. **Keep events separate** splits a guessed series at the next sync. The first date stays on this ticket and other dates get their own tickets. Restore excluded dates before separating. A split cannot be undone here.

### Link a saved appointment

1. An administrator with task edit access can open **Scheduling → Calendar links and changes** and choose an approved calendar. For Home Assistant, enable manual export. For standalone use, approve the CalDAV collection in Settings. The server must advertise permission to create events.
2. Check the saved title and dates. **Create linked event** sends those fields and a unique reference. It leaves out your notes, location, labels and checklist. A Task uses its due date. Use an Event for a start and end. Supported CalDAV repeats are shared as a whole series. Manage invitations, exceptions, unsupported patterns and repeating Home Assistant events in their original calendar.
3. Reopen this panel after making changes. Compare **Last shared**, **Saved task** and **Calendar**. Apply the combined changes when the edits affect different fields. Start and end are one edit. If both copies changed the same field, choose which value to keep. Independent edits are kept with that choice. Save and reopen after a concurrent edit.
4. **Disconnect only** keeps both copies. **Delete from calendar** removes the linked appointment, including all dates of a linked series. Neither action deletes your task. Both keep a record to prevent another send to that destination.

If the calendar cannot confirm a unique event, check the original calendar and refresh. Leave the attribution intact. Home Assistant checks around the original and saved dates and needs an event ID. A large move, an unavailable provider or a changed series can leave only disconnect available. If delivery is uncertain, an automatic retry could make a duplicate. A confirmed refusal allows a fresh review after you correct permissions.

CalDAV checks the resource version as part of the write. Home Assistant checks the event again immediately before sending, but another calendar client could still change it between that check and the write. If several people are editing the same appointment, refresh the original calendar after saving.

### Send a task to Home Assistant

1. Approve a Home Assistant calendar for this Board. In **Settings → Connected Services → Calendar Sync**, select the calendar and choose **Export only** or **Bidirectional**. The Home Assistant entity must allow event creation. Direct CalDAV imports are read-only.
2. Select **Automatically create calendar events** for automatic exports on task changes. Use a positive sync interval. **Manual only** stops automatic exports. To create an event by hand, enable manual calendar exports, save a due date or Event start and open the task. Select **Create event**. The action is hidden for scheduled automatic bidirectional exports.
   A deadline with a time shows the time zone used for editing. A timestamp with an offset uses the device time zone. A time without an offset uses the household time zone. **Create event** waits for pending task saves. If a date is invalid, correct it. Save any open draft first. If another editor changed the task, copy your draft and reload the task. Review the saved dates before you try again.

3. Review the fields before sending. Each eligible calendar receives the title, dates and “Added from Meitheal” attribution. **Include task details** also shares the description, labels, checklist, status, priority, ticket key and an available link. Explicitly enabling this setting also shares an Event’s location. Turn this off to keep notes private. Add the `no-sync` label to prevent exports and calendar due reminders. A calendar import cannot be sent back.
4. Check the message in the task. **Event created** means Home Assistant accepted creation. Edit, move or delete the event in Home Assistant. Completing, changing or deleting the task leaves the event in place. Each export covers one occurrence. A new task for a later repeat can have its own event.

If Home Assistant reports that the **Create event** action is missing, restore the calendar integration and try again. A successful send still counts if you edited the task while Home Assistant processed it. Check the original title and time in the calendar.

**If delivery is uncertain**, open the approved calendar and check the original date and title. Give the provider time to refresh. If an event exists, manage it there. If you have confirmed it is missing, create the event there manually. Meitheal keeps the delivery record across restarts and does not send the same task to that calendar again. Earlier exports with a local reference also require this check.

Only calendars selected for export count towards the result. Import-only calendars and calendars you removed do not count as missed deliveries.

**Some calendars may be missing this event** means Home Assistant accepted the event for at least one calendar. Meitheal could not confirm the full export. This can happen if a calendar is read-only, the app restarts between sends or the final record fails to save. Check the original date and title in each calendar and review its permissions. Meitheal hides the send button to prevent duplicate events. If you use the API to send a new task to one specific calendar, the result covers only that calendar.

Activity and Timeline confirm that a calendar event or reminder was sent. They hide the destination name and the internal receipt, including for past deliveries.

A deadline without a UTC offset uses the household time zone. If the clock change skips or repeats that time, choose a different time or specify the offset. Meitheal skips the reminder until the time is unambiguous.

If a calendar already accepted a reminder for the current deadline, Task Details shows the reminder after a restart. If the calendar has not confirmed the send, check Home Assistant before you add an event. A different deadline has its own reminder, even later on the same day. Changing the time zone or offset without changing the actual instant keeps the existing reminder. You can still see the reminder result when manual export is disabled. A pending reminder takes priority over an earlier successful export.

After an upgrade, a timed deadline without an offset can have an older reminder that used UTC. Meitheal keeps that record, including an unconfirmed send, to avoid a second event. Check the original clock time in UTC and adjust the calendar entry there if needed.

A calendar due reminder for the same task, calendar and due time suppresses a duplicate export. This check uses the stored deadline even if an Event starts at a different time. Imported events do not generate calendar reminders. Keep “Added from Meitheal” on the event to prevent an import loop. A title alone cannot link an event to a task that Meitheal sent.

### A repeating calendar event shows no repeat rule, or reopens after completion

The calendar controls when a synced event repeats. A task shows a repeat rule only when the calendar sends one. CalDAV calendars send rules. Home Assistant usually sends only the date of each occurrence, so a Home Assistant Event task normally shows no repeat rule; that is expected. If the calendar drops its rule, Meitheal clears the task's rule too, unless someone changed the rule in Meitheal. A known series keeps its identity when only one occurrence is in the window. Set the repeat for that series in the calendar app. If a CalDAV rule is unsupported, the calendar still controls the series. Meitheal can show explicit dates while warning that some repeats are missing. You can set a local repeat for an imported one-off event.

Meitheal treats an Event task as repeating when the calendar sends a rule, or when it sees at least three occurrences on different days that follow a regular pattern within the sync window. A daily or weekly series qualifies, and a fortnightly one once three dates are in view (the window covers 37 days). For a series with longer gaps, such as monthly, every six weeks, quarterly or yearly:

- **CalDAV, or any event that sends a rule:** the task reopens by itself when the next occurrence comes within 30 days.
- **Home Assistant without a rule or known series identity:** the completed task stays complete, and sync creates a new Event task when the next occurrence comes within 30 days. Do not create one yourself, or you will have two.

Completing a task with a local repeat creates the next task in the series. For a calendar series, on the day after the completed occurrence ends, the next sync reopens the same task as pending and moves it to the next occurrence, as long as that occurrence is within 30 days. Dates someone edited in Meitheal do not move. Reopening is expected. To stop it, end or delete the series in the calendar app; for CalDAV, then also complete or delete the task.

### Repeat dates in Meitheal differ from the calendar app

Home Assistant sends the date of each occurrence, so a difference there usually means the dates were edited in Meitheal (see [A calendar change does not reach Meitheal](#a-calendar-change-does-not-reach-meitheal)). For CalDAV calendars, Meitheal works out each occurrence from the event's repeat rule. It supports daily, weekly, monthly and yearly repeats with a set interval, plus:

- chosen days of the week, such as every weekday;
- a numbered weekday in each month, such as the second Tuesday or the last Friday;
- a day of the month, including the last day;
- the last working day (Monday to Friday) of each month;
- a weekday in a given month each year, such as the last Sunday in March;
- an end date or a set number of repeats.

If an organizer moves this and all later appointments, an extra period keeps its own length. A new duration or end on the change replaces that length for the affected dates.

A CalDAV calendar can also supply extra dates (`RDATE`), with or without a repeat rule. Meitheal counts each original start once. An extra date leaves the rule's repeat count unchanged. A supplied period can give that occurrence its own end time or duration. Exclusions (`EXDATE`) remove both scheduled and extra dates. A moved or cancelled occurrence uses its original start to select the occurrence to change. These rules also apply when a provider moves this and all future occurrences.

If you move one rehearsal onto the same date and time as another rehearsal in the same CalDAV series, Calendar shows two occurrences. Both open the same ticket. Each keeps its own duration, even if only one continues past midnight. Cancel the moved rehearsal in the source calendar and sync again to keep just the other one.

A single extra date in the sync window still belongs to the original series. The Calendar can show the date even if the task has no repeat rule. Edit the series in the calendar app.

If sync reports an incomplete import, check for an unrecognised time zone or invalid extra date in the source. Use a standard time zone such as `Europe/Dublin`. Split series with more than 500 explicit dates, more than 500 overrides or more than 500 occurrences in the import window. Meitheal skips the affected series and continues with the remaining events. After correction, choose **Sync now**.

Known differences:

- A monthly series on the 29th, 30th or 31st skips months that do not have that day, and a yearly series on 29 February skips common years. This matches CalDAV servers and most calendar apps. To land on the last day of every month, choose "last day of the month" in the calendar app.
- For hourly repeats or unsupported options such as `BYHOUR`, **Calendar Sync** shows **Incomplete** and explains that only explicit dates are available. Meitheal keeps the original start and extra dates supplied by the calendar within the import window. It does not guess the missing dates. The saved count refers to tasks, so a series with several dates can show one saved task. Correct the repeat rule in your calendar or supply the individual dates, then choose **Sync now**. The warning clears after a complete import. A repeat warning alone does not pause scheduled imports.
- Combined rules such as "Friday the 13th" repeat only when both the weekday and the date match.

### The drawer opens but tasks or events stay empty

1. Confirm the day drawer title updates to the selected date. Read failures appear in the affected section and are announced without moving keyboard focus.
2. If the drawer can’t load the first or next agenda page, select **Retry agenda**. If **Saved calendar links couldn’t load**, reopen the day. The first page reports independently whether scheduled work and saved links loaded. Successful results stay visible if the other read fails. If the retry fails, inspect the read-only `POST /api/calendar/agenda` request in the Network panel. The response applies filters before pagination and returns a matching `total` when scheduled work loads. Date-only values match directly. A timestamp with a time and offset matches the resulting day in the household time zone.
3. The default month badge excludes Complete and Archived work. By default the drawer includes completed work, including when an old link lists every task type. Ordinary task filters exclude Complete and Archived in both places. Choose **Complete** or apply custom rules to include matching completed work in both places. When a task status looks wrong, compare the list result with the status sent on creation. Known aliases such as `done` become the built-in status `complete`. Custom statuses keep their names.
4. **Live Home Assistant calendars couldn’t refresh** means the app could not load the configured source list or every requested live feed failed. **Some live Home Assistant calendars couldn’t refresh** means some feeds failed and the remaining feeds responded, even if they had no events. Reopen the day to retry live feeds. Month previews read the first three configured sources and show up to two live events per day before the overflow count. The day drawer reads the first five sources. The month totals each saved occurrence once. Day badges count the saved occurrences covering that day. Check the configured entities and use the Network panel to identify a failed request.

### Calendar changes could not be applied

If Calendar had already loaded, it keeps the last successful results. Select **Retry calendar** to repeat the failed request. Month navigation after a failure keeps the last applied filters. If the rule editor asks you to shorten a rule, edit the draft and select **Apply Rules**, or select **Clear Rules** to remove the draft and any applied rules. Whenever **Retry calendar** appears, it repeats the earlier failed request. Correct the draft and apply it separately. To reset all applied filters, use **Clear All**.

### View switching loses the current filters

1. Confirm the target view-pill link contains the expected query string before clicking it.
2. If the query string disappears after navigation, record the source route, target route, and active filters.

## Virtualized Timeline View (`/tasks?view=timeline`)

Open **Tasks → Timeline**. The chart is a group called **Task timeline Gantt chart**. Dated tasks and milestones are buttons. A milestone keeps its task color. An overdue milestone also has an outline and an overdue label.

On a phone, tap the middle of a task bar or tap a milestone to open its actions. Tap **View Details** to open the task. Drag the middle to move the start and end dates together. Drag the left edge to change the start date or the right edge to change the end date. Moving the bar or its right edge also sets the due date to the new end date. If the device interrupts the drag or a second finger touches the chart, the chart restores the original dates.

Use **Up** and **Down** or **K** and **J** to move between controls. Open **Task pane** to include group headings, **Unscheduled** and its tasks. Press **Enter** or **Space** on a disclosure to expand or collapse it. Focus stays on the disclosure. On a dated task or milestone, **Enter** moves focus to **View Details**. Press **Enter** again for Details or **Escape** to return to the chart.

The task pane and chart mount the same window of rows. Focused rows and active drags stay mounted during scrolling. If a filter redraws the chart during a drag, the drag ends without changing the saved dates. A schedule with 500 tasks uses up to 60 mounted bars and 450 chart nodes. Day and Week use a repeating grid pattern. Month marks each first day. Bars under 96 px show their labels outside. PNG export uses the internal `data-row-index` values to align labels at any scroll position.

Scroll and resize handlers read the viewport before updating the sidebar, chart header or date label. The scheduled frame uses those measurements to mount rows without forcing layout. The sidebar inserts adjacent new rows together in row-index order and keeps retained rows in place to preserve keyboard focus and in-progress drags.

The 500-task case in `tests/e2e/track-d-docked-inspector-and-gantt.spec.ts` measures a median scroll pass of at most 6 ms across nine window changes and verifies keyboard navigation, dragging and PNG export.
