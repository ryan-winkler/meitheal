---
type: "Reference"
title: "Task Lifecycle Glossary"
description: "Find task status definitions and transition rules."
---

# Task Lifecycle Glossary

> **Domain:** Task Management
> **Bounded Context:** tasks
> **Last updated:** 2026-03-18

KCS article defining Meitheal's ubiquitous language for task lifecycle operations.

## Task Statuses

| Status | Canonical? | Meaning | Visible by default? |
|--------|-----------|---------|-------------------|
| `backlog` | ✅ Yes | Captured but not yet prioritized for work | Yes |
| `pending` | ✅ Yes | Ready to be worked on (aliased as `todo`) | Yes |
| `active` | ✅ Yes | Currently being worked on (aliased as `in_progress`) | Yes |
| `complete` | ✅ Yes | Work is done — definition of done met | Yes |
| `archived` | ❌ No | Complete task hidden from default views | No (opt-in via search) |

> [!IMPORTANT]
> `archived` is **not** a distinct lifecycle state. It is a visibility flag applied to `complete` tasks. A task marked `archived` has already met its definition of done — archiving simply removes it from everyday views to reduce clutter.

## Operations

### Description limits and integration reads

Task descriptions support up to 10,000 characters. A longer create or update request returns 400 instead of saving a shortened description. Shorten the text and retry; a rejected update preserves the saved task and description.

Task detail and list reads retain saved urgency, importance, effort, NFC tag and board position fields. Integrations can read board order with `GET /api/tasks?sort=kanban_position&order=asc&limit=100&offset=0`. Equal positions use task ID ascending, and tasks without a position sort last. Continue pagination with `offset` when the matching total exceeds the requested limit.

### Find and page shared labels

**Settings → Tasks & Boards → Labels** shows up to 25 editable definitions at a time. **Search labels** searches saved names across all definitions, ignoring letter case and treating canonically equivalent Unicode alike. The range distinguishes matching definitions from the total. Clear search to return to the full list. Search becomes available after the complete list loads; use **Retry** if loading fails.

Changing pages or search retains unsaved names, colours, row messages and pending writes for this page visit. Search uses the saved name until a rename succeeds. A save may finish while its row is on another page; its result is announced and appears when you return. Creation keeps the current page and search. Reloading or leaving Settings clears unsaved edits.

### Rename or delete a shared label

In **Settings → Tasks & Boards → Labels**, edit the name or colour and choose **Save**. The label badge changes only after the write succeeds. If saving fails, the previous badge and your unsaved input remain so you can correct or retry the change. **Delete** asks for confirmation before removing the selected definition.

Renaming updates matching current task, saved-draft and template label selections together. Matching ignores surrounding whitespace and letter case and treats canonically equivalent Unicode names alike. An ambiguous rename changes nothing: use a distinct name or remove the duplicate definition first. Deleting one equivalent definition retains shared name selections while another definition survives; deleting the final definition removes those selections. It preserves the tasks, drafts, templates and unrelated fields.

These shared changes require a currently verified Home Assistant administrator, or the local standalone operator. Agent credentials cannot rename or delete shared definitions. Colour-only edits leave task, draft and template selections untouched. An interrupted request may have committed: reload Labels and inspect the current badge before repeating it.

### Review unused labels

Open **Settings → Tasks & Boards → Labels**, then choose **Review unused labels** with a current Home Assistant administrator account. Select labels on the displayed page and choose **Remove selected labels**. The confirmation names every selected label. Changing pages clears the selection.

An unused label definition has no remaining task association or matching saved label name. Cleanup checks published tasks in every Area of the selected Board, including deferred and completed work, plus templates and your own draft selections. Other people’s private drafts remain untouched and do not affect the preview. If a label in another person’s draft has changed or been removed, their next save or publication asks them to review the retained selection. It removes selected definitions only. Tasks, drafts and templates are preserved. A label that becomes used or changes after the preview requires another review before removal. Planned labels remain available until deliberately selected.

### Link to another task

In Details, type `#` in the description, a new comment, or a comment you can edit. Choose a recent task, or type a ticket number or a word from its title immediately after `#` to narrow the list. Tap a result or use the arrow keys and Enter. Escape closes the list and keeps your text. A space after `#` lets you continue typing a Markdown heading in a description.

The saved link follows the task’s ID when the title changes. It opens in the current Meitheal installation and requires the reader’s normal task access.

### Pin a task

A personal pin is a relationship between one household user and one task. It survives changes to the task's workflow, including deferral and completion, and disappears when the task is permanently deleted. Shared favorites continue to drive the existing household views.

Open a task’s Details and choose the **Pin task** thumbtack. **Pinned tasks** appears in the sidebar or mobile menu after you pin your first task. Use the thumbtack in Details or **Unpin** in the list to remove a pin. Removing the last pin hides **Pinned tasks** from navigation. On **Recent activity**, interact with the sidebar to check your pins. This preserves the activity page’s browser history behavior during ordinary reading. Use the Home Assistant app panel over HTTPS.

### Choose a Status or Goal When Creating a Task

Open **New Task** to load the available lanes and goals. **To Do** and **No goal** are ready immediately. If the other options fail to load, you can still create a task with the defaults. To retry the options, close and reopen the form.

On an active Home Assistant account, open **Draft** in **New Task** to save or resume one private capture. Save keeps the form open. Closing preserves the last saved revision. An unrelated New Task can still be created while a saved draft exists. Once you save or resume the current form, use **Publish draft** or Ctrl/Cmd+Enter to create the shared task. Add files from task details after publication.

If another tab edits the same draft, check for the current revision before replacing your form. If a publication is interrupted, **Check draft status** can recover the receipt. If the App restarts, reopen **New Task** within five minutes of the interruption in the same browser tab, Board and Home Assistant account. When the attempt remains unresolved, retry it with the original values or choose **Keep saved draft** to close the attempt and continue editing. **Open task** follows the original task’s identity. A receipt remains available after the task is removed.

Private drafts need an online verified Home Assistant session. Changing accounts or hiding the page withdraws the draft until the account is verified again. When prompted to update the installed web app, activate the update before checking for drafts. Text, date selections, shopping items, checklist items and custom fields are saved. Attachments are handled in task details. Event location and the all-day and routine controls round-trip in the draft and use the existing task creation rules at publication.

Publication commits one task, activity entry and event with the saved revision. A process interruption after that commit can delay or prevent an external webhook under the existing delivery behavior. Use the publication receipt to recover the task.


### Create a Checklist

Choose **Checklist** in the task form and enter one item per line. Use **Add Item** or Enter to stage the lines. Shift+Enter starts a new line. Creating the task includes any text still in the item field. If saving fails, the form keeps the staged items and draft for retry.

### Edit a Checklist in Two Sessions

In Details, select a checklist item's checkbox to mark it done. Long items wrap to fit the editor. Press Enter or leave the field to save an edit. If a separate session changes the checklist while you are typing, an automatic merge preserves the focused editor’s selection and caret, including the selected placeholder of a newly added item. If you reopen the same task while a save is in progress, Details waits for that save before reading the checklist.

Task detail saves checklist changes against the version it loaded. Independent changes to different identified steps and new steps can be combined automatically. If a newer save changes the same step differently or the editor cannot identify the changed steps safely, it keeps your draft visible. Choose **Load latest checklist** to review the saved version alongside your draft, then make any remaining edits.

Checklist and field saves from the same Details session are applied in order. Closing Details or opening a different task waits for edited checklist text to save. If the save fails, Details keeps your text open until **Retry checklist save** succeeds or **Load latest checklist** retrieves the saved version for review. If another session edits the task, your independent checklist change can still save. A stale description stays open for you to review alongside the saved task.

Older text-only items open unchecked. If a concurrent edit conflicts on a step without an ID, Meitheal keeps your draft for review.

A task API client can use the same protection by sending `expected_checklists` with `checklists` in `PUT /api/tasks/{id}`. Pass the exact previous checklist value from the GET response. Use JSON `null` if the task has a historical null checklist. A stale comparison returns `409` with `code: "checklist_conflict"` and the current checklist value. The rejected update leaves all task fields untouched. Existing API callers can keep using the checklist string without a comparison.

### Defer and Resume Open Work

Choose **Defer** in a Kanban card menu or in Details to set open work aside. Open **Tasks → Deferred** to see the queue and choose **Resume**. On a named Board, changing the Area, opening a queued task, or returning to Tasks keeps you in that Board. Deferral preserves the task's status, position, dates, relationships, and history. The task leaves active work and stays available through search, Table, and scheduled or historical views.

Resuming returns the task to its existing workflow. An Active task with an open prerequisite stays deferred until the dependency is resolved. Completion clears deferral. Reopening a completed task makes it eligible for active views again.

Eisenhower's **Move to Backlog** changes the workflow status to Backlog. Use **Defer** when you want to set a task aside and return it to its current workflow later.

### Activate a Task with Dependencies

If a task has a **Blocked by** link to a prerequisite, it can move to `active` after that prerequisite is `complete` or `archived`. A **Blocks** link created from the prerequisite has the same effect. Reciprocal links count as one prerequisite. The older free-text `blocked_by` field is a note and does not enforce a dependency.

If native task `PUT` or `PATCH` returns `409`, use the tasks listed in `blocked_by` to identify the open work. Complete the prerequisite or remove the dependency if it no longer applies, then retry. The rejected request does not save other edits. See the [operations runbook](operations-runbook.md#task-activation-conflicts).

### Complete (Definition of Done)
- **What it means:** The task's work is finished. All acceptance criteria are met.
- **What changes:** `status` → `complete`, `updated_at` → now
- **Reversible?** Yes — status can be changed back to any active state
- **Data impact:** None — task and all related data preserved

Completing a recurring task creates the next pending occurrence on its existing schedule. A configured recurrence time carries over as local clock time, and an event keeps its duration. The new task keeps its area, assignee and project, and starts with an unchecked checklist. It preserves identified steps and gives older steps without IDs an identity so separate edits can still merge on the new occurrence. The completed task keeps its original checklist. If the task has no project or its project was removed, the next occurrence has no project.

### Archive (Hide from View)
- **What it means:** A completed task is moved out of active views. This is a **convenience action**, not a lifecycle transition.
- **What changes:** `status` → `archived`, `updated_at` → now
- **Reversible?** Yes — status can be changed back (though no UI for this currently)
- **Data impact:** None — task and all related data preserved
- **Triggered by:** "Clear Done" on Today page, kanban context menu "Archive"

### Delete (Permanent Removal)
- **What it means:** The task and all its related data are **permanently and irreversibly removed** from the database.
- **What changes:** The task row is deleted, along with its comments, reactions, activity log, and task links.
- **Reversible?** ❌ **No.** This cannot be undone. Export your data first.
- **Data impact:** Total — task and all audit trail entries are gone
- **Triggered by:**
  - **Single task:** Task detail delete button
  - **All tasks:** "Purge All Tasks" in Danger Zone (requires typing YES)
  - **Old completed tasks:** "Data Retention" in Danger Zone (requires preview + confirm)

### Purge (Nuclear Option)
- **What it means:** Every task in the system is permanently deleted, regardless of status or age.
- **Reversible?** ❌ **No.**
- **Safeguards:** Confirmation dialog → type "YES" → execute

## Severity Ladder

```
Complete → Archive → Delete (selective) → Purge (everything)
  safe       safe      DESTRUCTIVE          DESTRUCTIVE
```

## Key Distinction

| | Complete | Archive | Delete |
|---|---------|---------|--------|
| Task visible? | Yes (done lane) | No (hidden) | Gone |
| Data preserved? | ✅ | ✅ | ❌ |
| Can undo? | ✅ | ✅ | ❌ |
| Counts in stats? | Yes | No | No |
| Searchable? | Yes | Opt-in | No |

### Inactivity

Open **Tasks → Inactivity** to see open work that is ready to move to Deferred or within seven elapsed days of its cutoff. The rule starts Off. A person with permission to manage the Board can set its default interval and give an Area its own interval, turn the Area Off, or let it inherit. Preview the proposed policy before saving. If an Area or rule changes while you review, preview again before saving. Switching between Inactivity and Deferred keeps the selected Board and Area. Deferred shows each task’s Board ticket key, such as **WORK-12**. Choose **All Areas** to clear the filter.

Saving a policy sets the cutoff. Automatic moves also need an approved **Inactivity rules** source under **Board settings → Integrations and automation**. Check the destination there. An Area or Project destination covers only the work it contains. With an approved source, eligible tasks past the new cutoff can move at the next check.

The cutoff uses the most recent task activity, including comments and a real Resume. Scheduled work, reminders, recurring work, and confirmed calendar links, and active work with open prerequisites are protected. Automatic moves keep the task's workflow status. The Deferred queue identifies automatic moves and offers **Resume**, which starts a fresh inactivity window.

## Task participation

Comments record shared task context. Reactions add a short acknowledgment to a task or comment. Home Assistant ingress checks current membership for writes and keyed comment retries. Existing comments remain visible to callers with task access. Edit and delete still belong to the original author. For account recovery and API behavior, see the [operations runbook](operations-runbook.md).

**Stalled** identifies open work after a burst of collaboration, a new assignment or a reopen. The cue appears after 14 elapsed days without qualifying activity and clears after a new update. Use the Stalled filter under **Tasks → Inactivity** to review it. Closing soon tracks the separate automatic deferral deadline.
