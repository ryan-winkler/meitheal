import { readFile } from "node:fs/promises"
import { launchAuthority } from "./installation.mjs"

// Run as the service user before a launcher prepares /data. Do not initialize
// Astro or SQLite here. A missing credential never selects another mode.
let retrySupervisor = false
try {
  if (process.env.MEITHEAL_MODE === "ha" &&
      (await readFile("/opt/meitheal/app-version", "utf8")).trim() !== process.env.MEITHEAL_VERSION) {
    throw new Error("Installed App version does not match the image.")
  }
  retrySupervisor = process.env.MEITHEAL_MODE === "ha" && Boolean(process.env.SUPERVISOR_TOKEN?.trim()) && !process.env.MEITHEAL_ORIGIN
  if (!await launchAuthority()) throw new Error("Missing packaged launch mode.")
} catch {
  console.error(JSON.stringify({ event: "installation.locked", message: "Check the launch mode, address, App version and Supervisor access." }))
  process.exitCode = retrySupervisor ? 75 : 1
}
