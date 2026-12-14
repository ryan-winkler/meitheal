---
type: "Runbook"
title: "Releasing Meitheal"
description: "Qualify App images and promote a verified version to the Home Assistant App Store."
---

# Releasing Meitheal

Home Assistant discovers both channels through the [Meitheal add-on repository](https://github.com/ryan-winkler/meitheal-ha-addon). Keep existing Store entries and App slugs when updating a channel. The optional Core integration has a separate [Marketplace release process](home-assistant-marketplace.md).

Maintain one Canary App entry in `meitheal-hub-canary/config.yaml`, with slug `meitheal_canary` and image family `ghcr.io/coolock-village/meitheal-canary-{arch}`. Settings and other feature work ship through this same Canary. The Stable manifest remains in `meitheal-hub/config.yaml` with slug `meitheal`. Release preparation, image metadata and staging validate both canonical manifests and reject additional root App manifests, including Settings, preview and extra experimental variants. Staging checks the destination repository before writing files. Remove an obsolete extra manifest through its reviewed retirement process before staging.

Canary publication retains the existing Coolock Village packages. The source repository and image source label remain `ryan-winkler/meitheal`, and discovery remains `ryan-winkler/meitheal-ha-addon`. The release-host publisher derives its destination from the canonical image template. This registry owner does not change package visibility or repository association, and does not grant the source repository's Actions token access to the packages.

This repository guard covers the release tooling. Supervisor installations from other repositories or manually created local Apps require separate device checks and cleanup.

## Move a Canary from the legacy private Store repository

Supervisor derives the installed App ID from its repository URL. The public repository gives Meitheal Canary a new internal ID. Use the public HTTPS URL without credentials. [Supervisor Store API](https://contributors.home-assistant.io/apps/supervisor-api/store/)

This delivery updates the existing same-installation Canary. Do not uninstall it or transfer its database to a new Store ID as a release step. A new repository ID does not inherit its data volume or independently current Board authority. Cross-installation re-certification is not implemented; a matching historical database/marker pair cannot authorize the target.

Before any later transition, specify, approve, implement and rehearse target authority re-certification in an isolated Supervisor. Follow [the transfer boundary](home-assistant-backup-and-restore.md#move-data-between-store-repositories), preserve the original current checkpoint and exact image, and keep protected work locked until that procedure establishes target authority. Only then plan the one-Canary installation transition, data/options transfer, authenticated acceptance and shortcut/integration updates. Do not relabel source custody as target custody.

| Channel | Source ref | App version | GHCR image |
| --- | --- | --- | --- |
| Canary (primary dev) | `dev` branch (default) | The first 12 characters of its commit ID | `ghcr.io/coolock-village/meitheal-canary-{arch}:{version}` |
| Beta (mostly unused) | `main` branch (explicit promotion) | Prerelease / qualification | — |
| Stable (full release) | `release` branch or matching `vX.Y.Z` tag (explicit promotion) | `0.0.{digit}` from the Stable App manifest | `ghcr.io/ryan-winkler/meitheal-{arch}:X.Y.Z` |

## Qualify the release

Use the [Canary Store listing](../../meitheal-hub-canary/README.md) to explain how to identify a preview by its source commit. Keep its version tied to the exact image tag. Record notable previews in the Canary changelog.

Before a Stable release, compare the last published tag with the reviewed source. Include any upgrade actions at the top of the root changelog, the Stable App changelog and the GitHub release. Update the Store description and guides when capabilities change. Keep the latest Stable entry first in the root changelog. The image includes this file for **Settings → App & Companion → Changelog**. The packaged smoke test checks that Settings renders release entries and the Stable version. When Store files link to a version tag, push the matching tag at the reviewed release commit before publishing the listing. Verify that the linked guides and images resolve. After publication check the notes on the installed App and the update offered in the Store.

The [CI workflow](../../.github/workflows/ci.yml) runs on pull requests and pushes across `dev`, `main`, and `release`. Feature work targets `dev` (the primary branch and only branch that accepts automated pushes); `main` stays reserved as a mostly unused beta channel, and `release` stays reserved for full releases. Feature branch updates use the pull request run to avoid duplicate push and pull request checks for the same update. PR checks include docs-only edits. Editing a PR, including changing its base branch, starts a fresh CI run for GitHub’s new test merge commit. Keep the automated summary in the CodeRabbit walkthrough so it cannot restart an unchanged run by rewriting the PR description. After changing the base, wait for the new PR run before merging. Track the run for the specific PR and tested merge tree. Separate branch pushes can run additional checks on the same source revision. Coverage uploads are advisory and run separately from the test jobs. Same-repository PRs from Dependabot and fork PRs run the tests without secret-backed coverage uploads.

1. Run the required checks and review findings for the intended source commit.
2. Follow the [Supervisor devcontainer runbook](home-assistant-devcontainer.md) for ingress, permissions, install, update and restart. Exercise [backup and restore](home-assistant-backup-and-restore.md) with disposable data.
3. Verify the intended Home Assistant version, supported architectures, and the resource budget on the target hardware. Record the tested source commit and image digest.
4. Only when cutting a new full release, bump by `+0.0.1` within `0.0.{1..9}` with `node scripts/bump-version.mjs patch` (never bump without maintainer direction; major/minor/skips require `--force-semver`). Check the edited files with `node scripts/check-version-sync.mjs`. Merge through review to `release` (or push the exact matching tag after promotion).
5. For canary, use the hosted smoke workflow to check native builds from `dev`. Build and retain the candidate images on the release host. Qualify those exact images before publication.

## Pull-request image checks

The [App container smoke workflow](../../.github/workflows/container-smoke.yml) lists its covered paths: the Dockerfile, both channel build manifests, the lockfile, root/web/domain package manifests, workspace configuration, root/web TypeScript configuration, Astro configuration, and image smoke helpers. Changes to these files run native amd64 and ARM64 builds against both channel bases. The checks detect absolute font paths in packaged CSS, including quoted and spaced URLs, and run the existing migration, startup, health and task-creation smoke test against the Home Assistant base runtime. Run the workflow manually from `main` to verify the combined result after several merges. The jobs do not publish images or update App Store discovery. This catches builder-version changes that the host Node checks cannot cover; it does not replace Supervisor or physical-device qualification.

## Hosted builds and stable publication

The [Stable workflow](../../.github/workflows/publish-addon-images.yml) builds and tests images on native amd64 and ARM64 runners before pushing to GHCR and signing a Sigstore build provenance attestation (`actions/attest-build-provenance`) for each published image. The smoke test checks migrations, starts the packaged server with disposable SQLite data, opens Today and creates a task. An existing version tag is accepted only when its image has the expected source revision and App metadata and passes the same smoke test.

After merging the reviewed promotion into `release`, merge that exact commit into `main` with a merge commit so the ancestry check can follow it. If the automatic Stable run started first and failed its source check, rerun that same job with `gh run rerun RUN_ID --repo ryan-winkler/meitheal` once the release commit is reachable from `main`.

For Stable, a fresh runner pulls both versioned images anonymously from GHCR and checks their digests against the build outputs. When `ADDON_REPO_TOKEN` is set, the workflow commits the manifest, docs, and assets to the App repository with both digests in the commit message. Stable promotion rejects a version lower than the advertised version.

If the workflow summary requests manual App Store publication, confirm both architecture jobs and the anonymous image check succeeded. Record the release commit and both image digests. Verify each image with `gh attestation verify oci://IMAGE@DIGEST --repo ryan-winkler/meitheal --signer-workflow ryan-winkler/meitheal/.github/workflows/build-app-image.yml --source-digest RELEASE_COMMIT`. Check out that release commit in a clean directory and run `node scripts/app-release.mjs stage stable VERSION APP_CHECKOUT` against a clean App repository `main` checkout. Review the Stable files, verify source and destination refs, and push the catalog commit with the release commit and both digests.

The App Store previously served Canary `fec6e08e09f3` under the Stable slug `meitheal`. Stable `0.0.2` replaced that temporary entry with the Stable image family after verification. Back up the installed App before upgrading from a temporary entry.

The [Canary workflow](../../.github/workflows/publish-canary-images.yml) runs the same build and smoke test on both native architectures. It uses local image tags and has no package permissions or App repository credential. The Actions job summary records the tested revision and links to the release-host procedure for hardware qualification and publication.

Before Green qualification, verify that both exact images have Alpine zlib version `1.4-r0` or later installed. The runtime Dockerfile enforces that minimum even when the Home Assistant base is cached. [Alpine security tracker](https://security.alpinelinux.org/vuln/CVE-2026-4738)

Both App directories receive the same profile from `meitheal-hub/apparmor.txt`. Supervisor loads it under each installed App ID. Check the effective profile on a host with AppArmor enforcement and keep Protection mode enabled during qualification. [AppArmor in Home Assistant](https://contributors.home-assistant.io/apps/guides/security/#apparmor).

The release smoke test drops `CAP_KILL` to match Supervisor Protection mode. It checks that the web process remains a child of the App launcher under the `meitheal` account and exits after `SIGTERM`. If the App logs repeated `addon.startup` and `EADDRINUSE` messages while the health endpoint stays green, check the web process parent. A listening process adopted by PID 1 can still answer health requests while the launcher restarts.

Distributed App images carry the OCI license label `LicenseRef-Proprietary`; this is separate from the source license files shipped for attribution. Both local and hosted build scripts preserve that label.

Both workflows use standard GitHub-hosted Linux runners on both architectures. GitHub makes these runners available without compute charges for public repositories. Private use draws from the account’s included Actions minutes. [Runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) · [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

## Qualify and promote a canary from a release host

Run this from a clean source checkout on a trusted Linux host with Git, Node, Python 3.10 or later, jq, GitHub CLI and rootless Podman. Build ARM64 natively or with configured ARM64 emulation, then qualify it on the physical Green. Coordinate a single publisher before any registry writes and keep other publishers idle. The tag check and push are separate operations.

1. Run `bash scripts/publish-canary-local.sh build amd64` and `bash scripts/publish-canary-local.sh build aarch64`. Each build extracts committed source with readable container file modes inside a private build directory, then uses the same Home Assistant base and the same smoke test as CI. Retain both images and record their full `sha256:` config IDs. To transport the ARM64 image, use `podman save --format docker-archive IMAGE_ID` and `podman load`. Verify the ID after loading and save the raw fixed 2,000-task Green benchmark log as a regular file. Keep the log with the private release evidence.
2. After qualification and review, check out current source `dev` (the primary Canary branch; pass `CANARY_SOURCE_REF=refs/heads/main` only for an explicit Beta promotion). If the reviewed commit has a different SHA, build and qualify that exact revision. Use a classic PAT with `write:packages` and access to both canonical per-architecture packages. Pipe it from an approved credential store to the publisher's stdin.

   On a release host that can run both retained candidates, promote them in one invocation. Use a separate, clean checkout of App repository `main`. The command checks the Green receipt and smoke-tests both local images before login, publishes ARM64 first, verifies anonymous pulls for both architectures and stages the App files locally for review. If a push succeeds and a later check fails, retry with the same image IDs after correcting the failure. Matching existing tags are reused.

   ```sh
   bash scripts/publish-canary-local.sh promote AMD64_IMAGE_ID ARM64_IMAGE_ID GHCR_USER APP_CHECKOUT GREEN_RECEIPT
   ```

   For separate publication and staging, publish each image with the same Green receipt and ARM64 ID, then follow step 3.

   ```sh
   bash scripts/publish-canary-local.sh publish aarch64 ARM64_IMAGE_ID GHCR_USER ARM64_IMAGE_ID GREEN_RECEIPT
   bash scripts/publish-canary-local.sh publish amd64 AMD64_IMAGE_ID GHCR_USER ARM64_IMAGE_ID GREEN_RECEIPT
   ```

   Before registry login, the command recomputes the Green gates from the raw log and checks the exact ARM64 config ID, running version and retained image metadata. The receipt must include the driver’s measured wall time, samples at the expected cadence and a final cleanup marker after the measurements and health checks. The command smoke-tests the image being published and refuses to replace an existing tag with a different image. After the push it verifies the digest and image metadata with a fresh anonymous pull before printing the digest. The receipt must come from the trusted release operator’s physical run. The verifier checks consistency and thresholds, and the raw log carries no signature attesting to its origin.

   The publisher can create a tag when the authenticated registry lookup reports that the tag or package does not exist. Authentication, permission and service errors stop publication. GitHub initially creates personal Container Registry packages as private. On the first publication, an image push can succeed while the anonymous verification still fails. Review the package history and image identity in the canonical namespace before making each package public. GitHub applies public visibility permanently to the package and its entire version history. Retry the publish command with the identical image ID and Green receipt to verify the existing tag. [GitHub Container Registry publishing](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#pushing-container-images)

3. If you published the images separately, run `bash scripts/publish-canary-local.sh stage AMD64_DIGEST AMD64_IMAGE_ID ARM64_DIGEST ARM64_IMAGE_ID APP_CHECKOUT GREEN_RECEIPT` with a clean checkout of the current App repository `main` (preserving `CANARY_SOURCE_REF=refs/heads/main` if staging an explicit Beta promotion from a detached checkout). It rechecks the Green receipt and pulls both tags without credentials from an empty image store. It verifies their digests, qualified image IDs and App metadata before writing the Canary files. If either package denies anonymous access, leave the advertised version alone. Public visibility applies to the whole package, including previous versions. Review the existing images before changing that setting. [GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)
4. Review the resulting files. A discovery push can trigger an installation on a device with automatic App updates enabled. Capture the target device’s pre-upgrade backup and rollback evidence before pushing. Recheck the current source `dev` SHA (or `main` for explicit Beta promotion) against the reported revision immediately before submitting the App repository change through its normal branch rules. Include the source revision and both digests in the commit message. Verify the offered and installed versions in Supervisor.

### Read the Green performance receipt

Run `python3 scripts/verify-canary-green.py --report GREEN_RECEIPT ARM64_IMAGE_ID VERSION`, using the 12-character Canary version. The JSON reports individual gates even when a complete receipt fails. The command still exits nonzero on failure. Keep the raw receipt with the report. Use the versioned [Green benchmark contract](green-canary-benchmark.md), including the fixed helper, script hashes and final driver telemetry; historical receipts do not qualify under the new profile.

The release minimum is 128 MiB idle and 160 MiB active within the unchanged 192 MiB hard cap. The 64/96 MiB figures remain optimization goals. App memory accounting, CPU and route latency definitions are unchanged.

| Release gate | What the fixed workload measures |
| --- | --- |
| Idle memory below 128 MiB | The largest of 12 cgroup `memory.current` samples under the nearest-rank p95 calculation. |
| Active memory below 160 MiB | Nearest-rank p95 of sampled `memory.current` during the 105-cycle workload. The report also includes the sampled maximum and the observed cgroup high-water mark when available. |
| Mean active CPU at or below 15% of one core | Cgroup CPU time divided by the elapsed time between active samples. The window includes the fixed 2.5-second pause in each cycle. The report also includes interval CPU and throttling to show bursts the mean can hide. |
| Every route p95 at or below 350 ms | The 100th value in ascending order for each set of 105 complete loopback HTTP responses. The report shows p50, maximum and the number above 350 ms, so up to five slow responses remain visible even when the gate passes. |

Charged cgroup memory includes anonymous memory, file cache and kernel charges. Treat a single run as a repeatable release screen. Record repeated runs with the same image and workload when investigating variance. For installed acceptance, separately check browser interactions through Home Assistant ingress and observe the installed App with Home Assistant connected. Loopback curl records the full response, including transfer and writing the response to a file. Browser rendering, ingress and Home Assistant integrations have separate costs. [Linux cgroup memory accounting](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files) · [curl timing fields](https://curl.se/docs/manpage.html#-w)

## Verify the contribution check

The [CLA workflow](../../.github/workflows/cla.yml) runs trusted repository code and uses the job token to maintain the signature ledger, post the signing prompt and set the **Contributor License Agreement** status on the checked pull request head. The contributor’s fork code runs in the separate read-only CI workflow. CLA writes run one at a time on the shared ledger branch. Each base change queues a fresh CLA decision. GitHub retains up to 100 pending jobs in the shared queue. If a check remains missing after a cancelled run or a full queue, a contributor can comment `recheck` on that PR and confirm the **Contributor License Agreement** status on its current head. A green **Record CLA decision** job alone does not attest to a signed CLA.

Before enabling the workflow on a new public repository, review the existing signature records for publication and seed `signatures/version1/cla.json` on `cla-signatures` with the approved ledger. For a new ledger, start with `{"signedContributors":[]}`. Preserve valid existing signatures when migrating. The job token needs write access to the ledger branch.

Rehearse from a fresh fork using standard hosted runners. Open a pull request with an unsigned account, confirm the status requires a signature, sign with the documented phrase, and confirm the matching pull request status passes and exactly one ledger entry appears. Repeat a recheck and verify an unrelated user or ordinary issue comment cannot write the ledger. Include simultaneous signatures, a busy pull request thread and two forks with the same branch name in the rehearsal. Require **Contributor License Agreement** from GitHub Actions and the read-only CI checks in the protected branch rules. After the rehearsal, remove the obsolete `CLA_TOKEN` secret if no other workflow uses it.

## Recover a failed run

- If GHCR denies a stable publication job access, verify that the package is linked to the source repository and grants its workflow permission to publish. Publication aborts if it cannot distinguish an absent version tag from denied access. For canary, check the release-host credential and access to both packages.
- If anonymous verification fails after publication, check the visibility of both per-architecture packages. A successful push may have already created the tag. Retry with the same image and receipt once access is fixed. Keep the App Store on its advertised version until the images can be pulled without credentials. [Container registry access](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
- If the last step cannot write the App repository, verify `ADDON_REPO_TOKEN` has only the permissions required to update contents in that repository. This workflow uses normal Git pushes, which respect branch rules.
- Retry a failed stable run on its matching tag, or a failed canary smoke run on current `dev` (or `main`). For a failed canary publication, retry with the same qualified image ID and source revision.
- After promotion, reload the App Store in Home Assistant and check that the offered version and installed image match the release commit. If a canary cannot start after an update, follow the [rollback runbook](home-assistant-backup-and-restore.md).

The image build passes the publication version to both Astro and the App runtime. The release smoke check requires the health endpoint to report that version. Local builds without a version override use the stable version in the App manifest.
