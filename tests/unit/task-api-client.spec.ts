import { expect, test } from "@playwright/test"
import { readTaskFrameworkPayload, requestTaskDuplicate, taskApi } from "../../apps/web/src/lib/task-api-client"

test.describe("Task framework metadata", () => {
  const taskId = "task-1"
  const frameworkValues = { rice: { reach: 0, impact: 2 }, checklist: { enabled: false } }

  test("reads current and stored framework values without losing zero or false", () => {
    expect(readTaskFrameworkPayload({ id: taskId, framework_payload: frameworkValues }, taskId)).toEqual(frameworkValues)
    expect(readTaskFrameworkPayload({ id: taskId, framework_payload: JSON.stringify(frameworkValues) }, taskId)).toEqual(frameworkValues)
    expect(readTaskFrameworkPayload({ id: taskId, framework_payload: null }, taskId)).toEqual({})
  })

  test("rejects a response without metadata for the requested task", () => {
    for (const task of [null, "task-1", {}, { id: taskId }, { id: "task-2", framework_payload: frameworkValues }]) {
      expect(() => readTaskFrameworkPayload(task, taskId)).toThrow("Invalid task metadata response")
    }
  })

  test("rejects framework values that cannot be merged as a record", () => {
    for (const framework_payload of [undefined, [], "[]", "null", false, 1, '\"text\"']) {
      expect(() => readTaskFrameworkPayload({ id: taskId, framework_payload }, taskId)).toThrow("Invalid task framework values")
    }
    expect(() => readTaskFrameworkPayload({ id: taskId, framework_payload: "{" }, taskId)).toThrow(SyntaxError)
  })
})

test.describe("Task duplication", () => {
  test("rejects empty and relative path segments before sending a request", () => {
    for (const id of ["", ".", ".."]) {
      expect(() => requestTaskDuplicate(id)).toThrow("Missing task ID")
    }
  })

  test("keeps a card on its Board and forwards cancellation during a copy", async () => {
    const original = globalThis.fetch
    const controller = new AbortController()
    let sent: RequestInit | undefined
    try {
      globalThis.fetch = async (input, init) => {
        expect(input).toBe("/api/tasks/repair%2Fhandle%3Fpart%3D1/duplicate")
        sent = init
        return new Response(null, { status: 201 })
      }
      const result = await requestTaskDuplicate("repair/handle?part=1", controller.signal, {
        boardId: "repairs", session: "board-session",
      })
      expect(result.status).toBe(201)
      expect(sent?.method).toBe("POST")
      const headers = new Headers(sent?.headers)
      expect(headers.get("X-Meitheal-Board-Id")).toBe("repairs")
      expect(headers.get("X-Meitheal-Board-Session")).toBe("board-session")
      expect(sent?.signal?.aborted).toBe(false)
      controller.abort()
      expect(sent?.signal?.aborted).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  test("returns the new task to Today and surfaces a rejected copy", async () => {
    const original = globalThis.fetch
    let copies = 0
    try {
      globalThis.fetch = async (input, init) => {
        expect(input).toBe("/api/tasks/task-1/duplicate")
        expect(init?.method).toBe("POST")
        expect(init?.headers).toBeUndefined()
        return ++copies === 1
          ? Response.json({ id: "task-2" }, { status: 201 })
          : new Response("Access changed", { status: 403 })
      }
      await expect(taskApi.duplicateTask("task-1")).resolves.toEqual({ id: "task-2" })
      await expect(taskApi.duplicateTask("task-1")).rejects.toThrow("API 403")
      expect(copies).toBe(2)
    } finally {
      globalThis.fetch = original
    }
  })
})
