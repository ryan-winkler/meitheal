import { existsSync } from "node:fs"
import { installationMode, standaloneOrigin } from "./installation-mode.mjs"

export const SUPERVISOR_ADDRESS = "172.30.32.2"

async function supervisorData(path) {
  const response = await fetch(`http://${SUPERVISOR_ADDRESS}${path}`, { // nosemgrep
    headers: { authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}` },
    redirect: "error",
    signal: AbortSignal.timeout(2_000),
  })
  if (response.status !== 200 || !response.body) throw new Error("Supervisor unavailable")
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 262144) throw new Error("Supervisor response exceeds 256 KiB")
    chunks.push(chunk)
  }
  const { result, data } = JSON.parse(Buffer.concat(chunks).toString())
  if (result !== "ok" || !data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid Supervisor response")
  return data
}

export function protectsIdentityHeaders(value) {
  const version = typeof value === "string" && value.match(/^(\d{4})\.(\d{1,2})\.(\d+)$/)
  if (!version) return false
  const [, year, month, patch] = version.map(Number)
  // Older Supervisors can forward a caller-supplied groups header.
  return month >= 1 && month <= 12 && (year > 2026 || (year === 2026 && (month > 10 || (month === 10 && patch >= 4))))
}

export async function launchAuthority() {
  const mode = installationMode()
  if (mode === "standalone") return { mode, authority: standaloneOrigin() }
  // Existing source-only fixtures do not enroll installations.
  if (process.env.MEITHEAL_MODE === undefined) {
    if (existsSync("/opt/meitheal/app-version")) throw new Error("Use the packaged App or /run-local.sh launcher.")
    return null
  }
  if (mode === "local") return { mode, authority: "loopback" }
  try {
    const [info, app] = await Promise.all([supervisorData("/info"), supervisorData("/addons/self/info")])
    const canary = typeof app.version === "string" && /^[a-f0-9]{12}$/.test(app.version)
    if (protectsIdentityHeaders(info.supervisor) && app.version === process.env.MEITHEAL_VERSION &&
        (canary || /^0\.0\.\d$/.test(app.version)) &&
        typeof app.hostname === "string" && app.hostname.trim() &&
        typeof app.slug === "string" && /^(local|[0-9a-f]{8})_meitheal(_canary)?$/.test(app.slug) &&
        app.slug.endsWith("_canary") === canary) return { mode, authority: app.slug }
  } catch {
    // Network and parsing errors can contain private Supervisor details.
  }
  throw new Error("Check the installed App and Supervisor access. Supervisor 2026.10.4 or later is required.")
}

function refuse() {
  throw new Error("Installation identity changed. Check the original volume, launch mode and address before restarting.")
}

/** Match the deployment to the Board installation. Call before backups and inside the migration writer. */
export async function checkInstallation(db, launch, { enroll = false, required = false } = {}) {
  const { rows: tables } = await db.execute("SELECT name FROM main.sqlite_schema WHERE type='table' AND name IN ('auth_installation','app_settings','tasks')")
  const names = new Set(tables.map(t => t.name))
  const confirmOwner = process.env.MEITHEAL_CONFIRM_LOCAL_OWNER === "true"
  if (!names.has("auth_installation")) {
    if (required || (enroll && launch)) refuse()
    if (launch && launch.mode !== "ha" && names.size && !confirmOwner) {
      throw new Error("Verify the existing local operator and Board grants, then set MEITHEAL_CONFIRM_LOCAL_OWNER=true for the upgrade.")
    }
    return
  }
  const { rows } = await db.execute("SELECT singleton, installation_id, mode, authority FROM auth_installation")
  const prior = rows[0]
  if (!launch && !prior) {
    const { rows: accounts } = await db.execute("SELECT 1 FROM local_accounts UNION ALL SELECT 1 FROM local_codes LIMIT 1")
    if (accounts.length) refuse()
    return
  }
  if (!launch || rows.length > 1 || (prior && prior.singleton !== 1)) refuse()
  const { rows: [work] } = await db.execute("SELECT value FROM app_settings WHERE key='work_installation_id'")
  if (typeof work?.value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(work.value)) refuse()
  if (prior) {
    if (prior.installation_id !== work.value) refuse()
    if (prior.mode === launch.mode && prior.authority === launch.authority) return
    if (prior.mode !== "local" || prior.authority !== "loopback" || launch.mode !== "standalone" || !confirmOwner || required) refuse()
    if (enroll) await db.execute({
      sql: "UPDATE auth_installation SET mode='standalone',authority=? WHERE singleton=1",
      args: [launch.authority],
    })
    return
  }
  if (!enroll || required) refuse()
  await db.execute({
    sql: "INSERT INTO auth_installation(singleton,installation_id,mode,authority) VALUES (1,?,?,?)",
    args: [work.value, launch.mode, launch.authority],
  })
}

/** Stopped host commands require an existing, already admitted database. */
export async function verifyInstallation(dbUrl) {
  const launch = await launchAuthority()
  if (launch?.mode !== "standalone") refuse()
  const { openDatabaseForStartup } = await import("./database-client.mjs")
  const client = await openDatabaseForStartup(dbUrl, { readOnly: true, markerPath: process.env.MEITHEAL_BOARD_GRANT_PATH })
  try {
    await checkInstallation(client, launch, { required: true })
  } finally {
    client.close()
  }
}
