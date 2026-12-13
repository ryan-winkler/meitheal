import { createHash } from "node:crypto"
import { currentBoardScope } from "../helpers/current-board-scope"
import { startCoreRosterFixture } from "../helpers/core-roster-fixture"
import { ensureAgentTokenSchema } from "../../apps/web/src/domains/auth/agent-token-store"
import { UserRepository } from "../../apps/web/src/domains/tasks/persistence/user-repository"
import { scopeCommentOwnerKey } from "../../apps/web/src/domains/tasks/board-scope"
import { resolveAgentAuth } from "../../apps/web/src/lib/agent-token-guard"
import { boardSessionProof } from "../../apps/web/src/lib/named-board-request"
import { runWithIngressTransport } from "../../apps/web/scripts/ingress-transport.mjs"
import { once } from "node:events"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, type APIRequestContext } from "@playwright/test"
import { getPersistenceClient, ensureSchema, resetPersistenceForTests } from "../helpers/persistence-fixture"
import { TaskRepository, type TaskCreationData } from "../../apps/web/src/domains/tasks/persistence/task-repository"
import { CommentMentionRepository } from "../../apps/web/src/domains/tasks/persistence/comment-mention-repository"
import { startTimeEntryForTask } from "../../apps/web/src/domains/pomodoro"
import { PATCH as deferralHandler } from "../../apps/web/src/pages/api/tasks/[id]/deferral"
import { POST as createLinkHandler, DELETE as removeLinkHandler } from "../../apps/web/src/pages/api/tasks/[id]/links"
import { PUT as updateTaskHandler } from "../../apps/web/src/pages/api/tasks/[id]"
import { startCoreFixture } from "../scripts/task-pins-fixture"

function makeTaskData(overrides: Partial<TaskCreationData> = {}): TaskCreationData {
  return {
    id: crypto.randomUUID(),
    title: "Assigned agent security task",
    description: "",
    status: "backlog",
    priority: 2,
    due_date: null,
    labels: "[]",
    framework_payload: "{}",
    parent_id: null,
    area_id: "general",
    custom_fields: "{}",
    start_date: null,
    end_date: null,
    progress: 0,
    color: null,
    task_type: "task",
    assigned_to: null,
    ...overrides,
  }
}

type DbFixture = {
  repo: TaskRepository
  scope: Awaited<ReturnType<typeof currentBoardScope>>
}

const dbTest = test.extend<DbFixture>({
  scope: async ({}, use) => {
    const previousDbUrl = process.env.MEITHEAL_DB_URL
    const dir = mkdtempSync(join(tmpdir(), "meitheal-assigned-sec-"))
    process.env.MEITHEAL_DB_URL = `file:${join(dir, "test.db")}`
    resetPersistenceForTests()
    await ensureSchema()
    // The synthetic task factory names this real Household Area.
    await getPersistenceClient().execute("INSERT INTO areas (id, name, created_at, updated_at) VALUES ('general', 'General', 1, 1)")
    const db = getPersistenceClient()
    const scope = await currentBoardScope(db)
    const users = new UserRepository(db, scope)
    await users.createCustomUser("custom_agent_a", "Agent Alpha", "#6366f1", "agent")
    await users.createCustomUser("custom_agent_b", "Agent Beta", "#10b981", "agent")
    await ensureAgentTokenSchema()
    const stopCore = await startCoreRosterFixture(["owner", "person_1", "person_2"])
    try {
      await use(scope)
    } finally {
      await stopCore()
      db.close()
      resetPersistenceForTests()
      if (previousDbUrl === undefined) delete process.env.MEITHEAL_DB_URL
      else process.env.MEITHEAL_DB_URL = previousDbUrl
      rmSync(dir, { recursive: true, force: true })
    }
  },
  repo: async ({ scope }, use) => { await use(new TaskRepository(getPersistenceClient(), scope)) },
})

function agentLocals(
  assigneeId: string,
  scopes = ["tasks:read", "tasks:write:assigned", "mcp:execute"],
  options?: { tokenId?: string | undefined; tokenName?: string | undefined },
) {
  return {
    agentToken: {
      tokenId: options?.tokenId ?? "tok-1",
      tokenName: options?.tokenName ?? "Agent Alpha",
      scopes,
      assigneeId,
    },
  }
}

dbTest.describe("Assigned-Agent Authorization & Repository Guards", () => {
  dbTest("updateTask expectedAssignedTo rejects concurrent reassignment before version conflict", async ({ repo }) => {
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    const staleBefore = await repo.findById(id)
    // Simulate concurrent reassignment before updateTask commits (which also advances updated_at)
    await repo.updateTask(id, { assigned_to: "custom_agent_b" })

    const res = await repo.updateTask(
      id,
      { status: "in_progress" },
      { expectedAssignedTo: "custom_agent_a", version: { updatedAt: Number(staleBefore!.updated_at) } },
    )
    expect(res).toEqual({ ok: false, errorCode: "assignee_mismatch" })
  })

  dbTest("cascadeCompleteIds and getChildrenIds scope updates to assigned agent only", async ({ repo }) => {
    const parentId = crypto.randomUUID()
    const ownChildId = crypto.randomUUID()
    const otherChildId = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: parentId, assigned_to: "custom_agent_a" }))
    await repo.createTask(makeTaskData({ id: ownChildId, parent_id: parentId, assigned_to: "custom_agent_a" }))
    await repo.createTask(makeTaskData({ id: otherChildId, parent_id: parentId, assigned_to: "custom_agent_b" }))

    const ownIds = await repo.getChildrenIds(parentId, "custom_agent_a")
    expect(ownIds).toEqual([ownChildId])

    const completedIds = await repo.cascadeCompleteIds(parentId, "custom_agent_a")
    expect(completedIds).toEqual([ownChildId])

    const ownChild = await repo.findById(ownChildId)
    const otherChild = await repo.findById(otherChildId)
    expect(ownChild?.status).toBe("complete")
    expect(otherChild?.status).toBe("backlog")
  })

  dbTest("PATCH /api/tasks/[id]/deferral enforces assigned-task ownership", async ({ repo }) => {
    const ownId = crypto.randomUUID()
    const otherId = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: ownId, assigned_to: "custom_agent_a" }))
    await repo.createTask(makeTaskData({ id: otherId, assigned_to: "custom_agent_b" }))

    const otherTask = (await repo.findById(otherId))!
    const deniedRes = await patchDeferral({
      params: { id: otherId },
      request: new Request(`http://localhost/api/tasks/${otherId}/deferral`, {
        method: "PATCH",
        body: JSON.stringify({
          deferred: true,
          updated_at: Number(otherTask.updated_at),
          deferral_revision: otherTask.deferral_revision ?? null,
        }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof patchDeferral>[0])
    expect(deniedRes.status).toBe(404)

    const ownTask = (await repo.findById(ownId))!
    const allowedRes = await patchDeferral({
      params: { id: ownId },
      request: new Request(`http://localhost/api/tasks/${ownId}/deferral`, {
        method: "PATCH",
        body: JSON.stringify({
          deferred: true,
          updated_at: Number(ownTask.updated_at),
          deferral_revision: ownTask.deferral_revision ?? null,
        }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof patchDeferral>[0])
    expect(allowedRes.status).toBe(200)
  })

  dbTest("POST and DELETE /api/tasks/[id]/links require ownership of both endpoints", async ({ repo }) => {
    const ownA = crypto.randomUUID()
    const ownB = crypto.randomUUID()
    const foreign = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: ownA, assigned_to: "custom_agent_a" }))
    await repo.createTask(makeTaskData({ id: ownB, assigned_to: "custom_agent_a" }))
    await repo.createTask(makeTaskData({ id: foreign, assigned_to: "custom_agent_b" }))

    // Agent A cannot link its own task to Agent B's task
    const crossCreate = await postLink({
      params: { id: ownA },
      request: new Request(`http://localhost/api/tasks/${ownA}/links`, {
        method: "POST",
        body: JSON.stringify({ target_task_id: foreign, link_type: "related_to" }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof postLink>[0])
    expect(crossCreate.status).toBe(403)

    // Non-existent target returns 404 for an assigned-only token owning the source task
    const missingRes = await postLink({
      params: { id: ownA },
      request: new Request(`http://localhost/api/tasks/${ownA}/links`, {
        method: "POST",
        body: JSON.stringify({ target_task_id: crypto.randomUUID(), link_type: "related_to" }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof postLink>[0])
    expect(missingRes.status).toBe(404)

    // Agent A can link two tasks both assigned to Agent A
    const ownCreate = await postLink({
      params: { id: ownA },
      request: new Request(`http://localhost/api/tasks/${ownA}/links`, {
        method: "POST",
        body: JSON.stringify({ target_task_id: ownB, link_type: "related_to" }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof postLink>[0])
    expect(ownCreate.status).toBe(201)
    const { id: linkId } = await ownCreate.json()
    expect(await repo.getLinkEndpoints(linkId, ownA)).toEqual({
      source_task_id: ownA,
      target_task_id: ownB,
    })

    // Reassign target endpoint to Agent B; Agent A can no longer delete the cross-boundary link
    await repo.updateTask(ownB, { assigned_to: "custom_agent_b" })
    const crossDelete = await deleteLink({
      params: { id: ownA },
      url: new URL(`http://localhost/api/tasks/${ownA}/links?link_id=${linkId}`),
      request: new Request(`http://localhost/api/tasks/${ownA}/links?link_id=${linkId}`, { method: "DELETE" }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof deleteLink>[0])
    expect(crossDelete.status).toBe(404)
  })

  dbTest("PUT /api/tasks/[id] resets owner to human when reassigning from bot to ha_ user", async ({ repo }) => {
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    await repo.updateTask(id, { owner: "bot:Agent Alpha" })

    const res = await putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: "ha_person_1" }),
      }),
      locals: { hassIsAdmin: true },
    } as unknown as Parameters<typeof putTask>[0])
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.assigned_to).toBe("ha_person_1")
    expect((await repo.findById(id))?.owner).toBe("human")
  })

  dbTest("PUT /api/tasks/[id] acknowledges an agent's retried reassignment and still refuses other writes", async ({ repo }) => {
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    const reassign = (requestId?: string) => putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: "ha_person_1", ...(requestId ? { request_id: requestId } : {}) }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0])

    const first = await reassign("db-reassign-1")
    expect(first.status).toBe(200)
    await expect.poll(async () => (await repo.getActivityLog(id, 10, 0)).activity
      .some((entry) => entry.field === "assigned_to" && entry.new_value === "ha_person_1" && entry.correlation_id === "db-reassign-1")).toBe(true)

    const retry = await reassign("db-reassign-1")
    expect(retry.status).toBe(200)
    expect((await retry.json()).assigned_to).toBe("ha_person_1")

    const unboundRetry = await reassign()
    expect(unboundRetry.status).toBe(404)

    const mismatchedRetry = await reassign("db-reassign-2")
    expect(mismatchedRetry.status).toBe(404)

    const writeOnlyRetry = await putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: "ha_person_1", request_id: "db-reassign-1" }),
      }),
      locals: agentLocals("custom_agent_a", ["tasks:write:assigned"]),
    } as unknown as Parameters<typeof putTask>[0])
    expect(writeOnlyRetry.status).toBe(200)
    const writeOnlyBody = await writeOnlyRetry.json()
    expect(writeOnlyBody).toEqual({ id, ticket_key: "MTH-1", assigned_to: "ha_person_1" })
    expect(writeOnlyBody.title).toBeUndefined()

    const otherWrite = await putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ title: "Agent edit after giving the task away" }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0])
    expect(otherWrite.status).toBe(404)

    const strangerRetry = await putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: "ha_person_1", request_id: "db-reassign-1" }),
      }),
      locals: agentLocals("custom_agent_b"),
    } as unknown as Parameters<typeof putTask>[0])
    expect(strangerRetry.status).toBe(404)
  })

  dbTest("PUT /api/tasks/[id] acknowledges a retried reassignment when its activity log entry was never written", async ({ repo }) => {
    const client = getPersistenceClient()
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    // An earlier hand-off to someone else is the newest assignment entry the log will ever hold.
    await repo.logActivity(id, [{ field: "assigned_to", oldValue: "ha_person_2", newValue: "custom_agent_a" }], {
      actor: "user", actor_type: "user",
    })
    const reassign = (requestId: string, agent = "custom_agent_a") => putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: "ha_person_1", request_id: requestId }),
      }),
      locals: agentLocals(agent),
    } as unknown as Parameters<typeof putTask>[0])
    const receipts = async () => (await client.execute({
      sql: "SELECT request_id, response_payload FROM integration_attempts WHERE integration = 'task.reassignment' AND task_id = ?",
      args: [id],
    })).rows

    // A refused hand-off leaves no receipt behind.
    expect((await reassign("db-atomic-1", "custom_agent_b")).status).toBe(404)
    expect(await receipts()).toHaveLength(0)

    const taskBeforeFailure = await repo.findById(id)
    const historyBeforeFailure = await repo.getActivityLog(id, 10, 0)
    await client.execute(`CREATE TRIGGER fail_assignment_activity BEFORE INSERT ON task_activity_log
      WHEN NEW.field = 'assigned_to' BEGIN SELECT RAISE(ABORT, 'activity log unavailable'); END`)
    try {
      await expect(reassign("db-atomic-1")).rejects.toThrow("activity log unavailable")
      expect(await repo.findById(id)).toEqual(taskBeforeFailure)
      expect(await receipts()).toHaveLength(0)
      expect(await repo.getActivityLog(id, 10, 0)).toEqual(historyBeforeFailure)
    } finally {
      await client.execute("DROP TRIGGER fail_assignment_activity")
    }

    const successful = await reassign("db-atomic-1")
    expect(successful.status).toBe(200)
    expect((await successful.json()).assigned_to).toBe("ha_person_1")
    await client.execute({
      sql: "DELETE FROM task_activity_log WHERE task_id=? AND field='assigned_to' AND new_value='ha_person_1'",
      args: [id],
    })
    // A historical hole in activity cannot break its independently committed receipt.
    expect((await repo.getActivityLog(id, 10, 0)).activity
      .some((entry) => entry.field === "assigned_to" && entry.new_value === "ha_person_1")).toBe(false)
    expect((await receipts()).map(row => ({
      requestId: row.request_id, payload: JSON.parse(String(row.response_payload)),
    }))).toEqual([{ requestId: "db-atomic-1", payload: expect.objectContaining({
      id, assigned_to: "ha_person_1", inputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    }) }])

    const retry = await reassign("db-atomic-1")
    expect(retry.status).toBe(200)
    expect((await retry.json()).assigned_to).toBe("ha_person_1")

    expect((await reassign("db-atomic-2")).status).toBe(404)
    expect((await reassign("db-atomic-1", "custom_agent_b")).status).toBe(404)

    // Once the task moves on, the old receipt no longer describes it.
    await repo.updateTask(id, { assigned_to: "ha_person_2" })
    expect((await reassign("db-atomic-1")).status).toBe(404)
  })

  dbTest("updateTask saves a reassignment receipt only when the update applies, and keeps the activity event on a repeat", async ({ repo }) => {
    const client = getPersistenceClient()
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    const receipt = { key: `token:custom_agent_a:${id}:repeat-1`, requestId: "repeat-1", assignedTo: "ha_person_1" }
    const activity = { kind: "agent" as const, personKey: "custom_agent_a" }
    const count = async (sql: string) => Number((await client.execute({ sql, args: [id] })).rows[0]!.n)
    const receiptCount = () => count("SELECT count(*) AS n FROM integration_attempts WHERE integration = 'task.reassignment' AND task_id = ?")
    const eventCount = () => count("SELECT count(*) AS n FROM task_activity_log WHERE task_id = ? AND field = 'activity'")

    const refused = await repo.updateTask(id, { assigned_to: "ha_person_1" }, {
      expectedAssignedTo: "custom_agent_b", reassignmentReceipt: receipt, activity,
    })
    expect(refused).toEqual({ ok: false, errorCode: "assignee_mismatch" })
    expect(await receiptCount()).toBe(0)
    expect(await eventCount()).toBe(0)

    for (const round of [1, 2]) {
      const applied = await repo.updateTask(id, { assigned_to: "ha_person_1" }, {
        expectedAssignedTo: "custom_agent_a", reassignmentReceipt: receipt, activity,
      })
      expect(applied.ok).toBe(true)
      expect(await receiptCount()).toBe(1)
      // Reusing a receipt key must not make the batch discard its own activity event.
      expect(await eventCount()).toBe(round)
      await repo.updateTask(id, { assigned_to: "custom_agent_a" })
    }
  })

  dbTest("PUT /api/tasks/[id] records null destination on unassign and handles legacy or corrupt receipt payloads", async ({ repo }) => {
    const client = getPersistenceClient()
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    const unassign = (requestId: string) => putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: null, request_id: requestId }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0])

    const taskBeforeFailure = await repo.findById(id)
    const historyBeforeFailure = await repo.getActivityLog(id, 10, 0)
    const receiptsForTask = () => client.execute({
      sql: "SELECT idempotency_key, response_payload FROM integration_attempts WHERE integration='task.reassignment' AND task_id=?",
      args: [id],
    })
    await client.execute(`CREATE TRIGGER fail_unassign_activity BEFORE INSERT ON task_activity_log
      WHEN NEW.field = 'assigned_to' BEGIN SELECT RAISE(ABORT, 'activity log unavailable'); END`)
    try {
      await expect(unassign("db-unassign-1")).rejects.toThrow("activity log unavailable")
      expect(await repo.findById(id)).toEqual(taskBeforeFailure)
      expect((await receiptsForTask()).rows).toEqual([])
      expect(await repo.getActivityLog(id, 10, 0)).toEqual(historyBeforeFailure)
    } finally {
      await client.execute("DROP TRIGGER fail_unassign_activity")
    }

    const successful = await unassign("db-unassign-1")
    expect(successful.status).toBe(200)
    expect((await successful.json()).assigned_to).toBeNull()
    await client.execute({ sql: "DELETE FROM task_activity_log WHERE task_id=? AND field='assigned_to' AND new_value IS NULL", args: [id] })

    const receiptRows = await receiptsForTask()
    expect(receiptRows.rows.map(row => JSON.parse(String(row.response_payload)))).toEqual([
      expect.objectContaining({ id, assigned_to: null, inputDigest: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    ])
    expect((await unassign("db-unassign-1")).status).toBe(200)

    const key = String(receiptRows.rows[0]!.idempotency_key)
    const rejectUnprovableReceipt = async () => {
      const taskBefore = await repo.findById(id)
      const historyBefore = await repo.getActivityLog(id, 10, 0)
      const receiptsBefore = (await receiptsForTask()).rows
      expect((await unassign("db-unassign-1")).status).toBe(404)
      expect(await repo.findById(id)).toEqual(taskBefore)
      expect(await repo.getActivityLog(id, 10, 0)).toEqual(historyBefore)
      expect((await receiptsForTask()).rows).toEqual(receiptsBefore)
    }
    // Null and malformed historical receipt payloads cannot establish an exact replay.
    await client.execute({ sql: "UPDATE integration_attempts SET response_payload = NULL WHERE idempotency_key = ?", args: [key] })
    await rejectUnprovableReceipt()

    await client.execute({ sql: "UPDATE integration_attempts SET response_payload = '{corrupt' WHERE idempotency_key = ?", args: [key] })
    await rejectUnprovableReceipt()

    await repo.logActivity(id, [{ field: "assigned_to", oldValue: "custom_agent_a", newValue: "ha_person_2" }], {
      actor: "user", actor_type: "user",
    })
    await rejectUnprovableReceipt()

  })

  dbTest("PUT /api/tasks/[id] rejects non-object JSON bodies and empty or whitespace assigned_to on retry", async ({ repo }) => {
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    const sendRaw = (raw: string) => putTask({
      params: { id },
      request: new Request(`http://localhost/api/tasks/${id}`, { method: "PUT", body: raw }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0])

    for (const invalidBody of ["{bad", "null", "[]", "\"text\"", "42"]) {
      const res = await sendRaw(invalidBody)
      expect(res.status).toBe(400)
    }
    const unassignedOtherId = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: unassignedOtherId, assigned_to: null }))
    expect((await putTask({
      params: { id: unassignedOtherId },
      request: new Request(`http://localhost/api/tasks/${unassignedOtherId}`, { method: "PUT", body: "{bad" }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0])).status).toBe(400)

    for (const badVersion of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "123", true, {}, []]) {
      expect((await sendRaw(JSON.stringify({ assigned_to: "ha_person_1", request_id: "bad-ver", updated_at: badVersion }))).status).toBe(400)
    }
    expect((await sendRaw(JSON.stringify({ assigned_to: "" }))).status).toBe(400)
    expect((await sendRaw(JSON.stringify({ assigned_to: "   " }))).status).toBe(400)
    expect((await sendRaw(JSON.stringify({ assigned_to: "x".repeat(256) }))).status).toBe(400)
    expect((await sendRaw(JSON.stringify({ assigned_to: 123 }))).status).toBe(400)

    const unassigned = await sendRaw(JSON.stringify({ assigned_to: null, request_id: "unassign-valid-1" }))
    expect(unassigned.status).toBe(200)
    expect((await sendRaw(JSON.stringify({ assigned_to: "", request_id: "unassign-valid-1" }))).status).toBe(404)
    expect((await sendRaw(JSON.stringify({ assigned_to: "   ", request_id: "unassign-valid-1" }))).status).toBe(404)
    expect((await sendRaw(JSON.stringify({ assigned_to: 123, request_id: "unassign-valid-1" }))).status).toBe(404)
    for (const badVersion of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "123", true, {}, []]) {
      expect((await sendRaw(JSON.stringify({ assigned_to: null, request_id: "unassign-valid-1", updated_at: badVersion }))).status).toBe(400)
    }
    expect((await sendRaw(JSON.stringify({ assigned_to: null, request_id: "unassign-valid-1" }))).status).toBe(200)
  })

  dbTest("PUT /api/tasks/[id] blocks cross-token, broad-scope, mismatched-receipt, and round-trip stale replays", async ({ repo }) => {
    const client = getPersistenceClient()
    const id1 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id1, assigned_to: "custom_agent_a" }))
    const putWith = (
      taskId: string,
      payload: Record<string, unknown>,
      opts?: { assignee?: string; scopes?: string[]; tokenId?: string; tokenName?: string },
    ) => putTask({
      params: { id: taskId },
      request: new Request(`http://localhost/api/tasks/${taskId}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      }),
      locals: agentLocals(
        opts?.assignee ?? "custom_agent_a",
        opts?.scopes ?? ["tasks:read", "tasks:write:assigned"],
        { tokenId: opts?.tokenId, tokenName: opts?.tokenName },
      ),
    } as unknown as Parameters<typeof putTask>[0])

    const assertUnprovable = async (taskId: string, payload: Record<string, unknown>) => {
      const taskBefore = await repo.findById(taskId)
      const historyBefore = await repo.getActivityLog(taskId, 25, 0)
      const receiptsForTask = () => client.execute({
        sql: "SELECT * FROM integration_attempts WHERE integration='task.reassignment' AND task_id=?",
        args: [taskId],
      })
      const receiptsBefore = (await receiptsForTask()).rows
      expect((await putWith(taskId, payload)).status).toBe(404)
      expect(await repo.findById(taskId)).toEqual(taskBefore)
      expect(await repo.getActivityLog(taskId, 25, 0)).toEqual(historyBefore)
      expect((await receiptsForTask()).rows).toEqual(receiptsBefore)
    }

    expect((await putWith(id1, { assigned_to: "ha_person_1", request_id: "cross-1" })).status).toBe(200)
    // Sibling token bound to same assignee and name cannot replay tok-1's request_id
    expect((await putWith(id1, { assigned_to: "ha_person_1", request_id: "cross-1" }, {
      tokenId: "tok-2", tokenName: "Agent Alpha",
    })).status).toBe(404)

    // A receipt must contain a valid destination and current proof.
    await client.execute({
      sql: "UPDATE integration_attempts SET response_payload = 'null' WHERE task_id = ? AND request_id = 'cross-1'",
      args: [id1],
    })
    await assertUnprovable(id1, { assigned_to: "ha_person_1", request_id: "cross-1" })
    await client.execute({
      sql: "UPDATE integration_attempts SET response_payload = '{\"assigned_to\":42}' WHERE task_id = ? AND request_id = 'cross-1'",
      args: [id1],
    })
    await assertUnprovable(id1, { assigned_to: "ha_person_1", request_id: "cross-1" })

    // Existing receipt with mismatched destination never falls through to activityMatches
    await client.execute({
      sql: "UPDATE integration_attempts SET response_payload = '{\"assigned_to\":\"ha_person_2\"}' WHERE task_id = ? AND request_id = 'cross-1'",
      args: [id1],
    })
    await assertUnprovable(id1, { assigned_to: "ha_person_1", request_id: "cross-1" })

    // Incomplete or timestamp-superseded receipt is also refused
    await client.execute({
      sql: "UPDATE integration_attempts SET response_payload = '{\"assigned_to\":\"ha_person_1\"}', status = 'pending' WHERE task_id = ? AND request_id = 'cross-1'",
      args: [id1],
    })
    await assertUnprovable(id1, { assigned_to: "ha_person_1", request_id: "cross-1" })
    await client.execute({
      sql: "UPDATE integration_attempts SET status = 'completed', updated_at = 1 WHERE task_id = ? AND request_id = 'cross-1'",
      args: [id1],
    })
    await repo.logActivity(id1, [{ field: "assigned_to", oldValue: "ha_person_2", newValue: "ha_person_1" }], {
      actor: "user", actor_type: "user",
    })
    await assertUnprovable(id1, { assigned_to: "ha_person_1", request_id: "cross-1" })

    // Round-trip via repo.updateTask invalidates prior receipt atomically
    const id2 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id2, assigned_to: "custom_agent_a" }))
    expect((await putWith(id2, { assigned_to: "ha_person_1", request_id: "roundtrip-1" })).status).toBe(200)
    await repo.updateTask(id2, { assigned_to: "ha_person_2" })
    await repo.updateTask(id2, { assigned_to: "ha_person_1" })
    await assertUnprovable(id2, { assigned_to: "ha_person_1", request_id: "roundtrip-1" })

    // Broad tasks:write token reassignment cannot be replayed by assigned-only token even with matching tokenName
    const id3 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id3, assigned_to: "custom_agent_a" }))
    expect((await putWith(id3, { assigned_to: "ha_person_1", request_id: "broad-1" }, {
      scopes: ["tasks:write"], tokenId: "tok-broad", tokenName: "Agent Alpha",
    })).status).toBe(200)
    await assertUnprovable(id3, { assigned_to: "ha_person_1", request_id: "broad-1" })

    // Actor names and matching historical activity cannot establish receipt ownership.
    const id4 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id4, assigned_to: "custom_agent_a" }))
    await repo.updateTask(id4, { assigned_to: "ha_person_1" })
    await repo.logActivity(id4, [{ field: "assigned_to", oldValue: "custom_agent_a", newValue: "ha_person_1" }], {
      actor: "Agent Alpha", actor_type: "agent", correlation_id: "legacy-1",
    })
    await assertUnprovable(id4, { assigned_to: "ha_person_1", request_id: "legacy-1" })
    expect((await putWith(id4, { assigned_to: "ha_person_1", request_id: "legacy-1" }, {
      tokenId: "tok-beta", tokenName: "Agent Beta",
    })).status).toBe(404)

    // Exercise a valid self-reassignment and an unproven historical unassign.
    const id4b = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id4b, assigned_to: "custom_agent_a" }))
    expect((await putWith(id4b, { assigned_to: "custom_agent_a", request_id: "self-noop" })).status).toBe(200)
    await repo.updateTask(id4b, { assigned_to: null })
    await repo.logActivity(id4b, [{ field: "assigned_to", oldValue: "custom_agent_a", newValue: "" }], {
      actor: "Agent Alpha", actor_type: "agent", correlation_id: "legacy-null",
    })
    await assertUnprovable(id4b, { assigned_to: null, request_id: "legacy-null" })

    // Multi-hop workflow sharing a single request_id allows each token to retry its own committed hand-off
    const id5 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id5, assigned_to: "custom_agent_a" }))
    expect((await putWith(id5, { assigned_to: "custom_agent_b", request_id: "wf-1" })).status).toBe(200)
    expect((await putWith(id5, { assigned_to: "ha_person_1", request_id: "wf-1" }, {
      assignee: "custom_agent_b", tokenId: "tok-2", tokenName: "Agent Beta",
    })).status).toBe(200)
    expect((await putWith(id5, { assigned_to: "ha_person_1", request_id: "wf-1" }, {
      assignee: "custom_agent_b", tokenId: "tok-2", tokenName: "Agent Beta",
    })).status).toBe(200)
    expect((await putWith(id5, { assigned_to: "ha_person_1", request_id: "wf-1" }, {
      assignee: "custom_agent_b", tokenId: "tok-3", tokenName: "Agent Beta",
    })).status).toBe(404)
    await repo.updateTask(id5, { assigned_to: "custom_agent_b" })
    await assertUnprovable(id5, { assigned_to: "custom_agent_b", request_id: "wf-1" })

    // Broad token followed by assigned token sharing request_id still allows assigned token retry
    const id6 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id6, assigned_to: "custom_agent_a" }))
    expect((await putWith(id6, { assigned_to: "custom_agent_b", request_id: "wf-2" }, {
      scopes: ["tasks:write"], tokenId: "tok-broad", tokenName: "Agent Broad",
    })).status).toBe(200)
    expect((await putWith(id6, { assigned_to: "ha_person_1", request_id: "wf-2" }, {
      assignee: "custom_agent_b", tokenId: "tok-2", tokenName: "Agent Beta",
    })).status).toBe(200)
    expect((await putWith(id6, { assigned_to: "ha_person_1", request_id: "wf-2" }, {
      assignee: "custom_agent_b", tokenId: "tok-2", tokenName: "Agent Beta",
    })).status).toBe(200)

    // Assign from null then hand off, plus delayed prior logActivity timestamp alignment
    const id7 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id7, assigned_to: null }))
    const dispatcherRes = await putWith(id7, { assigned_to: "custom_agent_a" }, {
      scopes: ["tasks:read", "tasks:write"], tokenId: "tok-broad", tokenName: "Dispatcher",
    })
    expect(dispatcherRes.status).toBe(200)
    const dispatcherBody = await dispatcherRes.json()
    expect((await putWith(id7, { assigned_to: "ha_person_1", request_id: "null-to-agent-1" })).status).toBe(200)
    await repo.logActivity(id7, [{ field: "assigned_to", oldValue: null, newValue: "custom_agent_a" }], {
      actor: "Dispatcher", actor_type: "agent", createdAt: Number(dispatcherBody.updated_at),
    })
    expect((await putWith(id7, { assigned_to: "ha_person_1", request_id: "null-to-agent-1" })).status).toBe(200)

    // Direct updateTask from null assignee and legacy activity row with NULL old_value/new_value
    const id7b = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id7b, assigned_to: null }))
    await repo.updateTask(id7b, { assigned_to: "custom_agent_a" })
    const assignLogs = await client.execute({ sql: "SELECT old_value,new_value FROM task_activity_log WHERE task_id=? AND field='assigned_to'", args: [id7b] })
    expect(assignLogs.rows).toEqual([])

    // Preserve historical NULL activity values while withholding unproven replay.
    const id8 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id8, assigned_to: null }))
    await client.execute({
      sql: "INSERT INTO task_activity_log (task_id, field, old_value, new_value, actor, actor_type, event_type, summary, correlation_id, created_at) VALUES (?, 'assigned_to', NULL, NULL, 'Dispatcher', 'agent', 'field_change', 'unassigned', NULL, ?)",
      args: [id8, Date.now()],
    })
    const probeNull = await client.execute({ sql: "SELECT old_value,new_value FROM task_activity_log WHERE task_id=? AND field='assigned_to'", args: [id8] })
    expect(probeNull.rows).toEqual([{ old_value: null, new_value: null }])
    await assertUnprovable(id8, { assigned_to: null, request_id: "missing" })
  })

  dbTest("PUT /api/tasks/[id] acknowledges concurrent in-flight retry hitting assignee_mismatch", async ({ repo }) => {
    const id1 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id1, assigned_to: "custom_agent_a" }))
    const reassign = (taskId: string, requestId: string) => putTask({
      params: { id: taskId },
      request: new Request(`http://localhost/api/tasks/${taskId}`, {
        method: "PUT",
        body: JSON.stringify({ assigned_to: "ha_person_1", request_id: requestId }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0])

    const [first, second] = await Promise.all([reassign(id1, "race-1"), reassign(id1, "race-1")])
    expect([first.status, second.status]).toEqual([200, 200])
    expect((await first.json()).assigned_to).toBe("ha_person_1")
    expect((await second.json()).assigned_to).toBe("ha_person_1")

    const id2 = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id: id2, assigned_to: "custom_agent_a" }))
    let signalEditAtWriter!: () => void
    let resumeEdit!: () => void
    const editAtWriter = new Promise<void>(resolve => { signalEditAtWriter = resolve })
    const releaseEdit = new Promise<void>(resolve => { resumeEdit = resolve })
    const originalUpdate = TaskRepository.prototype.updateTask
    let guardedFailure: unknown
    TaskRepository.prototype.updateTask = async function (...args: Parameters<TaskRepository["updateTask"]>) {
      if (args[0] === id2 && args[1].title === "Should fail assignee_mismatch") {
        // The route has admitted the old assignee. Hold only this edit before
        // its real SQL writer, allowing the normal handoff to commit first.
        expect(args[2]?.expectedAssignedTo).toBe("custom_agent_a")
        signalEditAtWriter()
        await releaseEdit
        try {
          return await originalUpdate.apply(this, args)
        } catch (error) {
          guardedFailure = error
          throw error
        }
      }
      return originalUpdate.apply(this, args)
    }
    const concurrentEdit = Promise.resolve(putTask({
      params: { id: id2 },
      request: new Request(`http://localhost/api/tasks/${id2}`, {
        method: "PUT",
        body: JSON.stringify({ title: "Should fail assignee_mismatch" }),
      }),
      locals: agentLocals("custom_agent_a"),
    } as unknown as Parameters<typeof putTask>[0]))
    try {
      await Promise.race([
        editAtWriter,
        concurrentEdit.then(() => { throw new Error("Edit completed before entering the expected guarded writer") }),
      ])
      const handoff = await reassign(id2, "race-2")
      expect(handoff.status).toBe(200)
      expect((await repo.findById(id2))?.assigned_to).toBe("ha_person_1")
      resumeEdit()
      expect((await concurrentEdit).status).toBe(404)
      expect(guardedFailure).toMatchObject({ errorCode: "unavailable" })
      expect((await repo.findById(id2))?.title).toBe("Assigned agent security task")
    } finally {
      resumeEdit()
      await concurrentEdit.catch(() => {})
      TaskRepository.prototype.updateTask = originalUpdate
    }
  })

  dbTest("atomic sub-route guards reject mismatched assignees in SQL without TOCTOU", async ({ repo, scope }) => {
    const id = crypto.randomUUID()
    await repo.createTask(makeTaskData({ id, assigned_to: "custom_agent_a" }))
    const initial = await repo.findById(id)
    const ownerKey = scopeCommentOwnerKey(scope)
    if (!ownerKey) throw new Error("Fixture must have comment ownership")

    const cOk = await repo.addCommentChecked(id, "Initial note", "Agent Alpha", ownerKey, false, "custom_agent_a")
    expect(cOk.state).toBe("created")
    const commentId = Number(cOk.state === "created" ? cOk.comment.id : 0)

    // Reassign atomically before subsequent sub-route mutations
    await repo.updateTask(id, { assigned_to: "custom_agent_b" })

    const cDeny = await repo.addCommentChecked(id, "Late note", "Agent Alpha", ownerKey, false, "custom_agent_a")
    expect(cDeny).toEqual({ state: "assignee_mismatch" })

    const editDeny = await new CommentMentionRepository(getPersistenceClient(), scope).editChecked(
      id, commentId, ownerKey, "Edited late", [], "custom_agent_a",
    )
    expect(editDeny).toEqual({ state: "assignee_mismatch" })

    const timeDeny = await startTimeEntryForTask(scope, id, "custom_agent_a")
    expect(timeDeny).toEqual({ ok: false, errorCode: "assignee_mismatch" })

    const deferDeny = await repo.setDeferral(
      id,
      true,
      { updatedAt: Number(initial!.updated_at), revision: (initial!.deferral_revision as string | null) ?? null },
      { id: "tok-1", type: "agent", requestId: "req-1" },
      "custom_agent_a",
    )
    expect(deferDeny).toEqual({ ok: false, errorCode: "assignee_mismatch" })
  })
})

function securedRoute(handler: typeof updateTaskHandler): typeof updateTaskHandler {
  return async context => {
    const url = new URL(context.request.url)
    const requested = context.locals.agentToken
    if (requested) {
      const db = getPersistenceClient()
      const tokenHash = createHash("sha256").update("assignment-fixture:" + requested.tokenId).digest("hex")
      const secret = "mth_" + tokenHash
      const storedHash = createHash("sha256").update(secret).digest("hex")
      const operations = ["read", "create", "edit", "move", "assign", "complete", "reopen", "delete"]
        .map(action => ({ resource: "task", action }))
      await db.batch([
        { sql: "INSERT INTO agent_tokens (id,name,token_hash,token_prefix,scopes,assignee_id,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,scopes=excluded.scopes,assignee_id=excluded.assignee_id",
          args: [requested.tokenId, requested.tokenName, storedHash, secret.slice(0, 12), JSON.stringify(requested.scopes), requested.assigneeId ?? null, new Date().toISOString()] },
        { sql: "INSERT INTO board_access_grants (board_id,principal_type,principal_id,role,authority_limits) VALUES ('household','agent',?,'service',?) ON CONFLICT DO NOTHING",
          args: [requested.tokenId, JSON.stringify({ operations })] },
      ], "write")
      const credential = await resolveAgentAuth(new Request(url, { headers: { authorization: "Bearer " + secret } }))
      if (!credential) throw new Error("Agent proof did not authenticate")
      return handler({ ...context, url, locals: { ...context.locals, agentToken: credential } })
    }
    const headers = new Headers(context.request.headers)
    headers.set("x-meitheal-board-session", boardSessionProof("owner"))
    const request = new Request(context.request, { headers })
    const transport = { peer: "172.30.32.2", fromSupervisor: true, identityHeadersSafe: true, configuredPath: "/api/hassio_ingress/test" }
    return runWithIngressTransport(transport, () => handler({
      ...context, url, request, locals: { ...context.locals, behindIngress: true, hassUserId: "owner" },
    }))
  }
}

const patchDeferral = securedRoute(deferralHandler)
const postLink = securedRoute(createLinkHandler)
const deleteLink = securedRoute(removeLinkHandler)
const putTask = securedRoute(updateTaskHandler)

test.describe("Live Built HTTP & MCP Assigned-Agent Contract", () => {
  test.skip(process.env.MEITHEAL_TEST_BROWSER !== "1", "Requires built App and Core ingress fixture")

  test("listMyTasks unwraps tasks, handBackTask comments before unassigning, and routes enforce ownership", async ({ playwright }) => {
    const work = await mkdtemp(join(tmpdir(), "meitheal-assigned-http-"))
    const child = startCoreFixture(work, true)
    child.stdout?.resume()
    child.stderr?.resume()
    let adminCtx: APIRequestContext | undefined
    let agentCtx: APIRequestContext | undefined
    let directCtx: APIRequestContext | undefined

    try {
      const [info] = await once(child, "message", { signal: AbortSignal.timeout(10_000) })
      const origin = `http://127.0.0.1:${info.port}`
      const p = (path: string) => info.configuredPath + path

      const auth = { origin, cookie: "feedback-fixture=admin" }
      const bootstrap = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: auth })
      try {
        const boards = await bootstrap.get(p("/api/boards"))
        expect(boards.ok()).toBe(true)
        const session = boards.headers()["x-meitheal-board-session"]
        if (!session) throw new Error("Core fixture owner did not receive a Board session")
        adminCtx = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: {
          ...auth, "x-meitheal-board-id": "household", "x-meitheal-board-session": session,
        } })
      } finally {
        await bootstrap.dispose()
      }

      const agentARes = await adminCtx.post(p("/api/users/custom"), { data: { name: "Agent Alpha", kind: "agent" } })
      expect(agentARes.status()).toBe(201)
      const agentA = await agentARes.json()

      const agentBRes = await adminCtx.post(p("/api/users/custom"), { data: { name: "Agent Beta", kind: "agent" } })
      expect(agentBRes.status()).toBe(201)
      const agentB = await agentBRes.json()

      const tokRes = await adminCtx.post(p("/api/agent-tokens"), {
        data: {
          name: "Agent Alpha Assigned",
          assignee_id: agentA.id,
          scopes: ["mcp:execute", "tasks:read", "tasks:write:assigned"],
        },
      })
      expect(tokRes.status()).toBe(201)
      const { token } = await tokRes.json()

      const parentRes = await adminCtx.post(p("/api/tasks"), {
        data: { title: "Alpha Parent Task", assigned_to: agentA.id },
      })
      expect(parentRes.status()).toBe(201)
      const parentTask = await parentRes.json()

      const ownChildRes = await adminCtx.post(p("/api/tasks"), {
        data: { title: "Alpha Subtask", parent_id: parentTask.id, assigned_to: agentA.id },
      })
      expect(ownChildRes.status()).toBe(201)
      const ownChild = await ownChildRes.json()

      const ownChild2Res = await adminCtx.post(p("/api/tasks"), {
        data: { title: "Alpha Cascade Subtask", parent_id: parentTask.id, assigned_to: agentA.id },
      })
      expect(ownChild2Res.status()).toBe(201)
      const ownChild2 = await ownChild2Res.json()

      const foreignChildRes = await adminCtx.post(p("/api/tasks"), {
        data: { title: "Beta Subtask", parent_id: parentTask.id, assigned_to: agentB.id },
      })
      expect(foreignChildRes.status()).toBe(201)
      const foreignChild = await foreignChildRes.json()

      const foreignTaskRes = await adminCtx.post(p("/api/tasks"), {
        data: { title: "Beta Standalone Task", assigned_to: agentB.id },
      })
      expect(foreignTaskRes.status()).toBe(201)
      const foreignTask = await foreignTaskRes.json()

      const memberCookie = { origin, cookie: "feedback-fixture=member" }
      const memberBootstrap = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: memberCookie })
      const memberHeaders = await (async () => {
        try {
          const boards = await memberBootstrap.get(p("/api/boards"))
          expect(boards.ok()).toBe(true)
          const session = boards.headers()["x-meitheal-board-session"]
          if (!session) throw new Error("Core fixture member did not receive a Board session")
          return { ...memberCookie, "x-meitheal-board-id": "household", "x-meitheal-board-session": session }
        } finally { await memberBootstrap.dispose() }
      })()
      agentCtx = await playwright.request.newContext({
        baseURL: origin,
        extraHTTPHeaders: { ...memberHeaders, authorization: `Bearer ${token}`, "content-type": "application/json" },
      })

      // A tool call uses only the scoped agent connection. Ingress also carries a human identity.
      directCtx = await playwright.request.newContext({
        baseURL: origin,
        extraHTTPHeaders: { authorization: `Bearer ${token}`, "x-meitheal-board-id": "household" },
      })
      const directTool = (name: string, args: Record<string, unknown>) => directCtx!.post("/api/mcp", {
        data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      })
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const res = await directTool(name, args)
        expect(res.status()).toBe(200)
        const json = await res.json()
        expect(json.error).toBeUndefined()
        return json.result
      }

      // Assigned agent can read non-sensitive assignee directory via GET /api/users for HA name resolution, but cannot create users
      expect((await agentCtx.get(p("/api/users"))).status()).toBe(200)
      expect((await agentCtx.post(p("/api/users/custom"), { data: { name: "Injected" } })).status()).toBe(403)

      // tools/list hides createTask/reorderTasks from tasks:write:assigned token while keeping assigned-scoped tools
      const listToolsRes = await agentCtx.post(p("/api/mcp"), {
        data: { jsonrpc: "2.0", id: 99, method: "tools/list" },
      })
      expect(listToolsRes.status()).toBe(200)
      const toolNames = ((await listToolsRes.json()).result.tools as Array<{ name: string }>).map(t => t.name)
      expect(toolNames).toContain("listMyTasks")
      expect(toolNames).toContain("handBackTask")
      expect(toolNames).toContain("updateTask")
      expect(toolNames).not.toContain("createTask")
      expect(toolNames).not.toContain("reorderTasks")

      // listMyTasks unwraps { tasks } from GET /api/tasks
      const mine = await rpc("listMyTasks", {})
      expect(mine.isError).toBe(false)
      const minePayload = JSON.parse(mine.content[0].text)
      expect(minePayload.assignee_id).toBe(agentA.id)
      expect(minePayload.count).toBeGreaterThanOrEqual(2)
      expect(minePayload.tasks.some((t: { id: string }) => t.id === parentTask.id)).toBe(true)
      expect(minePayload.tasks.some((t: { id: string }) => t.id === foreignTask.id)).toBe(false)

      // handBackTask with tasks:write:assigned posts comment BEFORE unassigning
      const handback = await rpc("handBackTask", { id: ownChild.id, note: "Ready for human verification" })
      expect(handback.isError).toBe(false)

      const commentsRes = await adminCtx.get(p(`/api/tasks/${ownChild.id}/comments`))
      expect(commentsRes.status()).toBe(200)
      const commentsBody = await commentsRes.json()
      expect(commentsBody.comments.some((c: { content: string }) => c.content.includes("Ready for human verification"))).toBe(true)

      const handedChildRes = await adminCtx.get(p(`/api/tasks/${ownChild.id}`))
      expect(handedChildRes.status()).toBe(200)
      const handedChild = await handedChildRes.json()
      expect(handedChild.assigned_to).toBeNull()

      // Assigned agent cannot link its task to foreignTask
      const badLink = await agentCtx.post(p(`/api/tasks/${parentTask.id}/links`), {
        data: { target_task_id: foreignTask.id, link_type: "related_to" },
      })
      expect(badLink.status()).toBe(403)

      // Missing tasks must still return 404 (not 403) for assigned-only tokens
      const missingComment = await agentCtx.post(p("/api/tasks/missing-task-id/comments"), {
        data: { content: "Should return 404" },
      })
      expect(missingComment.status()).toBe(404)

      // Assigned agent cannot spoof human provenance via PUT owner field
      const spoofOwner = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { title: parentTask.title, owner: "human" },
      })
      expect(spoofOwner.status()).toBe(400)
      const fixture = new DatabaseSync(join(work, "pins.db"), { readOnly: true })
      try {
        expect(fixture.prepare("SELECT owner FROM tasks WHERE id=?").get(parentTask.id)?.owner).toBe("bot:Agent Alpha")
      } finally { fixture.close() }

      // Assigned agent cannot defer foreignTask
      const badDefer = await agentCtx.patch(p(`/api/tasks/${foreignTask.id}/deferral`), {
        data: { deferred: true, updated_at: foreignTask.updated_at, deferral_revision: foreignTask.deferral_revision ?? null },
      })
      expect(badDefer.status()).toBe(404)

      // MCP completeTask preserves the scoped unavailable response for a foreign task
      const deniedCompleteRes = await directTool("completeTask", { id: foreignTask.id })
      expect(deniedCompleteRes.status()).toBe(200)
      const deniedCompleteJson = await deniedCompleteRes.json()
      expect(String(deniedCompleteJson.error?.message ?? "")).toContain("Tool request failed with HTTP 404:")

      // Cascade complete completes Alpha's subtask and leaves Beta's subtask untouched
      const doneRes = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { status: "complete", cascade: true },
      })
      expect(doneRes.status()).toBe(200)
      const ownChild2After = await (await adminCtx.get(p(`/api/tasks/${ownChild2.id}`))).json()
      expect(ownChild2After.status).toBe("complete")
      const foreignAfter = await (await adminCtx.get(p(`/api/tasks/${foreignChild.id}`))).json()
      expect(foreignAfter.status).toBe("pending")

      // Idempotent HTTP retry of agent reassignment succeeds only when bound to the original request_id
      const reassignRes = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { assigned_to: null, request_id: "reassign-retry-1" },
      })
      expect(reassignRes.status()).toBe(200)
      expect((await reassignRes.json()).assigned_to).toBeNull()

      const retryReassignRes = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { assigned_to: null, request_id: "reassign-retry-1" },
      })
      expect(retryReassignRes.status()).toBe(200)
      expect((await retryReassignRes.json()).assigned_to).toBeNull()

      const unboundRetryRes = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { assigned_to: null },
      })
      expect(unboundRetryRes.status()).toBe(404)

      const wrongRequestRetryRes = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { assigned_to: null, request_id: "reassign-retry-other" },
      })
      expect(wrongRequestRetryRes.status()).toBe(404)

      const nonReplayRes = await agentCtx.put(p(`/api/tasks/${parentTask.id}`), {
        data: { title: "Tampered after handoff" },
      })
      expect(nonReplayRes.status()).toBe(404)

      // A write-only token without tasks:read receives only a minimal ack on initial writes, conflicts, and replay
      const writeOnlyTokenRes = await adminCtx.post(p("/api/agent-tokens"), {
        data: { name: "Alpha Write-Only", scopes: ["tasks:write:assigned"], assignee_id: agentA.id },
      })
      expect(writeOnlyTokenRes.status()).toBe(201)
      const { token: writeOnlyToken } = await writeOnlyTokenRes.json()
      const secretBlockerRes = await adminCtx.post(p("/api/tasks"), {
        data: { title: "Secret Blocker Title" },
      })
      expect(secretBlockerRes.status()).toBe(201)
      const secretBlocker = await secretBlockerRes.json()
      const writeOnlyTaskRes = await adminCtx.post(p("/api/tasks"), {
        data: {
          title: "Confidential Handoff Secret",
          description: "Sensitive body",
          assigned_to: agentA.id,
        },
      })
      expect(writeOnlyTaskRes.status()).toBe(201)
      const writeOnlyTask = await writeOnlyTaskRes.json()
      expect((await adminCtx.post(p(`/api/tasks/${writeOnlyTask.id}/links`), {
        data: { target_task_id: secretBlocker.id, link_type: "blocked_by" },
      })).status()).toBe(201)
      const writeOnlyCtx = await playwright.request.newContext({
        baseURL: origin,
        extraHTTPHeaders: { ...memberHeaders, authorization: `Bearer ${writeOnlyToken}`, "content-type": "application/json" },
      })
      try {
        // Non-reassignment PUT with Idempotency-Key must not cache or leak task content
        const blockedConflict = await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          data: { status: "active" },
        })
        expect(blockedConflict.status()).toBe(409)
        const blockedBody = await blockedConflict.json()
        expect(blockedBody.errorCode).toBe("TASK_BLOCKED")
        expect(blockedBody.blocked_by).toBeUndefined()

        const checklistConflict = await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          data: {
            checklists: JSON.stringify([{ text: "New item", done: false }]),
            expected_checklists: JSON.stringify([{ text: "Stale item", done: true }]),
          },
        })
        expect(checklistConflict.status()).toBe(409)
        const checklistBody = await checklistConflict.json()
        expect(checklistBody.code).toBe("checklist_conflict")
        expect(checklistBody.checklists).toBeUndefined()

        const nonHandoffUpdate = await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          headers: { "Idempotency-Key": "write-only-status-key" },
          data: { status: "pending" },
        })
        expect(nonHandoffUpdate.status()).toBe(200)
        expect(nonHandoffUpdate.headers()["idempotency-key-status"]).toBeUndefined()
        expect(await nonHandoffUpdate.json()).toEqual({
          id: writeOnlyTask.id,
          ticket_key: writeOnlyTask.ticket_key ?? null,
          status: "pending",
          assigned_to: agentA.id,
        })

        const firstHandoff = await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          headers: { "Idempotency-Key": "write-only-handoff-idemp" },
          data: { assigned_to: null, request_id: "write-only-handoff-1" },
        })
        expect(firstHandoff.status()).toBe(200)
        expect(firstHandoff.headers()["idempotency-key-status"]).toBeUndefined()
        const firstBody = await firstHandoff.json()
        expect(firstBody).toEqual({
          id: writeOnlyTask.id,
          ticket_key: writeOnlyTask.ticket_key ?? null,
          status: "pending",
          assigned_to: null,
        })
        expect(firstBody.title).toBeUndefined()
        expect(firstBody.description).toBeUndefined()

        // Retry with same request_id + Idempotency-Key works while current, then fails once superseded
        const replayHandoff = await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          headers: { "Idempotency-Key": "write-only-handoff-idemp" },
          data: { assigned_to: null, request_id: "write-only-handoff-1" },
        })
        expect(replayHandoff.status()).toBe(200)
        const replayBody = await replayHandoff.json()
        expect(replayBody).toEqual({
          id: writeOnlyTask.id,
          ticket_key: writeOnlyTask.ticket_key ?? null,
          assigned_to: null,
        })
        expect(replayBody.title).toBeUndefined()
        expect(replayBody.description).toBeUndefined()

        // Supersede the receipt via a subsequent reassignment and confirm Idempotency-Key cannot revive it
        expect((await adminCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          data: { assigned_to: agentA.id },
        })).status()).toBe(200)
        expect((await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          data: { assigned_to: null, request_id: "write-only-handoff-2" },
        })).status()).toBe(200)
        expect((await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          headers: { "Idempotency-Key": "write-only-handoff-idemp" },
          data: { assigned_to: null, request_id: "write-only-handoff-1" },
        })).status()).toBe(404)
        expect((await writeOnlyCtx.put(p(`/api/tasks/${writeOnlyTask.id}`), {
          headers: { "Idempotency-Key": "write-only-status-key" },
          data: { status: "pending" },
        })).status()).toBe(404)
      } finally {
        await writeOnlyCtx.dispose()
      }
    } finally {
      await directCtx?.dispose()
      await agentCtx?.dispose()
      await adminCtx?.dispose()
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit")
        child.kill()
        await stopped
      }
      await rm(work, { recursive: true, force: true })
    }
  })
})
