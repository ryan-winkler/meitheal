import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { execFile } from "./isolated-process"

export const web = fileURLToPath(new URL("../../apps/web/", import.meta.url))
const run = promisify(execFile)

export async function standaloneHousehold(options: NodeJS.ProcessEnv = {}) {
  const folder = await mkdtemp(join(tmpdir(), "meitheal-session-"))
  const sock = createServer().listen(0, "127.0.0.1")
  await once(sock, "listening")
  const address = sock.address()
  sock.close()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const origin = "http://127.0.0.1:" + address.port
  const env = {
    ...process.env, ...options, HOST: "127.0.0.1", PORT: String(address.port), MEITHEAL_PORTS: String(address.port), MEITHEAL_HOST: "127.0.0.1",
    MEITHEAL_MODE: "standalone", MEITHEAL_ORIGIN: options.MEITHEAL_ORIGIN ?? origin, SUPERVISOR_TOKEN: "",
    MEITHEAL_DB_URL: "file:" + join(folder, "local.db"), MEITHEAL_BOARD_GRANT_PATH: join(folder, "marker"),
  }
  await run(process.execPath, ["scripts/migrate.mjs"], { cwd: web, env })
  const { stdout } = await run(process.execPath, ["scripts/local-account.mjs", "setup", "alex", "--adopt-operator-boards"], { cwd: web, env })
  return { origin, env, folder, code: stdout.trim(), password: randomBytes(24).toString("base64url") }
}
