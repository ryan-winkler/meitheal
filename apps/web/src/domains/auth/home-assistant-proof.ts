import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { WebSocket } from "ws"
import { pairedHomeAssistant } from "../../../scripts/sign-in-policy.mjs"

export { pairedHomeAssistant }

type Pairing = NonNullable<ReturnType<typeof pairedHomeAssistant>>
type Receipt = { user_id: string, username: string, name: string, client_id: string, created_at: number, signature: string }

function validReceipt(data: Receipt, pair: Pairing, challenge: string, start: number) {
  if (typeof data?.user_id !== "string" || !/^[0-9a-f]{32}$/.test(data.user_id) ||
      typeof data.username !== "string" || !data.username.trim() || data.username.length > 255 || /[\p{Cc}\p{Bidi_Control}]/u.test(data.username) ||
      typeof data.name !== "string" || !data.name.trim() || data.name.length > 255 ||
      data.client_id !== pair.clientId || !Number.isSafeInteger(data.created_at) ||
      data.created_at * 1000 < start - 5000 || data.created_at * 1000 > Date.now() + 5000 ||
      typeof data.signature !== "string" || !/^[0-9a-f]{64}$/.test(data.signature)) return false
  const expected = createHmac("sha256", Buffer.from(process.env.MEITHEAL_HA_PAIRING_KEY!, "hex"))
    .update(["meitheal-sign-in-v1", challenge, pair.clientId, data.user_id, data.created_at, data.username, data.name].join("\n")).digest()
  return timingSafeEqual(expected, Buffer.from(data.signature, "hex"))
}

// Only the paired Core integration can attest to the user and removal of this exact token.
async function requestReceipt(pair: Pairing, access: string, start: number) {
  const socket = new WebSocket("wss://" + new URL(pair.origin).host + "/api/websocket", {
    handshakeTimeout: 5000, maxPayload: 16_384, followRedirects: false,
  })
  const challenge = randomBytes(32).toString("hex")
  const timeout = setTimeout(() => socket.terminate(), 8000)
  try {
    return await new Promise<Receipt | null>(resolve => {
      let phase = "auth_required"
      socket.on("error", () => resolve(null))
      socket.on("close", () => resolve(null))
      socket.on("message", raw => {
        try {
          const message = JSON.parse(raw.toString())
          if (message.type !== phase) return resolve(null)
          if (phase === "auth_required") {
            phase = "auth_ok"
            socket.send(JSON.stringify({ type: "auth", access_token: access }))
          } else if (phase === "auth_ok") {
            phase = "result"
            socket.send(JSON.stringify({ id: 1, type: "meitheal/sign_in", challenge }))
          } else {
            resolve(message.id === 1 && message.success === true && validReceipt(message.result, pair, challenge, start)
              ? message.result : null)
          }
        } catch { resolve(null) }
      })
    })
  } finally {
    clearTimeout(timeout)
    socket.terminate()
  }
}

export async function exchangeHomeAssistant(epoch: string, code: string, verifier: string, start: number) {
  // Only the operator's current pairing can supply a destination.
  const pair = pairedHomeAssistant()
  if (!pair || pair.epoch !== epoch) return null
  const response = await fetch(new URL("/auth/token", pair.origin), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ client_id: pair.clientId, grant_type: "authorization_code", code, code_verifier: verifier }),
  })
  const tokens = await response.json()
  if (typeof tokens?.refresh_token !== "string" || !tokens.refresh_token) return null
  try {
    if (!response.ok || typeof tokens.access_token !== "string" || !tokens.access_token) return null
    return await requestReceipt(pair, tokens.access_token, start)
  } finally {
    // Also cover failures before the WebSocket command reached Core.
    const revoked = await fetch(new URL("/auth/revoke", pair.origin), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ token: tokens.refresh_token }),
    })
    await revoked.body?.cancel()
    if (!revoked.ok) throw new Error("Could not confirm Home Assistant token cleanup")
  }
}
