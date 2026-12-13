import { createServer } from "node:http"
import { setTimeout as wait } from "node:timers/promises"
import { launchAuthority } from "./installation.mjs"

// Liveness only. No imports from the application or the data layer.
const server = createServer((req, res) => {
  const health = req.url === "/api/health" && (req.method === "GET" || req.method === "HEAD")
  res.writeHead(health ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(health && req.method === "GET" ? '{"status":"degraded","service":"meitheal-web"}' : undefined)
}).listen(Number(process.env.PORT ?? 3000), process.env.MEITHEAL_HOST || process.env.HOST || "0.0.0.0")

const lifetime = new AbortController()
function close(status) {
  lifetime.abort()
  server.close()
  server.closeAllConnections()
  process.exitCode = status
}

// Never promote this liveness server. Let s6 repeat all startup checks.
process.once("SIGTERM", () => close(0))
if (process.argv[2] === "75" && process.env.MEITHEAL_MODE === "ha") {
  let delay = 2000
  for (;;) {
    await wait(delay, undefined, { signal: lifetime.signal }).catch(() => undefined)
    if (!server.listening) break
    const launch = await launchAuthority().catch(() => null)
    if (server.listening && launch?.mode === "ha") {
      close(75)
      break
    }
    delay = Math.min(delay * 2, 60_000)
  }
}
