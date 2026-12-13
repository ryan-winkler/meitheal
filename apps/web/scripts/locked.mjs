import { createServer } from "node:http"

// Liveness only. No imports from the application or the data layer.
createServer((req, res) => {
  const health = req.url === "/api/health" && (req.method === "GET" || req.method === "HEAD")
  res.writeHead(health ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(health && req.method === "GET" ? '{"status":"degraded","service":"meitheal-web"}' : undefined)
}).listen(Number(process.env.PORT ?? 3000), process.env.MEITHEAL_HOST || process.env.HOST || "0.0.0.0")
