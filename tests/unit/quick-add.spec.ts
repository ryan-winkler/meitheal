import { expect, test } from "@playwright/test"
import { quickAddDraft, quickAddPayload, resolveQuickAddAssignee } from "../../apps/web/src/lib/quick-add"
import { parseTaskInput } from "../../apps/web/src/lib/nl-task-parser"

test("shopping and errand lists save checklist items the task detail can show", () => {
  for (const [text, title] of [["shopping: milk, eggs", "Shopping"], ["errand: post office, bank", "Errands"]] as const) {
    const { payload } = quickAddPayload(text)
    expect(payload.title).toBe(title)
    const items = JSON.parse(String(payload.checklists)) as Array<Record<string, unknown>>
    expect(items).toHaveLength(2)
    for (const item of items) {
      expect(item).toMatchObject({ text: expect.any(String), done: false })
      expect(typeof item.id).toBe("string")
      expect(item).not.toHaveProperty("title")
    }
  }
})

test("an email address stays in the title instead of becoming an assignee", () => {
  expect(parseTaskInput("Reply to joe@example.com")).toMatchObject({ title: "Reply to joe@example.com", assignee: null })
  expect(parseTaskInput("Call @ryan.")).toMatchObject({ assignee: "ryan" })
  expect(parseTaskInput("Email joe@ryan.com @ryan")).toMatchObject({ title: "Email joe@ryan.com", assignee: "ryan" })
  expect(parseTaskInput("Email support+@example.com @ryan")).toMatchObject({ title: "Email support+@example.com", assignee: "ryan" })
  expect(parseTaskInput("Fix bug #frontend @ryan p2")).toMatchObject({ title: "Fix bug", assignee: "ryan", priority: 2, labels: ["frontend"] })
})

test("ambiguous names stay visible and unassigned while unique mentions select the same person", () => {
  const users = [{ id: "alex-k", name: "Alex Kelly" }, { id: "alex-p", name: "Alex Park" }]
  for (const handle of ["@alex", "@al"]) {
    expect(resolveQuickAddAssignee(handle, users).matchedId).toBeNull()
    const text = `Call ${handle}`
    expect(quickAddPayload(text, null, { users }).payload).toEqual({ title: text })
    expect(quickAddDraft(text, users).options).toMatchObject({ title: text, assignedTo: "" })
  }
  expect(quickAddDraft("Call @kelly", users).options).toMatchObject({ title: "Call", assignedTo: "alex-k" })
})

test("opening an errand list keeps individual rows with the same labels as direct save", () => {
  expect(quickAddDraft("errand: post office, dentist #town p2")).toMatchObject({
    kind: "checklist",
    options: { title: "Errands", labels: ["town", "errands"], priority: 2, checklistItems: ["post office", "dentist"] },
  })
})
