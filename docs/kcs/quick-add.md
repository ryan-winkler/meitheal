---
type: Guide
title: "Add a task in one line"
description: "Check the Board, enter a task or list, and review it in the full form."
---

# Add a task in one line

Choose **Quick Add** under **Settings → Tasks & Boards** for the regular New Task action. Check the Board name at the top of the dialog. A selected Area or Project stays with the task.

Type `Call dentist tomorrow !! #health` to set tomorrow in the household calendar, priority 1 and the health tag. Review the preview before you press Enter. To assign someone, include a unique handle such as `@alex`. If more than one person matches or the directory is unavailable, the text stays in the title. Choose the person in the full form.

Try `shopping: 2x milk, eggs` to make a shopping list with a quantity of two for milk. Use `errand: post office, bank` for a checklist. The **?** button opens examples. Clear the field before choosing one. Escape closes the guide and returns focus to the button.

Choose **Open full task form** to check dates, priority, tags, assignment and individual list items before saving. To save directly from Quick Add, choose **Add task** or press Enter.

## Check an interrupted save

When Quick Add cannot confirm a save, copy the title while the dialog is still open. Close it and check the same Board before trying again. A missing task ID or a reply for a different Board leaves the save unconfirmed.

On Today and the Dashboard, an unchanged retry in the same inline form reuses the original request, including the resolved dates and checklist items. Check the Board before editing the title, switching placement or reloading the page. These changes can start a separate request.

## Verify the form

Run the Quick Add dialog cases in `tests/e2e/quick-add-shared.spec.ts` with a disposable browser fixture. At 320 pixels, confirm the examples fit, Escape leaves the task intact, and the full form shows the quantity from the shopping example. Simulate an incomplete save reply and verify the title stays selectable and submission stays disabled. Use `tests/unit/quick-add.spec.ts` to check ambiguous names and list conversion.
