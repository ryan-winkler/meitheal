/**
 * Sandboxed Browser Plugin Runtime Host (Lazy-Loaded)
 *
 * Executes enabled Meitheal plugins inside two opaque-origin browser sandboxes:
 *   1. Hidden `<iframe sandbox="allow-scripts">` (`origin: null`, `connect-src 'none'`)
 *      for `plugin.js` — zero DOM, cookie, localStorage, or direct `/api/*` access.
 *   2. Visible `<iframe sandbox="allow-scripts allow-forms">` (`origin: null`, `connect-src 'none'`)
 *      for `index.html` side panels with injected Meitheal CSS theme variables.
 *
 * The host verifies each frame handshake before it accepts the document's
 * message port. RPC calls on that port enforce the manifest permissions.
 */
import { pageLifecycle } from "@lib/page-lifecycle"
import { safeFetch } from "@lib/safe-fetch"
import { showToast } from "@lib/toast"

export interface ClientPluginBundle {
  id: string
  name: string
  version: string
  type: "extension" | "connector"
  permissions: string[]
  hooks: string[]
  sidePanel: boolean
  entryJs: string | null
  iframeHtml: string | null
  iconSvg: string | null
  config: Record<string, unknown>
}

interface ActivePluginInstance {
  bundle: ClientPluginBundle
  runnerFrame: HTMLIFrameElement | null
  runnerToken: string
  runnerPort: MessagePort | null
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>
  nextReqId: number
  headerButtons: Array<{ id: string; label: string }>
}

interface ActivePluginPanel {
  instance: ActivePluginInstance
  frame: HTMLIFrameElement
  token: string
  port: MessagePort | null
  pending: Set<number>
}

const instances = new Map<string, ActivePluginInstance>()
const inspectorSections = new Map<string, { pluginId: string; pluginName: string; id: string; title: string; body: string }>()
let hostAbort: AbortController | null = null
let activePanel: ActivePluginPanel | null = null
let bootInFlight = false

function getErrorRegistry(): Record<string, string> {
  const win = window as unknown as { __meithealPluginErrors?: Record<string, string> }
  if (!win.__meithealPluginErrors || typeof win.__meithealPluginErrors !== "object") {
    win.__meithealPluginErrors = {}
  }
  return win.__meithealPluginErrors
}

const lastErrorAt = new Map<string, number>()

function recordRuntimeError(pluginId: string, rawMessage: unknown): void {
  const message = String(rawMessage ?? "Plugin runtime error")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 180)
  if (!message) return
  const reg = getErrorRegistry()
  const now = Date.now()
  if (reg[pluginId] === message || now - (lastErrorAt.get(pluginId) ?? 0) < 500) return
  lastErrorAt.set(pluginId, now)
  reg[pluginId] = message
  window.dispatchEvent(new CustomEvent("meitheal:plugin-runtime-error", { detail: { pluginId, message } }))
}

export function getPluginRuntimeErrors(): Record<string, string> {
  return { ...getErrorRegistry() }
}

const THEME_TOKENS = [
  "--bg-primary", "--bg-secondary", "--bg-card", "--bg-hover",
  "--text-primary", "--text-secondary", "--border", "--accent",
  "--success", "--warning", "--danger", "--info", "--radius", "--font-sans",
]

const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"
const RUNNER_CSP = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'"

function escapeInlineScript(source: string): string {
  // Prevent `</script>` or `<!--` sequences from closing the runner script block without corrupting `/<\/div>/` regex literals.
  return source.replace(/<\/(?=script)/gi, "<\\/").replace(/<!--/g, "<\\!--")
}

function buildRunnerSrcdoc(entryJs: string, token: string): string {
  const safeCode = escapeInlineScript(entryJs)
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${RUNNER_CSP}"><script>"use strict";
(function(){
  const T=${JSON.stringify(token)};
  let n=1,onInit=null,onMsg=null;
  const pend=new Map(),btns=new Map(),hooks=new Map();
  const send=(()=>{
    const channel=new MessageChannel();
    channel.port1.onmessage=async(ev)=>{
      const m=ev.data;
      if(!m)return;
      if(m.kind==="rpc_res"){const r=pend.get(m.id);if(!r)return;pend.delete(m.id);m.ok?r.res(m.result):r.rej(new Error(m.error||"Host call failed"));return;}
      if(m.kind==="init"){try{if(onInit)await onInit(api);}catch(e){send({kind:"error",message:String(e)});}return;}
      if(m.kind==="button_click"){const fn=btns.get(m.buttonId);if(fn){try{await fn();}catch(e){send({kind:"error",message:String(e)});}}return;}
      if(m.kind==="ui_msg"){try{const result=onMsg?await onMsg(m.payload,api):{ok:false};send({kind:"ui_res",id:m.id,ok:true,result});}catch(e){send({kind:"ui_res",id:m.id,ok:false,error:String(e)});}return;}
      if(m.kind==="hook"){const fn=hooks.get(m.eventName);if(fn){try{await fn(m.payload);}catch{}}}
    };
    window.parent.postMessage({kind:"runner_bridge_ready",token:T},${safeInlineJson(location.origin)},[channel.port2]);
    return channel.port1.postMessage.bind(channel.port1);
  })();
  const rpc=(method,args)=>new Promise((res,rej)=>{const id=n++;pend.set(id,{res,rej});send({kind:"rpc_req",id,method,args});});
  const api=Object.freeze({
    getTasks:(f)=>rpc("tasks.list",[f||{}]),
    getTask:(id)=>rpc("tasks.get",[id]),
    createTask:(i)=>rpc("tasks.create",[i]),
    updateTask:(id,p)=>rpc("tasks.update",[id,p]),
    completeTask:(id)=>rpc("tasks.complete",[id]),
    getBoards:()=>rpc("boards.list",[]),
    registerHeaderButton:(c)=>{if(c&&typeof c.id==="string"&&typeof c.onClick==="function")btns.set(c.id,c.onClick);return rpc("ui.registerHeaderButton",[{id:c?.id||"btn",label:c?.label||"Plugin",icon:c?.icon||"package"}]);},
    openCreateTask:(o)=>rpc("ui.openCreateTask",[o||{}]),
    registerTaskInspectorSection:(c)=>rpc("ui.registerTaskInspectorSection",[c||{}]),
    openSidePanel:()=>rpc("ui.openSidePanel",[]),
    closeSidePanel:()=>rpc("ui.closeSidePanel",[]),
    showToast:(o)=>rpc("ui.showToast",[o]),
    registerHook:(e,fn)=>{if(typeof fn==="function")hooks.set(e,fn);},
    storage:Object.freeze({get:(k)=>rpc("storage.get",[k]),set:(k,v)=>rpc("storage.set",[k,v]),remove:(k)=>rpc("storage.remove",[k])}),
    http:Object.freeze({request:(o)=>rpc("http.request",[o])}),
  });
  window.MeithealPlugin=Object.freeze({
    onInit(fn){onInit=fn;},
    onMessage(fn){onMsg=fn;},
    registerConnector(){},
  });
  try{
${safeCode}
  }catch(e){send({kind:"error",message:String(e)});return;}
  send({kind:"runner_ready"});
})();
</script></head><body></body></html>`
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).split("<").join("\\u003c")
}

function buildSandboxedSrcdoc(rawHtml: string, token: string): string {
  const computed = getComputedStyle(document.documentElement)
  const themeMap: Record<string, string> = {}
  for (const name of THEME_TOKENS) {
    const val = computed.getPropertyValue(name).trim()
    if (val) themeMap[name] = val
  }

  // Parse into an isolated DOM so plugin-supplied CSP <meta> tags can be removed without regexes.
  const doc = new DOMParser().parseFromString(rawHtml, "text/html")
  for (const meta of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
    if (meta.getAttribute("http-equiv")?.trim().toLowerCase() === "content-security-policy") {
      meta.remove()
    }
  }
  const head = doc.head ?? doc.createElement("head")
  if (!head.parentElement) doc.documentElement.prepend(head)

  const cspMeta = doc.createElement("meta")
  cspMeta.setAttribute("http-equiv", "Content-Security-Policy")
  cspMeta.setAttribute("content", SANDBOX_CSP)

  const bridgeScript = doc.createElement("script")
  bridgeScript.textContent =
    `(function(){const T=${safeInlineJson(token)};const V=${safeInlineJson(themeMap)};` +
    `const r=document.documentElement;for(const[k,v]of Object.entries(V))r.style.setProperty(k,v);` +
    `let n=1;const p=new Map(),channel=new MessageChannel(),send=channel.port1.postMessage.bind(channel.port1);` +
    `channel.port1.onmessage=function(e){const d=e.data;if(!d||d.kind!=="meitheal_ui_res")return;const q=p.get(d.id);if(!q)return;p.delete(d.id);d.ok?q.resolve(d.result):q.reject(new Error(d.error||"Plugin call failed"));};` +
    `window.MeithealUI=Object.freeze({send:function(payload){return new Promise(function(resolve,reject){const id=n++;p.set(id,{resolve:resolve,reject:reject});send({kind:"meitheal_ui_req",id:id,payload:payload});});}});` +
    `window.parent.postMessage({kind:"panel_bridge_ready",token:T},${safeInlineJson(location.origin)},[channel.port2]);})();`

  head.prepend(cspMeta, bridgeScript)
  return `<!DOCTYPE html>${doc.documentElement.outerHTML}`
}

function getBoardHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  const boardId = document.querySelector<HTMLMetaElement>('meta[name="meitheal-work-board"]')?.content
  const session = document.querySelector<HTMLMetaElement>('meta[name="meitheal-work-session"]')?.content
  if (boardId) headers["x-meitheal-board-id"] = boardId
  if (session) headers["x-meitheal-board-session"] = session
  return headers
}

function requirePerm(inst: ActivePluginInstance, perm: string): void {
  if (!inst.bundle.permissions.includes(perm)) throw new Error(`PERMISSION_DENIED: ${perm}`)
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  if (!url.startsWith("/api/") || url.startsWith("//")) throw new Error("Invalid API path")
  const res = await safeFetch(url, { ...init, signal: init?.signal ?? hostAbort?.signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function postToRunner(inst: ActivePluginInstance, msg: Record<string, unknown>): void {
  inst.runnerPort?.postMessage(msg)
}

async function handleRunnerRpc(inst: ActivePluginInstance, method: string, args: unknown[]): Promise<unknown> {
  const id = encodeURIComponent(inst.bundle.id)
  if (method === "tasks.list") {
    requirePerm(inst, "tasks:read")
    const filter = (args[0] ?? {}) as Record<string, unknown>
    const payload = await fetchJson("/api/tasks", { headers: getBoardHeaders() })
    const rawTasks = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as Record<string, unknown>)?.tasks)
        ? ((payload as Record<string, unknown>).tasks as Record<string, unknown>[])
        : []
    const limit = typeof filter.limit === "number" ? Math.min(200, Math.max(1, filter.limit)) : 50
    return rawTasks.slice(0, limit).map((t) => ({
      id: String(t.id ?? ""),
      title: String(t.title ?? ""),
      status: String(t.status ?? "pending"),
      priority: typeof t.priority === "number" && Number.isFinite(t.priority) ? t.priority : 3,
      dueDate: typeof t.due_date === "string" ? t.due_date : typeof t.dueDate === "string" ? t.dueDate : null,
    }))
  }

  if (method === "tasks.get") {
    requirePerm(inst, "tasks:read")
    const rawId = String(args[0] ?? "").trim()
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(rawId)) throw new Error("Invalid task id")
    const res = await safeFetch(`/api/tasks/${encodeURIComponent(rawId)}`, { headers: getBoardHeaders(), signal: hostAbort?.signal })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }

  if (method === "tasks.create") {
    requirePerm(inst, "tasks:write")
    const input = (args[0] ?? {}) as Record<string, unknown>
    return fetchJson("/api/tasks", {
      method: "POST",
      headers: getBoardHeaders(),
      body: JSON.stringify({
        title: String(input.title ?? "").slice(0, 180),
        description: typeof input.description === "string" ? input.description.slice(0, 2000) : undefined,
        due_date: typeof input.dueDate === "string" ? input.dueDate : undefined,
      }),
    })
  }

  if (method === "tasks.update" || method === "tasks.complete") {
    requirePerm(inst, "tasks:write")
    const rawId = String(args[0] ?? "").trim()
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(rawId)) throw new Error("Invalid task id")
    const taskId = encodeURIComponent(rawId)
    const patch = method === "tasks.complete" ? { status: "complete" } : ((args[1] ?? {}) as Record<string, unknown>)
    const body: Record<string, unknown> = {}
    if (typeof patch.title === "string") body.title = patch.title.slice(0, 180)
    if (typeof patch.description === "string") body.description = patch.description.slice(0, 2000)
    if (typeof patch.status === "string") body.status = patch.status
    if (patch.priority !== undefined) {
      const priorityMap: Record<string, number> = { critical: 1, urgent: 1, high: 2, medium: 3, normal: 3, low: 4, minimal: 5, none: 5 }
      const rawP = typeof patch.priority === "number" && Number.isFinite(patch.priority)
        ? Math.min(5, Math.max(1, Math.round(patch.priority)))
        : typeof patch.priority === "string"
          ? (priorityMap[patch.priority.trim().toLowerCase()] ?? Number(patch.priority))
          : NaN
      if (Number.isInteger(rawP) && rawP >= 1 && rawP <= 5) body.priority = rawP
    }
    if (patch.dueDate !== undefined) body.due_date = patch.dueDate
    return fetchJson(`/api/tasks/${taskId}`, { method: "PATCH", headers: getBoardHeaders(), body: JSON.stringify(body) })
  }

  if (method === "boards.list") {
    requirePerm(inst, "boards:read")
    return fetchJson("/api/boards")
  }

  if (method === "ui.registerHeaderButton") {
    requirePerm(inst, "ui:header-button")
    const cfg = (args[0] ?? {}) as Record<string, unknown>
    const btnId = String(cfg.id ?? "btn").slice(0, 40)
    const label = String(cfg.label ?? inst.bundle.name).slice(0, 32)
    if (inst.headerButtons.length < 2 && !inst.headerButtons.some((b) => b.id === btnId)) {
      inst.headerButtons.push({ id: btnId, label })
      renderPluginBar()
    }
    return { ok: true }
  }

  if (method === "ui.openSidePanel") {
    requirePerm(inst, "ui:side-panel")
    openPluginSidePanel(inst.bundle.id)
    return { ok: true }
  }

  if (method === "ui.openCreateTask") {
    if (!inst.bundle.permissions.includes("ui:task-editor") && !inst.bundle.permissions.includes("ui:side-panel")) {
      throw new Error("PERMISSION_DENIED: ui:task-editor")
    }
    const opts = (args[0] ?? {}) as Record<string, unknown>
    const rawPriority = typeof opts.priority === "number" ? opts.priority : Number(opts.priority)
    const openOpts: Record<string, unknown> = {
      ...(typeof opts.title === "string" ? { title: opts.title.slice(0, 500) } : {}),
      ...(typeof opts.description === "string" ? { description: opts.description.slice(0, 2000) } : {}),
      ...(Number.isInteger(rawPriority) && rawPriority >= 1 && rawPriority <= 5 ? { priority: rawPriority } : {}),
    }
    window.openNewTaskModal?.("standard_action", openOpts)
    return { ok: true }
  }

  if (method === "ui.registerTaskInspectorSection") {
    if (!inst.bundle.permissions.includes("ui:task-editor") && !inst.bundle.permissions.includes("ui:side-panel")) {
      throw new Error("PERMISSION_DENIED: ui:task-editor")
    }
    const cfg = (args[0] ?? {}) as Record<string, unknown>
    const secId = String(cfg.id ?? "section").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "section"
    const key = `${inst.bundle.id}:${secId}`
    inspectorSections.set(key, {
      pluginId: inst.bundle.id,
      pluginName: inst.bundle.name.slice(0, 40),
      id: secId,
      title: String(cfg.title ?? inst.bundle.name).slice(0, 80),
      body: String(cfg.body ?? "").slice(0, 500),
    })
    renderPluginInspectorSections()
    return { ok: true }
  }

  if (method === "ui.closeSidePanel") {
    closePluginSidePanel()
    return { ok: true }
  }

  if (method === "ui.showToast") {
    requirePerm(inst, "ui:toast")
    const opts = (args[0] ?? {}) as Record<string, unknown>
    const type = ["info", "success", "warning", "error"].includes(String(opts.type))
      ? (opts.type as "info" | "success" | "warning" | "error")
      : "info"
    const message = String(opts.message ?? "").slice(0, 160)
    if (message) showToast(message, type)
    return { ok: true }
  }

  if (method === "storage.get") {
    requirePerm(inst, "storage:local")
    const data = (await fetchJson(`/api/plugins/${id}/storage?key=${encodeURIComponent(String(args[0] ?? ""))}`)) as { value?: unknown }
    return data.value ?? null
  }

  if (method === "storage.set") {
    requirePerm(inst, "storage:local")
    await fetchJson(`/api/plugins/${id}/storage`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: String(args[0] ?? ""), value: args[1] ?? null }),
    })
    return { ok: true }
  }

  if (method === "storage.remove") {
    requirePerm(inst, "storage:local")
    const res = await safeFetch(`/api/plugins/${id}/storage?key=${encodeURIComponent(String(args[0] ?? ""))}`, { method: "DELETE", signal: hostAbort?.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return { ok: true }
  }

  if (method === "http.request") {
    requirePerm(inst, "http:outbound")
    const res = await safeFetch(`/api/plugins/${id}/http`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args[0] ?? {}),
      signal: hostAbort?.signal,
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(String((body as Record<string, unknown>).detail ?? `HTTP ${res.status}`))
    return body
  }

  throw new Error(`Unsupported plugin method: ${method}`)
}

function renderPluginBar(): void {
  let bar = document.getElementById("meitheal-plugin-bar")
  const allButtons: Array<{ pluginId: string; buttonId: string; label: string }> = []
  for (const inst of instances.values()) {
    for (const btn of inst.headerButtons) {
      allButtons.push({ pluginId: inst.bundle.id, buttonId: btn.id, label: btn.label })
    }
  }
  if (allButtons.length === 0) {
    bar?.remove()
    return
  }
  if (!bar) {
    bar = document.createElement("div")
    bar.id = "meitheal-plugin-bar"
    bar.setAttribute("role", "region")
    bar.setAttribute("aria-label", "Active plugins")
    bar.style.cssText = "position:fixed;right:16px;bottom:74px;z-index:45;display:flex;flex-wrap:wrap;gap:6px"
    document.body.append(bar)
  }
  bar.textContent = ""
  for (const item of allButtons) {
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "btn btn-secondary btn-sm"
    btn.dataset.pluginTrigger = `${item.pluginId}:${item.buttonId}`
    btn.style.cssText = "min-height:38px;padding:6px 12px;border-radius:999px;box-shadow:0 4px 16px rgba(0,0,0,.28);font-weight:600"
    btn.textContent = item.label
    btn.addEventListener("click", () => {
      const inst = instances.get(item.pluginId)
      if (inst) postToRunner(inst, { kind: "button_click", buttonId: item.buttonId })
    })
    bar.append(btn)
  }
}

function resetPanelPort(panel: ActivePluginPanel): void {
  panel.port?.close()
  panel.port = null
  for (const id of panel.pending) panel.instance.pending.delete(id)
  panel.pending.clear()
}

export function closePluginSidePanel(): void {
  if (activePanel) resetPanelPort(activePanel)
  activePanel = null
  document.getElementById("meitheal-plugin-drawer")?.remove()
}

export function openPluginSidePanel(pluginId: string): void {
  const inst = instances.get(pluginId)
  if (!inst || !inst.bundle.sidePanel || !inst.bundle.iframeHtml || !inst.bundle.permissions.includes("ui:side-panel")) return

  closePluginSidePanel()
  const token = crypto.randomUUID()

  const drawer = document.createElement("aside")
  drawer.id = "meitheal-plugin-drawer"
  drawer.setAttribute("role", "complementary")
  drawer.setAttribute("aria-label", `${inst.bundle.name} plugin panel`)
  drawer.style.cssText = "position:fixed;top:0;right:0;bottom:0;width:min(420px,100vw);z-index:1200;display:flex;flex-direction:column;background:var(--bg-primary,#101210);border-left:1px solid var(--border,#28332c);box-shadow:-12px 0 32px rgba(0,0,0,.42)"

  const header = document.createElement("div")
  header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border,#28332c);background:var(--bg-card,#171c19)"

  const titleWrap = document.createElement("div")
  const title = document.createElement("strong")
  title.textContent = inst.bundle.name
  const badge = document.createElement("span")
  badge.textContent = " Sandboxed"
  badge.style.cssText = "margin-left:8px;font-size:.75rem;color:var(--text-secondary,#a3b2aa)"
  titleWrap.append(title, badge)

  const closeBtn = document.createElement("button")
  closeBtn.type = "button"
  closeBtn.className = "btn btn-secondary btn-sm"
  closeBtn.setAttribute("aria-label", `Close ${inst.bundle.name} panel`)
  closeBtn.style.cssText = "min-width:44px;min-height:44px"
  closeBtn.textContent = "Close"
  closeBtn.addEventListener("click", () => closePluginSidePanel())

  header.append(titleWrap, closeBtn)

  const iframe = document.createElement("iframe")
  iframe.title = `${inst.bundle.name} sandboxed view`
  // Opaque origin ONLY — NEVER allow-same-origin or allow-top-navigation
  iframe.setAttribute("sandbox", "allow-scripts allow-forms")
  iframe.style.cssText = "flex:1;width:100%;border:0;background:var(--bg-primary,#101210)"
  iframe.srcdoc = buildSandboxedSrcdoc(inst.bundle.iframeHtml, token)

  activePanel = { instance: inst, frame: iframe, token, port: null, pending: new Set() }
  drawer.append(header, iframe)
  document.body.append(drawer)
  closeBtn.focus()
}

function renderPluginInspectorSections(): void {
  const container = document.getElementById("td-sections")
  if (!container) return
  container.querySelectorAll("[data-plugin-inspector-section]").forEach(el => el.remove())
  for (const [key, item] of inspectorSections) {
    const section = document.createElement("section")
    section.className = "td-field td-plugin-section"
    section.dataset.pluginInspectorSection = key
    const header = document.createElement("div")
    header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px"
    const title = document.createElement("strong")
    title.style.fontSize = "12px"
    title.textContent = item.title
    const badge = document.createElement("span")
    badge.className = "badge"
    badge.textContent = `Plugin · ${item.pluginName}`
    header.append(title, badge)
    const body = document.createElement("p")
    body.className = "text-xs text-text-secondary"
    body.textContent = item.body
    section.append(header, body)
    container.append(section)
  }
}

export function teardownPluginHost(): void {
  closePluginSidePanel()
  inspectorSections.clear()
  document.querySelectorAll("[data-plugin-inspector-section]").forEach(el => el.remove())
  for (const inst of instances.values()) {
    inst.runnerPort?.close()
    inst.runnerPort = null
    inst.pending.clear()
    inst.runnerFrame?.remove()
  }
  instances.clear()
  const reg = getErrorRegistry()
  for (const key of Object.keys(reg)) delete reg[key]
  document.getElementById("meitheal-plugin-bar")?.remove()
  hostAbort?.abort()
  hostAbort = null
}

function mountPluginInstance(bundle: ClientPluginBundle): void {
  const runnerToken = crypto.randomUUID()
  const inst: ActivePluginInstance = {
    bundle,
    runnerFrame: null,
    runnerToken,
    runnerPort: null,
    pending: new Map(),
    nextReqId: 1,
    headerButtons: [],
  }

  instances.set(bundle.id, inst)
  if (bundle.entryJs) {
    const runner = document.createElement("iframe")
    runner.hidden = true
    runner.setAttribute("aria-hidden", "true")
    runner.dataset.pluginRunner = bundle.id
    // Opaque origin (`null`) + connect-src 'none' prevents direct fetch/cookie/storage access
    runner.setAttribute("sandbox", "allow-scripts")
    runner.srcdoc = buildRunnerSrcdoc(bundle.entryJs, runnerToken)
    inst.runnerFrame = runner
    document.body.append(runner)
  }
}

function handlePanelMessage(panel: ActivePluginPanel, port: MessagePort, raw: unknown): void {
  if (activePanel !== panel || panel.port !== port || !panel.instance.runnerPort || !raw || typeof raw !== "object") return
  const msg = raw as Record<string, unknown>
  if (msg.kind !== "meitheal_ui_req" || typeof msg.id !== "number" || !Number.isSafeInteger(msg.id)) return

  const inst = panel.instance
  const workerMsgId = inst.nextReqId++
  const uiReqId = msg.id
  const reply = (fields: Record<string, unknown>) => {
    panel.pending.delete(workerMsgId)
    if (activePanel === panel && panel.port === port) port.postMessage({ kind: "meitheal_ui_res", id: uiReqId, ...fields })
  }
  panel.pending.add(workerMsgId)
  inst.pending.set(workerMsgId, {
    resolve: result => reply({ ok: true, result }),
    reject: error => reply({ ok: false, error: error.message }),
  })
  postToRunner(inst, { kind: "ui_msg", id: workerMsgId, payload: msg.payload })
}

function handleRunnerMessage(inst: ActivePluginInstance, port: MessagePort, raw: unknown): void {
  if (inst.runnerPort !== port || !raw || typeof raw !== "object") return
  const msg = raw as Record<string, unknown>
  if (msg.kind === "runner_ready") {
    delete getErrorRegistry()[inst.bundle.id]
    postToRunner(inst, { kind: "init" })
    return
  }
  if (msg.kind === "error") {
    recordRuntimeError(inst.bundle.id, msg.message)
    return
  }
  if (msg.kind === "rpc_req") {
    const id = Number(msg.id)
    const reply = (fields: Record<string, unknown>) => {
      if (inst.runnerPort === port) port.postMessage({ kind: "rpc_res", id, ...fields })
    }
    void handleRunnerRpc(inst, String(msg.method ?? ""), Array.isArray(msg.args) ? msg.args : [])
      .then(result => reply({ ok: true, result }))
      .catch(error => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    return
  }
  if (msg.kind === "ui_res") {
    const id = Number(msg.id)
    const pending = inst.pending.get(id)
    if (!pending) return
    inst.pending.delete(id)
    if (msg.ok) pending.resolve(msg.result)
    else pending.reject(new Error(String(msg.error ?? "Plugin error")))
  }
}

export async function bootPluginHost(): Promise<void> {
  if (bootInFlight) return
  bootInFlight = true
  try {
    teardownPluginHost()
    hostAbort = new AbortController()
    const signal = hostAbort.signal
    const res = await safeFetch("/api/plugins?runtime=1", { signal })
    if (!res.ok) return
    const data = (await res.json()) as { safeMode?: boolean; bundles?: ClientPluginBundle[] }
    if (data.safeMode || !Array.isArray(data.bundles) || data.bundles.length === 0) return

    window.addEventListener("message", event => {
      if (event.origin !== "null" || event.ports.length !== 1) return
      const msg = event.data as Record<string, unknown> | null
      if (!msg || typeof msg !== "object") return
      const port = event.ports[0]!

      if (msg.kind === "panel_bridge_ready") {
        const panel = activePanel
        if (!panel || event.source !== panel.frame.contentWindow || msg.token !== panel.token) return
        resetPanelPort(panel)
        panel.port = port
        port.onmessage = event => handlePanelMessage(panel, port, event.data)
        return
      }

      if (msg.kind !== "runner_bridge_ready") return
      for (const inst of instances.values()) {
        if (!inst.runnerFrame || event.source !== inst.runnerFrame.contentWindow || msg.token !== inst.runnerToken) continue
        inst.runnerPort?.close()
        for (const pending of inst.pending.values()) pending.reject(new Error("Plugin runtime reloaded"))
        inst.pending.clear()
        inst.runnerPort = port
        port.onmessage = event => handleRunnerMessage(inst, port, event.data)
        return
      }
    }, { signal })

    window.addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        if (event.key === "Escape" && activePanel) closePluginSidePanel()
      },
      { signal },
    )

    for (const bundle of data.bundles) {
      mountPluginInstance(bundle)
    }

    pageLifecycle.signal.addEventListener("abort", () => teardownPluginHost(), { once: true })
  } finally {
    bootInFlight = false
  }
}

const hostWin = window as unknown as Record<string, unknown>
if (!hostWin.__meithealPluginHostOpenBound) {
  hostWin.__meithealPluginHostOpenBound = true
  window.addEventListener("meitheal:plugins-open-panel", (event: Event) => {
    const detail = (event as CustomEvent<{ pluginId?: string }>).detail
    if (detail?.pluginId) openPluginSidePanel(detail.pluginId)
  })
}
