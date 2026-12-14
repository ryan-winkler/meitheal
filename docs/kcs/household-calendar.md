---
type: "Guide"
title: "Plan the household calendar"
description: "Read a shared week by person, add people to a ticket, hide matches, check the next event and print the schedule."
---

# Plan the household calendar

On the Board, open **Tasks → Calendar → Household**. Start in **Week** to see commitments side by side. Choose **People** for one column per person or **Agenda** for a single list on a phone. Scroll across People to see more columns. The date stays on the left. Choose **Calendar** to return to the standard view.

- **Day**, **Week** and **Month** use the household time zone. **Three days** starts at the selected date and moves three days at a time. **Full week** returns to the configured start of the week. **Year** opens the standard overview.
- Select an item to open its ticket and change its dates or plan time. **Add event** starts an Event on the selected date when you have permission to create tasks.
- Timed events show local start and end times where available. Overlapping items stack in time order. **Continues** means an event started on an earlier day. An all-day local Event includes its end date.
- **Countdown** shows the time to the next visible timed Event or work block in this range. A day without an upcoming timed event shows a message. **Hide countdown** turns it off. Bookmark the current view to keep your choice.

## Choose people and display rules

Board managers can open **People and display rules**. Changes apply to everyone using the household schedule on this Board. Other Boards keep their own settings.

1. Choose **Show when scheduled**, **Always show column** or **Hide person and events** for each person. Hidden people and their events stay out of the household schedule, **Right now**, countdown and printout. To restore an event shared with a hidden person, show that person again.
2. Choose a person under **Calendar for** if a calendar belongs to someone. Leave **Use the assignee** to follow the task. Unassigned items appear under **Household**. Each approved calendar has its own choices. CalDAV names appear after import.
3. Enter comma-separated words or phrases in **Hide keywords**. A title containing any of them, in any letter case, stays out of these views. Use **Match keywords** with a badge or day banner to highlight matches. For example, match "training, match" and add the badge "Sport". Hide rules take priority. Birthday, holiday, no school and school break titles can create automatic banners.
4. Save the rules. If someone else changed them while you were editing, refresh and check their choices before trying again.

Use the people button **Also for** beside a ticket to include another person. Press Enter to open the choices, Space to select a person and Escape to cancel. **Save people** applies to all dates of this ticket, including linked occurrences. One entry lists everyone in its primary column. The choice follows the ticket if its dates change. It creates no copies or invitations and leaves task ownership and the provider calendar unchanged.

**Display rules do not change permissions.** Anyone with access to the underlying task or source may still find the item in the regular Calendar or other task views. Use a restricted Board and appropriate calendar permissions for confidential work. Check which Board and layout are open before showing the schedule to others.

## Connect a calendar or weather

The schedule works with local tickets alone. For external events, [set up import](calendar-shell-guide.md#import-a-calendar-with-or-without-home-assistant) for this Board using Home Assistant or direct CalDAV. The schedule uses saved linked events from eligible sources. A live preview in the regular Calendar can appear before the next import.

An administrator can optionally enter an entity such as `weather.home` in **Daily Home Assistant weather**. The forecast needs [Home Assistant daily weather forecasts](https://www.home-assistant.io/integrations/weather/) with a high and a low. Weather uses the provider’s configured temperature scale and refreshes on the next visit after 20 minutes. Clear the entity to turn it off. If the provider is unavailable, the schedule still works.

## Print a week or month

Choose the range and layout, check the names and event titles, then select **Print**. The print preview repeats column headings on later pages and includes the household time zone. Controls and the live countdown stay off the page. Select landscape or switch to **Agenda** if there are many people. To save a copy locally, select your browser’s PDF destination. A saved PDF retains the information visible at print time.

## Check a missing entry

- Check the active Board, date, time zone, filters, hidden people and keywords. The schedule shows at most 500 entries per range. Choose a shorter range if the limit appears.
- For a linked event, check that the source still allows imports into this Board and that the event has synced. Refresh after changing approvals.
- If the household schedule cannot load, reopen the Board to refresh access. Review the [operations runbook](operations-runbook.md) for further checks.
