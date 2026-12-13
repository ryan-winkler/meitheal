import { expect } from "@playwright/test"

import { test } from "../scripts/settings-persistence-fixture"
import { deferred } from "./_helpers"

for (const scenario of ["a paused reconnect", "a failed Board check", "a failed check after one successful write", "a quick return during queue loading"]) {
  test(`an offline shortcut syncs only its saved entries after ${scenario}`, async ({ household, page, request }) => {
    const paused = scenario === "a paused reconnect"
    const partial = scenario === "a failed check after one successful write"
    const quickReturn = scenario === "a quick return during queue loading"
    const writes: string[] = []
    page.on("request", outgoing => {
      if (outgoing.method() === "POST" && outgoing.url().endsWith("/api/tasks")) {
        writes.push(outgoing.postDataJSON().title)
      }
    })
    await page.goto("/new?board_id=household")
    const title = page.locator("#new-pwa-title")
    const retry = page.getByRole("button", { name: "Retry verification" })
    await household.context.setOffline(true)
    await expect(page.locator("#meitheal-offline-banner")).toBeVisible()
    await title.fill("Collect the parcel")
    await page.locator("#new-pwa-submit").click()
    await expect(page.locator("#new-pwa-feedback")).toContainText("Saved offline")
    await expect(page.locator("#meitheal-offline-banner-text")).toContainText("1 pending")
    if (partial) {
      await title.fill("Return the library book")
      await page.locator("#new-pwa-submit").click()
      await expect(page.locator("#meitheal-offline-banner-text")).toContainText("2 pending")
    }
    await title.fill("Keep editing this entry")
    if (paused) {
      await page.evaluate(() => window.dispatchEvent(new Event("meitheal:ingress-session-expired")))
      await expect(retry).toBeVisible()
    }
    if (quickReturn) {
      await page.evaluate(() => {
        const signal = AbortSignal.timeout(10_000)
        window.addEventListener("meitheal-sync", event => {
          if ((event as CustomEvent).detail.type !== "sync-start") return
          // Both transitions finish before the first IndexedDB read resolves.
          queueMicrotask(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true })
            document.dispatchEvent(new Event("visibilitychange"))
            Reflect.deleteProperty(document, "hidden")
            document.dispatchEvent(new Event("visibilitychange"))
          })
        }, { once: true, signal })
        window.addEventListener("meitheal-sync", event => {
          if ((event as CustomEvent).detail.deferred && !document.hidden && !document.body.dataset.workPaused) {
            document.body.dataset.returnedBeforeDeferral = "true"
          }
        }, { signal })
      })
    }

    const release = deferred<void>()
    const path = household.prefix + "/api/boards/household"
    let checks = 0
    await page.route(url => url.pathname === path, async route => {
      if (route.request().method() !== "HEAD") return route.continue()
      if (partial && !writes.length) return route.continue()
      checks++
      // The initial online check may finish before or after the queue read.
      // Keep access valid while testing the independent visibility race.
      if (quickReturn) return route.continue()
      if (checks === 1) return route.fulfill({ status: 401, contentType: "text/plain" })
      if (checks === 2) await release.promise
      return route.continue()
    })
    try {
      await household.context.setOffline(false)
      if (quickReturn) {
        await expect(page.locator("body")).toHaveAttribute("data-returned-before-deferral", "true")
      } else {
        await expect(page.locator("[data-board-verification]")).toHaveAttribute("data-board-verification-reason", "session")
        if (!paused) await expect(page.locator("#meitheal-offline-banner-text")).toContainText("remain saved for review")
        await expect.poll(() => checks).toBe(1)
        await expect(retry).not.toHaveAttribute("aria-busy", "true")
        await retry.click()
        await expect.poll(() => checks).toBe(2)
        if (paused) await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
          data: { type: "SYNC_TRIGGERED" },
        })))
        await expect(title).toBeHidden()
        expect(writes).toEqual(partial ? ["Collect the parcel"] : [])
      }
    } finally {
      release.resolve()
    }

    await expect(title).toBeVisible()
    await expect(title).toHaveValue("Keep editing this entry")
    await expect(page.locator("#meitheal-offline-banner")).toBeHidden()
    expect(writes).toEqual(partial ? ["Collect the parcel", "Return the library book"] : ["Collect the parcel"])
    expect((await (await request.get("/api/tasks")).json()).total).toBe(writes.length)
  })
}
