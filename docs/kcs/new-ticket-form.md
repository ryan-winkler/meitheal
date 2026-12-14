---
type: Guide
title: "Create a ticket"
description: "Use the grouped ticket form, checklist capture and private drafts."
---

# Create a ticket

Choose **New Task**, then select **Task**, **Shopping**, **Checklist** or **Event**. Enter a title of up to 500 characters and an optional description of up to 10,000 characters. The form scrolls independently, keeping its heading and create action available on narrow screens.

**Ticket details** contains status, priority, due date and assignee. Assignee is hidden when nobody is available. **More options** contains Goal, Repeat, Tags and custom fields. Goals remain available even when there are no assignees. Tags, their suggestions and the empty state use the current app surface and readable text in Light, Dark and Auto. Choose the selectors with the keyboard or touch controls. The shared due date picker fits within the screen when it opens. Opening or dismissing it keeps the saved date and time unchanged. Calendar day capture preselects its date for the next new ticket.

For a checklist, paste one item per line into **New items**. **Add Item** or Enter adds the items to the list; Shift+Enter inserts another line. Each row has its own remove button. Shopping uses a quantity, category and item name. For an event, choose **Starts** and **Ends**; an end at or before the start keeps the form open with an explanation.

Shopping Details keeps the item name separate from the quantity and unit shown on a checklist. Checking an item or changing its aisle keeps the saved name.

In an existing ticket's checklist, **Add Item** opens a blank draft. Type the item text and press Enter or leave the field to save it. An unused draft stays out of the stored checklist.

The full form keeps the words you enter in the title, including email addresses, weekdays and hashtags. Use the date, assignee and tag controls to set those fields. For shorthand, start with [Quick Add](quick-add.md) and review the result before saving. Choose **Formatting** in the visual description editor to reveal its formatting tools. Markdown and Preview stay available without expanding them.

The creation form does not offer routine, agent, attachment, all-day, location or calendar-selection actions that the ticket creation service cannot save. Use **Habits** for routine templates. Add images from ticket details after creation.

Where private drafts are available through Home Assistant, the **Draft** actions save and resume the capture separately from publication. Resuming a draft opens More options when it has saved goals, repeat settings, tags or custom fields. Checklist identities, pending writes and the existing one-time publication flow are preserved. Older private draft metadata remains in its snapshot without exposing unsupported creation controls. Resuming and saving keeps multiline titles, all supported priorities (1–5), saved custom recurrence rules, timed or date-only due values, and event seconds and milliseconds. Existing ISO offsets remain unchanged until you edit their date control.

To choose a due date, press Arrow Down in the date field or open the calendar button. Press Escape to return to the date field with the task still open. Clicking another field closes the calendar and keeps focus where you clicked.

## Create another task

If you open a second task form while writing a task, finish or close the second form to return to the first. After **Create and add another**, press Escape in the empty form to return. Your first title and Project stay on the original Board. The page waits for you to finish before it reloads. Save a draft before leaving the page.

Check the Board shown under **New Task**, then choose the Area and Project. Open **More create options** next to Create and choose **Create and add another**. For a saved private draft, choose **Publish and add another**. After confirmation the form focuses an empty title and keeps the selected Board, Area and Project.

Press Ctrl+Shift+Enter or ⌘+Shift+Enter for the same action. In the menu, use the arrows, Home or End to move, Enter to choose and Escape to return to the toggle. **Back to board** and **Open created task** set the preference for ordinary creation. Adding another task leaves that preference in place.

If a creation reply is lost, copy any later edits before choosing **Check save**. When available, this action checks the original submission without creating another task. An unconfirmed check leaves the entries in place. After **Create and add another**, a confirmed save starts the next task if the form is unchanged. Editing the title cancels that automatic reset. If you see **Open task**, apply any copied edits there. After a reload, check the Board before creating another copy.

**Copy prefilled link** builds a template for the selected Board. Anyone with the URL can read the included title, description, tags, priority, due date, work type and identifiers for the parent, Area and Project. Share it only with intended recipients. The copy action omits custom fields. Board permissions still govern access to the editor. Opening the link never submits the task automatically. In Home Assistant the link opens the installed App panel without including the current ingress session.

If the parent in a shared link is unavailable, choose **Cancel** and open the original link again to retry. Choose **Open without parent** only if you want a separate task. Review the title and placement before saving.

## Form checks

Run the focused `new-task-modal.spec.ts` and `new-task-capture-options.spec.ts` browser checks against a disposable local Astro dev server. They cover keyboard focus, grouped controls, 320-pixel layout, goals without assignees, delayed option reads, failed-create retry and stable multiline checklist IDs. Draft publication and ingress checks use `task-draft-browser.spec.ts` with the built App and its isolated HTTPS fixture. The legacy-draft cases seed valid prior snapshots through the guarded API and verify that unrelated edits, saving, reloading and publication preserve their values across browser timezones.

A viewport resize can produce the browser's benign ResizeObserver delivery diagnostic. It does not trigger a global failure toast; actual uncaught application failures still do. The regression check covers both outcomes.


## Shared Ticket Properties, Field Layout & Description Editor

- **Prefill Deep Links (`?create=1`)**: Open the New Task editor pre-populated with URL query parameters (`title`, `description`, `priority`, `due_date`, `area_id`, `project_id`, `parent_id`, `task_type`, and custom fields via `apps/web/src/lib/task-url-prefill.ts`). Meitheal opens an editable draft without auto-submitting, and strips the query parameters with `history.replaceState` after hydrating so reloads do not recreate duplicate drafts. Use **Copy prefill link** inside `NewTaskModal.astro` to share or bookmark a prefilled template.
- **Shared Properties & Customizable Field Layout**: Use **Task detail layout** in New Task to show, hide, or rename the supported Properties, Scheduling, and Metadata fields for all tasks or a task kind. Use the grip or arrow buttons to reorder fields within the same part of the form. To show custom fields in a Shopping List, choose the **Shopping** tab, open **Metadata**, and show **Custom Fields**. The full editor in Settings and task details handles whole sections and layout resets.
- **Tabler WYSIWYG / Markdown / Preview Editor**: Both `NewTaskModal.astro` and `TaskDetailModal.astro` mount `enhanceDescriptionEditor` (`apps/web/src/lib/task-description-editor.ts`) inside `.md-editor-frame` with Tabler sprite toolbar actions (including working Bullet, Numbered, and Task list toggles plus `Enter`/`Tab` continuation and empty-marker exit), a right-aligned `[Visual | Markdown | Preview]` `tablist`, and self-hosted HugeRTE assets (`apps/web/scripts/generate-hugerte.mjs` staged to `apps/web/public/vendor/hugerte/`). Both modals flush Visual changes via `flushToTextarea()` before saving or submitting so direct saves from Visual mode persist reliably.
- **Board Session Conflict Recovery**: Before failing with `409` on creation, `NewTaskModal.astro` checks for stale board session metadata via `GET /api/boards/{id}?view=authority` and retries once automatically with the refreshed header token. Empty `due_date` strings are omitted from `POST /api/tasks` payloads, while `pillar_id` and `principle_id` persist across both task creation (`POST /api/tasks`), draft persistence (`PUT /api/task-drafts`), and detail updates (`GET`/`PUT /api/tasks/[id]`).
