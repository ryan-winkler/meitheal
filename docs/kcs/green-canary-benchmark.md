---
type: "Runbook"
title: "Green Canary Benchmark"
description: "Collect and validate the versioned Green release workload and driver evidence."
---

# Green Canary Benchmark

`green-2000-task-v3` is the release minimum for the Astro SSR App. It measures raw, total App `memory.current`: idle p95 must be **below 128 MiB** and active p95 **below 160 MiB**, inside a **192 MiB hard cgroup cap**. The earlier 64/96 MiB figures remain optimization goals, not a second qualification mode or an additional release gate. Do not subtract page cache, driver memory, or selected process measurements from the App's total.

The active App CPU mean remains at most **15% of one core**, and each route's nearest-rank p95 remains at most **350 ms**. Keep one CPU, zero swap, the existing App sampling, 12 idle samples, and at least 50 active samples spaced 5–8 seconds apart. The active sample window must still match the driver wall time within eight seconds.

Inside the `192 MiB` Green Canary cgroup cap, `resolve_max_old_space_mb()` in `meitheal-hub/run.sh` sizes V8 Old Space to `105 MiB` (`55%` of `192 MiB`, clamped to `[96, 160]`). When `cpu.max` limits the container to 1.5 cores or less, `resolve_v8_pool_size()` adds `--v8-pool-size=1` to avoid multi-core scheduler throttling during garbage collection. This leaves native headroom for Alpine musl, Node.js C++ bindings, the `2 MiB` SQLite page cache of the shared connection, the `512 KiB` auto-closing (`30 s` idle TTL) read-only snapshot handle and pooled writer handle, their compiled statement caches (at most 256 statements per handle, about `2.5 MiB` for the whole App), the `< 1.5 MiB` scoped Home Assistant entity cache, precompiled MCP tool schemas, and streaming Ingress HTML rewriting. On x86_64 CI hosts without a container cgroup cap, `apps/web/scripts/perf-budget-baseline.json` enforces a tightened `229,376 KiB` (`224 MiB`) `rssKbMax` ceiling.

## Local route-cost measurement

Before spending a Green run, compare App CPU per workload cycle against the predecessor on Kintsugi. Use the same Node.js major and SQLite version as the image. The Canary image runs Alpine Node.js 24 with system SQLite 3.53.4; check with `node -e 'console.log(process.version, new (require("node:sqlite").DatabaseSync)(":memory:").prepare("SELECT sqlite_version() AS v").get().v)'`. Other SQLite releases can plan the large scoped projections very differently, so a host default such as Node.js 26 can misstate route costs. Local CPU per cycle tracks the Green ratio, not the absolute Green figure.

Each SQLite handle caches up to 256 compiled statements and tagged read projections. Cached statements include side-effect-free `SELECT` queries, `WITH ... SELECT` queries, and parameterized `INSERT`, `UPDATE`, or `DELETE` statements without `RETURNING *`.

Writable file connections keep `PRAGMA synchronous = FULL` and set `PRAGMA wal_autocheckpoint = 4000`. After six committed writes, an 80 ms idle timer runs `PRAGMA wal_checkpoint(PASSIVE)` when no transactions hold locks. Setting `PRAGMA wal_autocheckpoint = 0` cancels that timer.

`onWriteSlot` runs pure task or statistics write batches on the pooled writer handle when it is idle and `main` holds no connection-local state. Standalone `execute` statements, general write batches, `runWriteTransaction`, and operations after `executeMultiple`, `TEMP`, `ATTACH`, or connection-local `PRAGMA` statements stay on `main` to preserve `last_insert_rowid()`, `changes()`, and connection-local schema affinity. This design keeps `PRAGMA data_version` synchronized between `main` and pooled read handles across pure task and statistics batches.

Cross-handle caches reuse snapshots under `sharedCacheOwner` while `localReaderCacheToken` stays unchanged. Covered modules include `BoardAccessService`, `validateBoardPlacement`, `OrganizationAccessRepository`, `feature-flags`, `shell-settings-cache`, `plugin-repository`, `readWorkDestinations`, standalone `getHAConfiguration`, and `webhook-dispatcher`. Pooled read snapshots capture `sharedCacheOwner` tokens inside a quiescent reference-version sandwich when SQLite pins the initial WAL snapshot. Previously pinned snapshots never adopt a later live token. `localGrantRevisionReaders` memoizes `main` grant-revision lookups against that same token, and `executeFencedSingleRead` runs unmodified single reads directly inside fenced snapshots. `BoardAccessService` rechecks `PRAGMA data_version` before authorizing an operation, including when both policy and feature caches hit.

Task creation reads the Board's default assignee without opening a writer. Task notification delivery reads its server-side channel preferences. Both lookups check current task authority before using a cached value and after a fresh read. Cache entries expire when the SQLite snapshot changes, including when a separate connection edits a setting.

Today reuses the rendered Focus, Triage, and Routines sections when their visible lists are empty. The Routines empty-state cache varies by feature availability. Populated sections and Board-relative links keep their current request data.

Today reads the Routines feature setting once per request. When its authorized task preparation finds an empty Routine list, Today reuses that result for the empty state. A populated list still refreshes its statistics after any due Routine tasks are created.

Scoped queries reuse a bounded 128-entry LRU `readModelPrefixes` cache. `TaskRepository.findById` uses guarded scalar parent subqueries. `TaskRepository.findDetailWithSubtasks` checks `tasks_board_parent_id_idx` and `tasks.pillar_id` probes on single fenced reads before opening extra subtask or Pillar queries. `TaskRepository.searchCatalog` ranks bounded `top_hits` results before joining full row fields, and `searchMeithealCatalog` skips `BoardRepository.findDirectory` for task-only queries without a ticket-key prefix. SSR shell chrome, static `/today` sections, Board display names (`readCachedBoardName`), and sprited Tabler `<use>` icons reuse process-local caches.

Scoped queries reuse a bounded 128-entry LRU `readModelPrefixes` cache. `TaskRepository.findById` and `findDetailWithSubtasks` use guarded scalar parent and subtask subqueries, and `TaskRepository.searchCatalog` short-circuits empty comment matches in a single fenced snapshot with a materialized `has_comments` CTE. Task-scoped catalog search loads accessible Board directories lazily only when a query matches a ticket-key prefix. The `/today` task query reads open candidates and completed summaries in one SQL statement. `GET /api/tasks` and `projectPublicTaskFields` build monomorphic task objects while `TaskRepository.normalizeTaskRows` updates extensible rows in place. SSR chrome, mobile tabs, static `/today` sections, and Tabler sprite definitions reuse bounded HTML and UTF-8 caches. Top-level `Layout.astro` slots emit pre-encoded byte chunks, and board view admission streams body chunks without buffer concatenation. Task completion batches streak and achievement updates and skips sync imports without destinations. Grant revision lookups compare `BigInt` file metadata fields directly without allocating identity strings.

## Fixed workload and helper

Launch only the disposable probe with `--entrypoint /run-local.sh --env MEITHEAL_MODE=local`. Leave the installed App under Supervisor control. Without a Supervisor credential the App launcher exposes only degraded health.

The workload seeds exactly 2,000 synthetic tasks. Before sampling the timed routes, the driver obtains a current local operator session from the Board directory and uses it for Create and Complete on the fixture Board. The session proof stays inside the driver. The 105 ordered cycles cover Today, List, Search, Open, Create, Complete and Readback. They produce 735 measured responses and 105 sleeps of 2.5 seconds. `curl` waits for each complete response body, and the driver checks the task ID and completion state against the response file in `/dev/shm`.

The two public scripts are pinned byte-for-byte:

| Script | SHA-256 |
|---|---|
| `scripts/green-canary-workload.sh` | `afc84c625a4bf1df6a1a41c15780a49340884bb2bce1b0dd39f52ab3da6ec6c0` |
| `scripts/green-canary-driver-parent.sh` | `60b394f364c7f43a0038c0fb4376abd1a435a1760cf2bcd7ca29404e12ea6869` |

Use the existing immutable ARM64 helper config `sha256:5ce98efbe0fdb68edf92f3b98dfe78a70739a412d76083a42bfefbde8410824f`, architecture `arm64`, with layer `sha256:5070b31eb4c50bf7d0297a1a5aee25bc13ff29894e87354610f6b8b6a445e07e`. Do not replace it with a mutable tag or the candidate App image. Keep the existing separate seed/driver cgroups, shared probe loopback namespace and disposable data volume. Existing seed limits remain unchanged; the measured driver stays at **80 MiB, one CPU and zero swap**.

Changing either script or the helper identity requires a reviewed profile change. A matching source version or generous memory reading cannot compensate for a different workload, missing telemetry or an unknown profile.

## Driver collection

The existing operator launcher copies the workload as `seed-and-run.sh`, calculates its checksum, and supplies it on stdin to the pinned parent program. The parent runs `bash -s -- "$@"` with the unchanged version, `run`, and `105` arguments. Keep the container command's exit status and both stdout and stderr before cleanup; independently require exit status zero.

The parent uses Bash builtins to read monotonic `/proc/uptime` before/after the child, plus integer `user_usec` and `system_usec` cgroup counter deltas. It formats one three-field `driver_seconds,wall,user,system` record with three decimal places. Wall time uses uptime centiseconds; CPU deltas are truncated to milliseconds. There is no Bash `%U`/`%S` timing and no extra Node telemetry process.

Before `--rm` can remove the cgroup, the surviving parent reads and emits its actual `memory.max`, `memory.swap.max`, `memory.swap.current`, `cpu.max`, and final `max`, `oom`, `oom_kill` counters. These must match 80 MiB, zero swap, one CPU and zero events. `oom_group_kill` must be zero when present; `absent` is accepted only for that optional kernel field. Missing, malformed, duplicate or nonzero required data fails. A failed child keeps its nonzero exit status; a successful child with invalid telemetry exits 125. A killed parent that emits no final receipt cannot qualify.

## Receipt contract

Start a new raw receipt with `benchmark_profile=green-2000-task-v3`. Retain exactly one `seed_and_driver_script_sha256=` record and one `driver_parent_script_sha256=` record with the hashes above, plus their checksum-command output. The workload checksum line must end in `/seed-and-run.sh`; the parent line must end in `/green-canary-driver-parent.sh` or `/driver-parent-wrapper.sh`.

Keep the existing exact App config ID, source version, helper identity, health, seed count, resource limits, samples, ordered response records and unchanged installed-Canary identity. The single 2,000-task seed completion, installed-Canary-before snapshot and matching initial health record must each precede the first cgroup sample or HTTP measurement. A prerequisite recorded during or after measurement cannot qualify the run. After the measured HTTP/sample records, the terminal order is:

1. `workload,completed,105`
2. `driver_clock,v1,...` with monotonic uptime centiseconds and user/system microsecond snapshots
3. `driver_seconds,...`, numerically matching those counter deltas
4. `driver_cgroup_receipt,v1,...`, reporting successful child and valid final limits/events
5. The App's final `max`, `oom`, `oom_kill` lines, final healthy probe and unchanged installed Canary
6. `probe_cleanup=complete`, as the final nonempty line

Validate the complete receipt with `python3 scripts/verify-canary-green.py --report RECEIPT CONFIG_ID VERSION`. CPU and route checks are unchanged. The report exposes raw total-memory p95/max and nearest-rank tail metrics; it does not convert older receipts into qualification evidence.

`--driver-only` checks isolated helper timing/cgroup evidence without image/version arguments. It never authorizes Green qualification or publication. The full release invocation requires the complete profile and workload evidence.

## Failed and historical evidence

Preserve earlier failed receipts, scripts and checksums. Earlier receipts, including v2, remain historical. This profile verifies the current Board-scoped workload and final driver telemetry. Malformed historical timing such as `11.:00` remains invalid. Do not repair old raw CSV, attach new telemetry to an old run, or relabel a diagnostic result as passing. Run a new physical benchmark after the reviewed source and profile are adopted.

Run `pnpm --filter @meitheal/tests test governance/canary-green-receipt.spec.ts` for deterministic boundaries, tampering and publication fail-closed checks. Short isolated AMD64 helper tests can verify normal child completion, failed child status and cgroup-event rejection using the installed immutable AMD64 counterpart; those tests are not a Green run. Preserve their raw output and confirm their owned containers were removed. Physical Green operation and source/image promotion remain separate, explicitly authorized steps.
