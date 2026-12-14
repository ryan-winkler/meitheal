---
type: Guide
title: "Add a task in one line"
description: "Check the Board, enter a task or list, and review it in the full form."
---

# Add a task in one line

Under **Settings → Tasks & Boards**, set **New task opens** to **Quick add** and choose **Save** for this browser. Choose **New task**. Check the Board name at the top of the dialog. A selected Area or Project stays with the task.

With **Smart Task Parsing** enabled, type `Call dentist tomorrow !! #health` to set the due date to tomorrow in the household time zone, priority to 1 and the tag to health. Check the preview before you press Enter. If it is missing, check **Smart Task Parsing**. When it is off, dates, priority marks, tags and names stay in ordinary task titles. List prefixes still create lists, with these words kept in the list items. To assign someone, include a unique handle such as `@alex`. If more than one person matches or the directory is unavailable, the text stays in the title. Choose the person in the full form.

Try `shopping: 2x milk, eggs` to make a shopping list with a quantity of two for milk. Use `errand: post office, bank` for a checklist. The **?** button opens examples in the interface language. The Irish guide keeps command words such as `tomorrow` and `shopping:` in English so the parser can read them. With Smart Task Parsing off, the guide offers list examples only. Clear the field before choosing one. Escape closes the guide and returns focus to the button.

Choose **Open full task form** to check dates, priority, tags, assignment and individual list items before saving. To save directly from Quick Add, choose **Add task** or press Enter.

## Find an existing task

Choose **Find existing** beside the Board name. If you selected part of the draft, Quick Add searches for those words. Otherwise it starts with the parsed title. You can also start with an empty field to see recent open tasks. Type a different title or a ticket number such as `DIY-12` without changing the draft.

Check the ticket number when two tasks have the same title. An older task without a ticket number shows a short task ID. Only open tasks on this Board appear. Use the arrow keys and Enter or select a result to inspect it. Close the ticket to return to the draft. From search, choose **Back to draft** or press Escape. The original text, selection, preview, Area and Project stay in the form. Pressing Enter in the draft still adds a task.

If search is unavailable, retry or return to the draft. Looking up a task does not submit the form or confirm an interrupted save. A failed access check hides the draft until you verify the Board again. If Board access is revoked or the account changes, the app discards the results and the draft. Close an already docked inspector before starting a new lookup.

## Check an interrupted save

On a verified Board, Quick Add, Today and the Dashboard check the original save automatically after a lost reply. This check does not send another task. If Quick Add cannot confirm the save, check the same Board. Keep the dialog open. You can copy the title or select **Add task** again to retry the same request. The title and full form stay locked until you confirm the result or close the dialog. Closing the dialog ends that attempt. If the reply has no task ID or names a different Board, only a successful check of the original save can confirm it.

If the first save is rejected, correct the entry and try again. If a retry is rejected after a lost reply, the first save may have succeeded. Quick Add keeps the original title locked. Check the Board before closing the dialog.

On Today and the Dashboard, an unchanged retry in the same inline form reuses the original request, including the resolved dates and checklist items. Check the Board before editing the title, switching placement or reloading the page. These changes can start a separate request.

## Verify the form

Run the Quick Add dialog cases in `tests/e2e/quick-add-shared.spec.ts` with `E2E_BASE_URL` set to the disposable browser fixture. At 320 pixels, confirm the examples fit, Escape leaves the task intact, and the full form shows the quantity from the shopping example. Simulate an incomplete save reply with no receipt. Check that the input stays read-only and the full form button stays disabled. Check that you can copy the title. Run the interrupted save cases in `tests/e2e/pwa-board-capture.spec.ts` to confirm that a deliberate retry uses the original key, dates and checklist items and creates only one task. If the full task form has no receipt support, an unconfirmed save disables both submit actions. Open the Board to check the result. Run `tests/e2e/today-capture.spec.ts` to verify that Quick Add, Today and the Dashboard recover a lost reply with only one create request. Use `tests/unit/quick-add.spec.ts` to check ambiguous names and list conversion.
