---
type: "Guide"
title: "Routine check-ins and recurring Tasks"
description: "How Routines generate Board Tasks, handle cadence windows, and update recurring schedules."
---

# Routine check-ins and recurring Tasks

If Routines cannot load, both New Routine buttons are disabled. Refresh the
page to retry. Once Routines load, users with creation access can use either
button.

A Routine is a saved template that generates ordinary Tasks on its Board. It can stand alone, belong to an Area, or reference a Project. Disabling the Project or Organizer catalogue does not disable otherwise permitted standalone Routines. The Routine list checks only its referenced Project's current lifecycle when offering check-in; it does not require loading the Project catalogue. Completed or archived Projects do not advertise a new check-in. An already completed occurrence can still acknowledge its own retry.

Calendar reads the current period without generating work. **Current check-in** shows the period date and whether the occurrence is pending, done or closed. A weekly check-in can still refer to Monday on Friday. A selected-day Routine keeps its most recent selected day until the next one begins. A closed occurrence earns no completion. **Next due** shows the next scheduled day from today, including today when the current check-in is still open. A final occurrence can show **Schedule ended** alongside its ticket. The count limit uses generated occurrences. The end date includes its final day.

A Routine counts intervals from its creation date in the household time zone. A Routine created on 6 March with `FREQ=DAILY;INTERVAL=2` keeps the same check-in on 7 March and opens its next check-in on 8 March. A monthly Routine set to the fifth Monday uses the first day of a month with no fifth Monday. When the schedule ends, you can still finish its last open check-in. Neither a manual check-in nor an automation can create an extra occurrence.

Calendar filters use the current ticket’s assignee, Project and Area. The Project’s Area takes precedence over a direct Area. If the current period has no ticket, Calendar uses the Routine’s saved settings.

**Generated task** links to the current period's visible ticket. **None** means no ticket is available for that period. Today and the Routine workspace can still create due tasks for users with creation access. Each preview reads the saved schedule again. Changes do not move earlier completions to a different day. Task repeat rules, planned time blocks and connected calendar events remain separate.

Checking in requires current Routine visibility and Task creation and completion permissions. Editing the Routine configuration is a separate action. A child who cannot complete Tasks cannot create a completed occurrence by checking in. Deleting a Routine acknowledges the committed removal after access is refreshed; repeating the deletion reports that the Routine is unavailable.

The command checks the saved template, cadence and period in its actual writer and again before commit. If another user changes cadence while a check-in is in flight, or the period changes before commit, no stale occurrence or ticket number is allocated. Refresh and check the displayed period before retrying. Retries of the unchanged current occurrence reuse that Task.

For an imported series, change the rule in its calendar. For a Routine, use **Routines**. A one-off imported Event can have a local repeat rule. Changing a local rule does not edit the external series.

For a local repeat rule on a task you can edit, use Task Details or the API. A valid `recurrence_rule` replaces the old rule; `null` or an empty string clears it. Invalid types, unsupported frequencies and overlong rules reject the whole patch. Supplying the Task's current `updated_at` version preserves conflict protection. The next genuine completion uses the newly saved rule; clearing it stops successor generation.

To limit a repeating task, choose **Custom**, then **After**. Enter 1 to 9,999 occurrences, including the current task. For example, `FREQ=DAILY;COUNT=2` on Monday creates one Tuesday Task when you finish Monday’s Task. Task Details marks Tuesday as the last occurrence. The API rule contains `COUNT=1`. Finishing Tuesday’s Task ends the series. An end date includes the final day. The completed Task keeps its own rule. Retrying a completion does not create another Task. If you deliberately reopen an earlier Task and complete it again, it can start a separate sequence from its saved rule.

For a local task rule sent through the API, use a positive integer for `COUNT`. The parser limits the count to 9,999. It ignores zero and negative values, so `COUNT=0` can leave the task repeating indefinitely. Use `COUNT=1` for the final occurrence.

An upgrade keeps existing Tasks. Earlier versions copied the original count onto each new Task, so check the remaining count on any open repeat from an older version. Adjust the rule on the open Task if necessary. Check the preview before saving. Changing the count on a February task keeps a saved monthly day of 31 or an annual date of 29 February. Routine check-ins and imported calendar series use their own schedules.

Selected Area/Project backlog pages filter before totals and paging. An Area includes Tasks whose owned Project belongs to it even when the Task has no direct Area. Unfiled Projects retain their own selected context. Table Tasks carry a normalized numeric version for edits, including historical SQLite timestamps.

Project grouping qualifiers use current visible Area metadata. A Goal's Area can qualify a Project only when its direct Area is absent and the Goal and Area are visible on the same Board. Hidden, retired or foreign associations do not become fallback labels. A masked Area assignment uses the same neutral no-Area label as unfiled work.

For automated workflows, list Household Routines through `GET /api/habits` (with optional `area_id` and `project_id` filters), App MCP (`listHabits`), Core MCP (`listRoutines`), or the Home Assistant LLM tool `meitheal_list_routines`, and check in or manage Routines through `POST /api/habits`, `createHabit`, `completeRoutine`, or `meitheal_complete_routine`. Named Board check-ins are listed and completed through `/api/boards/routines` and `/api/boards/{id}/planning`.

## Choose when a task repeats

In **New Task**, choose a repeat rule. **Repeat from** then gives you two choices. You can also change this choice in Task Details if you can edit the task and it has a local repeat rule.

- **Scheduled date** keeps the original schedule. A task due Monday set to **Custom** every 7 days is due again the following Monday, even if you finish it on Wednesday. An Event uses its start date, then its due date, then its end date, in that order. Other tasks use their due date. Without a scheduled date, the task uses the day you finish it in the household time zone.
- **Completion date** starts the interval on the day you finish the task in the household time zone. Meitheal uses `Europe/Dublin` if the time zone is missing or invalid. Choose **Custom** every 7 days and finish on Wednesday evening in New York to get the following Wednesday in a New York household, even if it is already Thursday in UTC. **Weekly on Monday** still gives you a Monday. If a monthly or yearly rule names a date that the target month lacks, the task uses the last available day. For example, the 31st becomes 28 February in a non-leap year.

Keep `recurrence_rule` to 200 characters or fewer. On creation, a non-string rule, a longer rule or a rule that fails parsing creates a task without a repeat. Check the saved rule before assuming the task repeats. On edit, an invalid rule rejects the update.

For a new task, the API accepts `recurrence_anchor` with `due_date` or `completion_date`. Omitting the field keeps the scheduled date default. An unknown value rejects creation. On edit, the API discards an unknown value and applies other valid changes. If no valid fields remain, it returns HTTP 400. A task detail response can specify `recurrence_owner` as `calendar` or `routine` when that schedule controls the next occurrence.

## Skip one date

For a task you can edit, open **Scheduling → Repeat from → Scheduled date**. Give the task a due date or a local Event a start date. Open **Upcoming dates**, choose one of the next 12 future dates, then select **Skip date**. The saved date uses the household calendar. A very old, overdue schedule can have no dates in the preview. Bring its scheduled date up to date before trying again.

A skipped date counts toward the limit. For example, with three Wednesdays, skipping the second Wednesday leaves the first and third. Completing the first creates only the third. There is no ticket, reminder, reward or completion for the skipped date. Skipping the last date ends the series when you finish the current task.

You can have one pending skip at a time. Open **Upcoming dates** and choose **Undo skip** through the skipped day. If a repeat has already created a newer ticket before that date, use the newer ticket. If you have already completed the ticket immediately before the skipped date, use that completed ticket. Undo then creates a single task for the restored date and requires permission to create tasks. Later tickets keep their original dates.

Changing the repeat rule, anchor, task kind or scheduled dates clears the exception on that ticket. If another editor changed the task, reopen it to see the saved schedule before trying again. Routines, imported events and repeats based on completion keep their existing behavior.
