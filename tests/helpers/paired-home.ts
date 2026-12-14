import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:https"
import { createRequire } from "node:module"

const require = createRequire(new URL("../../apps/web/package.json", import.meta.url))
const { WebSocketServer } = require("ws") as typeof import("../../apps/web/node_modules/@types/ws")

export async function pairedHome(tls: { cert: Buffer, key: Buffer }, origin: string) {
  const key = randomBytes(32)
  const client = origin + "/"
  const subject = randomBytes(16).toString("hex")
  const codes = new Map<string, string>()
  const pending = new Map<string, string>()
  const removed = new Set<string>()
  const state = { failure: "", revoked: 0 }
  const server = createServer(tls, async (req, res) => {
    const { pathname, searchParams } = new URL(req.url!, origin)
    if (pathname === "/auth/authorize" && searchParams.get("client_id") === client &&
        searchParams.get("redirect_uri") === client + "auth/ha/callback" &&
        searchParams.get("code_challenge_method") === "S256" && searchParams.has("code_challenge")) {
      const code = randomUUID()
      codes.set(code, searchParams.get("code_challenge")!)
      const query = new URLSearchParams({ code, state: searchParams.get("state")! })
      return res.writeHead(302, { location: client + "auth/ha/callback?" + query }).end()
    }
    let body = ""
    for await (const chunk of req) body += chunk
    const params = new URLSearchParams(body)
    if (pathname === "/auth/token" && params.get("client_id") === client) {
      const code = params.get("code")!
      if (codes.get(code) === createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url")) {
        codes.delete(code)
        const token = randomUUID()
        const refresh = randomUUID()
        pending.set(token, refresh)
        return res.end(JSON.stringify({ access_token: token, refresh_token: refresh }))
      }
    }
    if (pathname === "/auth/revoke" && state.failure === "disconnect") {
      const match = [...pending].find(([, refresh]) => refresh === params.get("token"))
      if (!match) return res.writeHead(400).end()
      pending.delete(match[0])
      state.revoked++
      return res.writeHead(200).end()
    }
    if (pathname === "/auth/revoke" && removed.delete(params.get("token")!)) {
      state.revoked++
      return res.writeHead(state.failure === "cleanup" ? 503 : 200).end()
    }
    return res.writeHead(400).end()
  })
  const sockets = new WebSocketServer({ server, path: "/api/websocket" })
  sockets.on("connection", socket => {
    socket.send(JSON.stringify({ type: "auth_required" }))
    let access = ""
    socket.on("message", bytes => {
      const msg = JSON.parse(bytes.toString())
      if (msg.type === "auth" && pending.has(msg.access_token)) {
        access = msg.access_token
        return socket.send(JSON.stringify({ type: "auth_ok" }))
      }
      const refresh = pending.get(access)
      if (!refresh || state.failure === "disconnect" || msg.type !== "meitheal/sign_in") return socket.close()
      pending.delete(access)
      removed.add(refresh)
      const name = "Alex"
      const username = "alex-home"
      const created = Math.floor(Date.now() / 1000) - (state.failure === "old" ? 600 : 0)
      const challenge = state.failure === "signature" ? "wrong" : msg.challenge
      const signature = createHmac("sha256", key).update(
        ["meitheal-sign-in-v1", challenge, client, subject, created, username, name].join("\n")).digest("hex")
      socket.send(JSON.stringify({ type: "result", id: 1, success: true,
        result: { client_id: client, user_id: subject, username, name, created_at: created, signature } }))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing HA test listener")
  return {
    state, pending,
    env: { MEITHEAL_HA_PAIRING_KEY: key.toString("hex"), MEITHEAL_HA_AUTH_ORIGIN: "https://127.0.0.1:" + address.port },
    close() { sockets.close(); server.close(); server.closeAllConnections() },
  }
}
