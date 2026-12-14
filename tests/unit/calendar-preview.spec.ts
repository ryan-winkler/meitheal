import { expect, test } from "@playwright/test"
import { dailyForecast } from "../../apps/web/src/domains/ha/planner-weather"
import { upcomingRepeatDays } from "../../apps/web/src/domains/tasks/repeat-preview"
import { parseRRule } from "../../apps/web/src/domains/tasks/recurrence"

const timezone = "Europe/Dublin"
const day = "2031-06-08"

test("weather uses local dates, omits incomplete temperatures and never displays provider metadata", () => {
  expect(dailyForecast([
    { datetime: "2031-06-07T23:55:00Z", condition: "rainy", temperature: 14.6, templow: 8.3, notes: "private" },
    { datetime: "2031-06-09", condition: "cloudy", temperature: 15 },
  ], timezone)).toEqual({ [day]: { condition: "rainy", high: 15, low: 8, icon: "droplet" } })
  expect(dailyForecast(null, timezone)).toEqual({})
})

test("preview is bounded, preserves month ends and ignores past dates without resetting the count", () => {
  const preview = (raw: string, start: string, today: string) => upcomingRepeatDays(parseRRule(raw)!, start, today)
  expect(preview("FREQ=MONTHLY;BYDAY=-1FR;COUNT=3", "2031-01-31", "2030-12-01")).toEqual(["2031-02-28", "2031-03-28"])
  expect(preview("FREQ=YEARLY;BYMONTHDAY=29;BYMONTH=2;COUNT=5", "2032-02-29", "2034-02-28")).toEqual(["2035-02-28", "2036-02-29"])
  expect(preview("FREQ=DAILY;COUNT=365", "2020-01-01", "2031-03-25")).toEqual([])
  expect(preview("FREQ=DAILY", "2020-01-01", "2031-03-25")).toHaveLength(12)
})
