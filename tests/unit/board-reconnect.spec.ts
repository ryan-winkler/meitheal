import { expect, test } from "@playwright/test"

import { registerBoardVerification, verifyOfflineBoard } from "@lib/task-api"
import { activePanelLink, shareWorkLink } from "@lib/work-link"

import { deferred } from "../e2e/_helpers"

const origin = "https://home.example"
const ticket = "/tickets/HOME-42?view=board#comments"
const shared = origin + "/local_meitheal?meitheal=/tickets/HOME-42%3Fview%3Dboard%23comments"

async function withPage(globals: Record<string, unknown>, check: () => Promise<void>) {
  const saved = new Map<string, PropertyDescriptor | undefined>()
  try {
    for (const [name, value] of Object.entries(globals)) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
      Object.defineProperty(globalThis, name, { value, configurable: true })
    }
    await check()
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
}

test("offline verification requires an active page, the original Board and a successful check", async () => {
  const body = { dataset: { workPaused: "" } }
  const documentElement = { dataset: { ingressDenied: "" } }
  const page = new AbortController()
  await withPage({ document: { body, documentElement } }, async () => {
    expect(await verifyOfflineBoard("garden")).toBe(false)
    let checks = 0
    registerBoardVerification("garden", async () => ++checks > 1, page.signal)
    try {
      expect(await verifyOfflineBoard("garage")).toBe(false)
      body.dataset.workPaused = "true"
      expect(await verifyOfflineBoard("garden")).toBe(false)
      body.dataset.workPaused = ""
      documentElement.dataset.ingressDenied = "true"
      expect(await verifyOfflineBoard("garden")).toBe(false)
      documentElement.dataset.ingressDenied = ""
      expect(checks).toBe(0)
      expect(await verifyOfflineBoard("garden")).toBe(false)
      expect(await verifyOfflineBoard("garden")).toBe(true)
      expect(checks).toBe(2)
    } finally {
      page.abort()
    }
    expect(await verifyOfflineBoard("garden")).toBe(false)
  })
})

test("a late result cannot authorize replay after navigation to the same Board", async () => {
  const first = new AbortController()
  const next = new AbortController()
  const pending = deferred<boolean>()
  const document = { body: { dataset: {} }, documentElement: { dataset: {} } }
  await withPage({ document }, async () => {
    try {
      registerBoardVerification("garden", () => pending.promise, first.signal)
      const oldResult = verifyOfflineBoard("garden")
      registerBoardVerification("garden", async () => true, next.signal)
      first.abort()
      pending.resolve(true)
      expect(await oldResult).toBe(false)
      expect(await verifyOfflineBoard("garden")).toBe(true)
    } finally {
      first.abort()
      next.abort()
    }
  })
})

test("Home Assistant reconnect opens the panel root while sharing keeps the ticket and drops the ingress session", async () => {
  const parent = {
    location: new URL("/local_meitheal/?old=1", origin),
    document: { querySelector: (selector: string) => selector === "home-assistant" },
  }
  const window = { parent, __ingress_path: "/api/hassio_ingress/session" }
  await withPage({ window, location: { origin } }, async () => {
    expect(activePanelLink()).toBe(origin + "/local_meitheal")
    expect(await shareWorkLink(ticket, new AbortController().signal)).toBe(shared)
    parent.location.pathname = "/api/hassio_ingress/session"
    expect(activePanelLink()).toBeNull()
    parent.location.href = "https://other.example/local_meitheal"
    expect(activePanelLink()).toBeNull()
    window.__ingress_path = ""
    expect(await shareWorkLink(ticket, new AbortController().signal)).toBe(origin + ticket)
  })
})

test("a sandboxed parent needs a verified installation slug before sharing", async () => {
  const window = {
    __ingress_path: "/api/hassio_ingress/session",
    get parent() { throw new DOMException("Sandboxed", "SecurityError") },
  }
  const requests: string[] = []
  let reachable = false
  const fetch = async (path: string) => {
    requests.push(path)
    if (requests.length === 1) throw new TypeError("Connection lost")
    return Response.json({ addon_slug: "local_meitheal", supervisor_reachable: reachable })
  }
  await withPage({ window, location: { origin }, fetch }, async () => {
    const { signal } = new AbortController()
    expect(activePanelLink()).toBeNull()
    expect(await shareWorkLink(ticket, signal)).toBeNull()
    expect(await shareWorkLink(ticket, signal)).toBeNull()
    reachable = true
    expect(await shareWorkLink(ticket, signal)).toBe(shared)
    expect(requests).toEqual(["/api/health", "/api/health", "/api/health"])
  })
})
