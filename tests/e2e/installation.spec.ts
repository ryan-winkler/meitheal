import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"

const web = fileURLToPath(new URL("../../apps/web/", import.meta.url))
const standalone = { MEITHEAL_MODE: "standalone", MEITHEAL_ORIGIN: "https://home.example" }
const local = { MEITHEAL_MODE: "local" }
const ha = { MEITHEAL_MODE: "ha", MEITHEAL_VERSION: "123456abcdef", SUPERVISOR_TOKEN: "fixture" }

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "meitheal-mode-"))
  const db = join(root, "household.db")
  const preload = join(root, "supervisor.mjs")
  writeFileSync(preload, `
    globalThis.fetch = async (url, options) => {
      if (options.headers.authorization !== "Bearer fixture" || options.redirect !== "error" || !options.signal) {
        throw new Error("Missing Supervisor checks")
      }
      const paths = {
        "http://172.30.32.2/info": { supervisor: process.env.VERSION || "2026.10.4" },
        "http://172.30.32.2/addons/self/info": {
          slug: process.env.SLUG || "local_meitheal_canary", hostname: "local-meitheal-canary",
          version: process.env.APP_VERSION || "123456abcdef",
        }
      }
      return Response.json({ result: "ok", data: paths[url] }, { status: Number(process.env.STATUS || 200) })
    }
  `)
  return {
    db,
    migrate(options: Record<string, string>, code = 0, check = false) {
      const result = spawnSync(process.execPath, ["--import", preload, "scripts/migrate.mjs", ...(check ? ["--check"] : [])], {
        cwd: web, encoding: "utf8", timeout: 8000, env: {
          MEITHEAL_DB_URL: "file:" + db, MEITHEAL_BOARD_GRANT_PATH: join(root, "journal"), ...options,
        },
      })
      expect(result.status, result.stderr).toBe(code)
      expect(result.stderr).not.toContain(ha.SUPERVISOR_TOKEN)
    },
    close() { rmSync(root, { recursive: true, force: true }) },
  }
}

test("missing and inconsistent launch proofs fail before creating a database", () => {
  const f = fixture()
  try {
    for (const options of [
      { MEITHEAL_MODE: "unknown" }, { MEITHEAL_MODE: "ha" }, { MEITHEAL_MODE: "standalone" },
      { ...ha, STATUS: "401" }, { ...ha, VERSION: "2026.10.3" }, { ...ha, SLUG: "local_meitheal" },
      { ...ha, APP_VERSION: "abcdef123456" }, { ...standalone, SUPERVISOR_TOKEN: "fixture" },
      { ...standalone, MEITHEAL_ORIGIN: "http://home.example" },
      { ...standalone, MEITHEAL_ORIGIN: "https://home.example/users/../" },
      { ...standalone, MEITHEAL_ORIGIN: "https://alex@home.example" },
    ]) {
      f.migrate(options, 1)
      expect(existsSync(f.db)).toBe(false)
    }
  } finally { f.close() }
})

test("Supervisor upgrades retain the repository and refuse local access or a replacement App", () => {
  const f = fixture()
  try {
    f.migrate(ha)
    f.migrate({ ...ha, MEITHEAL_VERSION: "abcdef123456", APP_VERSION: "abcdef123456" })
    const before = readFileSync(f.db)
    f.migrate({ ...ha, SLUG: "abcdef12_meitheal_canary" }, 1)
    f.migrate({ ...local, MEITHEAL_CONFIRM_LOCAL_OWNER: "true" }, 1)
    f.migrate({ ...standalone, MEITHEAL_CONFIRM_LOCAL_OWNER: "true" }, 1)
    f.migrate({}, 1)
    expect(readFileSync(f.db).equals(before)).toBe(true)
    f.migrate(ha, 0, true)
  } finally { f.close() }
})

test("only an explicit local operator upgrade can bind a sign-in origin", () => {
  const f = fixture()
  try {
    f.migrate(local)
    f.migrate(standalone, 1)
    f.migrate({ ...standalone, MEITHEAL_CONFIRM_LOCAL_OWNER: "true" })
    f.migrate({ ...standalone, MEITHEAL_ORIGIN: standalone.MEITHEAL_ORIGIN + "/" }, 0, true)
    f.migrate({ ...standalone, MEITHEAL_ORIGIN: "https://other.example" }, 1)
    f.migrate(local, 1)
    f.migrate(ha, 1)
    f.migrate({}, 1)
    const db = new DatabaseSync(f.db)
    try { db.exec("UPDATE auth_installation SET installation_id='changed'") } finally { db.close() }
    f.migrate(standalone, 1)
  } finally { f.close() }
})

test("standalone permits an HTTP loopback origin and refuses a missing installation binding", () => {
  const f = fixture()
  try {
    const dev = { ...standalone, MEITHEAL_ORIGIN: "http://127.0.0.1:3100" }
    f.migrate(dev)
    f.migrate(dev, 0, true)
    const db = new DatabaseSync(f.db)
    try { db.exec("DELETE FROM auth_installation") } finally { db.close() }
    f.migrate(dev, 1)
  } finally { f.close() }
})
