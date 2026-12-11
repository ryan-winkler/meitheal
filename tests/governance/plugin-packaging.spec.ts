import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"

const packer = fileURLToPath(new URL("../../scripts/pack-plugin.mjs", import.meta.url))

test("the plugin packer accepts regular nested files and rejects directory aliases", () => {
  const fixture = mkdtempSync(join(tmpdir(), "meitheal-plugin-package-"))
  try {
    const source = join(fixture, "plugin")
    const assets = join(source, "assets")
    const manifest = join(source, "manifest.json")
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, "panel.html"), "<p>Plugin panel fixture</p>")
    writeFileSync(manifest, JSON.stringify({ id: "panel-fixture", version: "1.0.0", iFrame: "assets/panel.html" }))

    const regularArchive = join(fixture, "regular.zip")
    const regular = spawnSync(process.execPath, [packer, source, "--out", regularArchive], { encoding: "utf8" })
    expect(regular.status, regular.stderr).toBe(0)
    expect(JSON.parse(regular.stdout).files).toEqual(["manifest.json", "assets/panel.html"])
    expect(existsSync(regularArchive)).toBe(true)

    symlinkSync(assets, join(source, "alias"), "dir")
    writeFileSync(manifest, JSON.stringify({ id: "panel-fixture", version: "1.0.0", iFrame: "alias/panel.html" }))
    const aliasArchive = join(fixture, "alias.zip")
    const alias = spawnSync(process.execPath, [packer, source, "--out", aliasArchive], { encoding: "utf8" })
    expect(alias.status).toBe(1)
    expect(alias.stderr).toContain("Plugin file must be a regular file")
    expect(existsSync(aliasArchive)).toBe(false)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
