import { createServer } from "node:http"
import { launchAuthority } from "./installation.mjs"

// Liveness only. No imports from the application or the data layer.
const server = createServer((req, res) => {
  const health = req.url === "/api/health" && (req.method === "GET" || req.method === "HEAD")
  res.writeHead(health ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(health && req.method === "GET" ? '{"status":"degraded","service":"meitheal-web"}' : undefined)
}).listen(Number(process.env.PORT ?? 3000), process.env.MEITHEAL_HOST || process.env.HOST || "0.0.0.0")

let timer
function close(status) {
  clearTimeout(timer)
  server.close()
  server.closeAllConnections()
  process.exitCode = status
}

async function retry(delay) {
  try {
    if ((await launchAuthority())?.mode === "ha") {
      close(75)
      return
    }
  } catch { /* Remain locked while Supervisor is unavailable. */ }
  const next = Math.min(delay * 2, 60_000)
  if (server.listening) timer = setTimeout(retry, next, next)
}

// Never promote this liveness server. Let s6 repeat all startup checks.
process.once("SIGTERM", () => close(0))
if (process.argv[2] === "75" && process.env.MEITHEAL_MODE === "ha") {
  timer = setTimeout(retry, 2000, 2000)
}
