import { createServer } from "node:http"
import { launchAuthority } from "./installation.mjs"

// Liveness only. No imports from the application or the data layer.
const server = createServer((req, res) => {
  const health = req.url === "/api/health" && (req.method === "GET" || req.method === "HEAD")
  res.writeHead(health ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(health && req.method === "GET" ? '{"status":"degraded","service":"meitheal-web"}' : undefined)
}).listen(Number(process.env.PORT ?? 3000), process.env.MEITHEAL_HOST || process.env.HOST || "0.0.0.0")


// Only the packaged HA launcher can request recovery after its image check.
// Never promote this liveness server. Let s6 repeat all startup checks.
if (process.argv[2] === "75" && process.env.MEITHEAL_MODE === "ha") {
  let delay = 2000
  async function retry() {
    try {
      if ((await launchAuthority())?.mode === "ha") {
        server.close()
        server.closeAllConnections()
        process.exitCode = 75
        return
      }
    } catch { /* Remain locked while Supervisor is unavailable. */ }
    delay = Math.min(delay * 2, 60_000)
    setTimeout(retry, delay)
  }
  setTimeout(retry, delay)
}
