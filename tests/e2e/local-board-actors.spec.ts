import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { canDisableBoardOwner, enrollOperatorBoards } from "../../apps/web/scripts/local-board-enrollment.mjs"
import { issueBrowserSession, readBrowserSession, setLocalAssignee, type BrowserAccount } from "../../apps/web/src/domains/auth"
import { BoardAccessService, IdentityRepository } from "../../apps/web/src/domains/tasks"
import { validateBoardScope } from "../../apps/web/src/domains/tasks/board-scope"
import { CommentMentionRepository } from "../../apps/web/src/domains/tasks/persistence/comment-mention-repository"
import { NamedBoardRepository } from "../../apps/web/src/domains/tasks/persistence/named-board-repository"
import { TaskDraftRepository } from "../../apps/web/src/domains/tasks/persistence/task-draft-repository"
import { TaskPinRepository } from "../../apps/web/src/domains/tasks/persistence/task-pin-repository"
import { TaskReactionRepository } from "../../apps/web/src/domains/tasks/persistence/task-reaction-repository"
import { verifiedBoardRequestPrincipal } from "../../apps/web/src/lib/board-request-context"
import { commentPersonKey } from "../../apps/web/src/lib/comment-mention-request"
import { boardSessionProof, currentBoardContext } from "../../apps/web/src/lib/named-board-request"
import { canManageSystemSettings } from "../../apps/web/src/lib/settings-security"
import { taskDraftSnapshot } from "../../apps/web/src/lib/task-draft-state"
import { resolveTaskAuthor } from "../../apps/web/src/lib/task-participant"
import { POST as createTask } from "../../apps/web/src/pages/api/tasks/index"
import { ensureSchema, getPersistenceClient, resetPersistenceForTests } from "../helpers/persistence-fixture"

const original = { MEITHEAL_DB_URL: process.env.MEITHEAL_DB_URL, MEITHEAL_MODE: process.env.MEITHEAL_MODE, MEITHEAL_ORIGIN: process.env.MEITHEAL_ORIGIN }
let directory: string
let alex: BrowserAccount
let sam: BrowserAccount

async function signIn(id: string, handle: string, isAdmin: boolean) {
  const db = getPersistenceClient()
  const displayName = handle.toUpperCase()
  await db.execute({
    sql: "INSERT INTO local_accounts(id, handle, display_name, is_admin, password_hash) VALUES (?, ?, ?, ?, 'fixture')",
    args: [id, handle, displayName, Number(isAdmin)]
  })
  const credential = await issueBrowserSession(db, { id, handle, displayName, isAdmin, authVersion: 1 }, "unlimited")
  if (!credential) throw new Error("Missing session")
  return (await readBrowserSession(db, credential))!.account
}

function context(user: BrowserAccount, proof = user.id) {
  const url = new URL("https://home.example/api/tasks")
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-meitheal-board-id": "household", "x-meitheal-board-session": boardSessionProof(proof) },
    body: JSON.stringify({ title: "Bring milk" })
  })
  return { request, url, params: {}, locals: { localAccount: user } } as Parameters<typeof createTask>[0]
}

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "local-board-"))
  process.env.MEITHEAL_DB_URL = "file:" + join(directory, "work.db")
  process.env.MEITHEAL_MODE = "standalone"
  process.env.MEITHEAL_ORIGIN = "https://home.example"
  await ensureSchema()
  alex = await signIn(await enrollOperatorBoards(getPersistenceClient()), "alex", true)
  sam = await signIn(randomUUID(), "sam", false)
})

test.afterEach(async () => {
  resetPersistenceForTests()
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await rm(directory, { recursive: true, force: true })
})

test("only the original local owner adopts Board grants and can invite, revoke and hand off ownership", async () => {
  const db = getPersistenceClient()
  await expect(enrollOperatorBoards(db)).rejects.toThrow("original Board owner")
  const boards = new NamedBoardRepository(db)
  const owner = (await currentBoardContext(context(alex), true))!
  const guest = (await currentBoardContext(context(sam), true))!
  expect(owner.roster.get(sam.id)).toBe("SAM (@sam)")
  expect(await verifiedBoardRequestPrincipal(context(sam, alex.id), true)).toBeNull()
  expect(await verifiedBoardRequestPrincipal({ ...context(sam), locals: {} as App.Locals })).toBeNull()
  expect(canManageSystemSettings(context(alex).request, context(alex).locals)).toBe(true)
  expect(canManageSystemSettings(context(sam).request, context(sam).locals)).toBe(false)
  expect(await boards.findAccess(owner.actor, "household")).toMatchObject({ role: "owner" })
  expect(await boards.findDirectory(guest.actor)).toEqual([])
  expect(await canDisableBoardOwner(db, alex.id)).toBe(false)
  const roles = (role: "viewer" | "member" | "owner") => ({ role, denyCompletion: false, denyDeletion: false })
  const people = [alex.id, sam.id]
  expect((await boards.updateMember(owner.actor, "household", sam.id, roles("viewer"), people)).status).toBe("committed")
  expect(await boards.findAccess(guest.actor, "household")).toMatchObject({ role: "viewer" })
  expect((await createTask(context(sam))).status).toBe(403)
  expect(await boards.updateMember(owner.actor, "household", alex.id, null, people)).toMatchObject({ result: "last-owner" })
  expect((await boards.updateMember(owner.actor, "household", sam.id, roles("owner"), people)).status).toBe("committed")
  expect(await canDisableBoardOwner(db, alex.id)).toBe(true)
  // The roster embedded in the form may be stale by the time the owner submits it.
  await db.execute({ sql: "UPDATE local_accounts SET disabled_at = 1 WHERE id = ?", args: [sam.id] })
  expect(await boards.updateMember(owner.actor, "household", alex.id, null, people)).toMatchObject({ result: "last-owner" })
  expect(await boards.findAccess(guest.actor, "household")).toBeNull()
  expect((await boards.updateMember(owner.actor, "household", sam.id, null, people)).status).toBe("committed")
  await db.execute({ sql: "UPDATE local_accounts SET disabled_at = NULL WHERE id = ?", args: [sam.id] })
  expect(await boards.findDirectory(guest.actor)).toEqual([])
})

test("each person's reactions, mentions, drafts and pins stay separate and revocation invalidates existing scopes", async () => {
  const db = getPersistenceClient()
  const boards = new NamedBoardRepository(db)
  const owner = (await currentBoardContext(context(alex), true))!
  const guest = (await currentBoardContext(context(sam), true))!
  const member = { role: "member", denyCompletion: false, denyDeletion: false } as const
  await boards.updateMember(owner.actor, "household", sam.id, member, [alex.id, sam.id])
  const response = await createTask(context(sam))
  expect(response.status, await response.clone().text()).toBe(201)
  const taskId = String((await response.json()).id)
  const access = new BoardAccessService(db)
  const operation = { resource: "task", action: "edit" } as const
  const a = await access.resolve(owner.actor, "household", operation)
  const b = await access.resolve(guest.actor, "household", operation)
  if (!a.ok || !b.ok) throw new Error("Missing member grant")
  const author = resolveTaskAuthor(context(alex).locals)!
  const other = resolveTaskAuthor(context(sam).locals)!
  const target = { taskId, commentId: null }
  const first = await new TaskReactionRepository(db, a.scope).add(target, "👍", author.author, author.owner!)
  const second = new TaskReactionRepository(db, b.scope)
  expect(await second.remove(target, first!.id, other.owner!)).toBe(false)
  expect(await second.add(target, "👍", other.author, other.owner!)).toBeTruthy()
  expect((await second.list(target, 100, other.owner!))?.groups?.[0]?.count).toBe(2)
  const comments = new CommentMentionRepository(db, a.scope)
  const attempt = { key: randomUUID(), issuedAt: Date.now(), cutoff: 0, rawContent: "Hello" }
  const recipient = commentPersonKey(sam.id)
  expect((await comments.create(taskId, "Hello", author.author, author.owner!, [recipient], attempt, true)).state).toBe("created")
  expect((await new CommentMentionRepository(db, b.scope).page(recipient, null)).rows).toHaveLength(1)
  await new TaskPinRepository(db, a.scope).set(alex.id, taskId, true)
  expect(await new TaskPinRepository(db, b.scope).hasAny(sam.id)).toBe(false)
  const snapshot = taskDraftSnapshot.parse({ version: 1, title: "Private", description: "", taskKind: "standard_action",
    status: "pending", priority: 3, due: "", labels: [], newLabels: [], assignedTo: "", goal: "", recurrence: "",
    isRoutine: false, checklist: { items: [], input: "" }, shopping: { items: [], input: "", quantity: "1", category: "" },
    event: { start: "", end: "", location: "", allDay: false, calendar: "" }, fields: [] })
  const draft = await new TaskDraftRepository(db, a.scope).save(alex.id, { action: "save", expected: null, attemptId: randomUUID(), snapshot })
  expect(draft).toBeTruthy()
  expect((await new TaskDraftRepository(db, b.scope).read(sam.id)).draft).toBeNull()
  await db.execute({ sql: "DELETE FROM local_sessions WHERE id = ?", args: [sam.sessionId] })
  expect((await validateBoardScope(b.scope, db, operation)).ok).toBe(false)
  await expect(boards.create(guest.actor, "Another Board")).rejects.toMatchObject({ errorCode: "stale" })
  expect((await validateBoardScope(a.scope, db, operation)).ok).toBe(true)
})

test("links to task assignees are explicit, unique and independent of Board access", async () => {
  const db = getPersistenceClient()
  const directory = new IdentityRepository(db)
  const person = randomUUID()
  const bot = randomUUID()
  await directory.createCustomUser(person, "Sam", "#343434")
  await directory.createCustomUser(bot, "Robot", "#343434", "agent")
  const link = (target: string, previous: string, assignee: string) =>
    setLocalAssignee(db, alex.id, alex.sessionId, target, previous, assignee)
  const own = async (id: string) => (await directory.listCustomUsersMinimal(id)).filter(row => row.mine === 1)
  expect(await own(sam.id)).toHaveLength(0)
  await expect(setLocalAssignee(db, sam.id, sam.sessionId, sam.id, "", person)).rejects.toThrow("forbidden")
  await link(sam.id, "", person)
  expect(await own(sam.id)).toMatchObject([{ id: person }])
  expect(await own(alex.id)).toHaveLength(0)
  await expect(link(alex.id, "", person)).rejects.toThrow("assignee_changed")
  await expect(link(sam.id, "", "")).rejects.toThrow("assignee_changed")
  await expect(link(sam.id, person, bot)).rejects.toThrow("assignee_changed")
  expect(await own(sam.id)).toMatchObject([{ id: person }])
  const guest = (await currentBoardContext(context(sam), true))!
  expect(await new NamedBoardRepository(db).findDirectory(guest.actor)).toEqual([])
  await link(sam.id, person, "")
  await link(alex.id, "", person)
  await directory.deleteCustomUser(person)
  expect((await db.execute("SELECT * FROM local_assignees")).rows).toHaveLength(0)
})
