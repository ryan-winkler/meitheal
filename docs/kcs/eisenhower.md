---
type: Guide
title: "Add a task to the Eisenhower matrix"
description: "Keep the selected Board, Area and Project while adding tasks to quadrants."
---

# Add a task to the Eisenhower matrix

Open the matrix from **Planning** on the Board where the work belongs. If you have filtered the view by Area or Project, new tasks use that selection.

Choose a quadrant and enter a title in **Quick add task**. Press Enter to save. When using an input method that offers text suggestions, finish composing the text first. The next Enter submits the title.

| Quadrant | Urgency | Importance |
| --- | --- | --- |
| Do First | High | High |
| Schedule | Low | High |
| Delegate | High | Low |
| Not Now | Low | Low |

The matrix updates in place. A draft in a different quadrant stays available. To set a due date or assignee, open the saved task.

## Check an interrupted save

If the app cannot confirm a save, the title stays in the field. Check the same Board for the task. If you need to retry, press Enter in the same field with the unchanged title. The app reuses the original request key so a saved task can be returned without a second copy. Editing the title or leaving the page can start a new request.

## Verify the workflow

Run `tests/e2e/eisenhower-capture.spec.ts` with the built App and its disposable Home Assistant ingress fixture. Check both a Project and an Area on a named Board. Interrupt the reply after a successful save, then retry. Verify that both responses identify the same task and that an unfinished title in another quadrant keeps its text and focus.
