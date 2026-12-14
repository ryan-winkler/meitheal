---
type: "Reference"
title: "Security assurance case"
description: "What Meitheal protects, its trust boundaries, and the evidence that its security requirements are met."
---

# Security assurance case

This page explains what you can and cannot expect from Meitheal's security, and why we believe the expectations hold. It covers the Home Assistant App (`meitheal-hub`), the web application in `apps/web`, the domain packages in `packages`, and the optional Home Assistant integration in `integrations/home-assistant`. Report a weakness through the [security policy](../SECURITY.md).

## Security requirements

### What you can expect

1. **Only people Home Assistant has signed in can use Meitheal through Ingress.** In App mode, every page and API request must arrive through the Home Assistant Supervisor Ingress proxy, come from the App's own loopback address, or carry a valid Meitheal agent token. Other requests receive 401 or 403. The one exception is `GET` or `HEAD /api/health`, which answers without authentication so the Supervisor watchdog can check the App. It returns service status, version, uptime, database and schema status, and whether Home Assistant is reachable, but no household data.
2. **Identity comes only from the trusted route.** Meitheal reads the Home Assistant user ID and admin group from forwarded headers only when the request came through the Supervisor, and it validates their format. Task attribution uses that verified identity.
3. **Agent tokens grant only their scopes.** Tokens for automations and AI agents are random 256-bit values with an `mth_` prefix. Meitheal stores only their SHA-256 hash, shows the plaintext once, and checks the required scope on every request. Tokens can be revoked.
4. **Household data stays local.** Tasks and settings live in SQLite on the App's data volume and are included in Home Assistant backups. Stored CalDAV passwords are encrypted at rest with AES-256-GCM; other SQLite tables and Home Assistant backups are stored in plaintext unless encrypted by the host or backup target. Meitheal sends data elsewhere only to destinations an administrator configured, such as webhooks, calendars, Grocy, or a Loki endpoint.
5. **Browsers are protected from common web attacks.** Responses carry a Content Security Policy without `data:` scripts, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `X-Content-Type-Options: nosniff`, a strict referrer policy, and a permissions policy that denies camera, microphone and location. Outside Ingress, browser state-changing API calls normally require same-origin proof; in App mode, middleware skips this CSRF check for authenticated loopback callers and requests carrying valid agent tokens.
6. **Logs do not reveal secrets.** The structured logger redacts sensitive field names and values matching its configured patterns for tokens, passwords, API keys, bearer and Supervisor credentials, and email addresses; unlabeled secrets embedded in free-text messages may remain, so logs should not be assumed safe to share unreviewed.
7. **Releases can be traced to source.** Stable images after version `0.0.1` are built by GitHub Actions from pushes to the `release` branch or matching `v*` tags, smoke-tested, and published with a signed build provenance attestation that records the exact source commit and workflow ref; version `0.0.1` and earlier predate attestations and are verified by image digest. See [verify a release image](../SECURITY.md#verify-a-release-image).

### What Meitheal does not protect against

- **A compromised Home Assistant.** Meitheal trusts Home Assistant's authentication and the Supervisor. Anyone who controls Home Assistant or its host controls Meitheal and its data.
- **Household members with access.** Every signed-in Home Assistant user can see household tasks. Meitheal separates administrators from other users for settings and credentials, but it is not designed to keep secrets between members of one household.
- **Running outside Home Assistant on an untrusted network.** The standalone and development modes are for local testing. They do not add a login of their own.
- **Data you send to third parties.** Once a webhook, calendar, AI assistant, or other integration receives data, its own security applies.
- **Physical access and backups.** Apart from AES-256-GCM encryption for stored CalDAV passwords, the SQLite database and Home Assistant backups are not encrypted by Meitheal. Protect the host and the backup location.

## Threat model

The assets are household task data, people's identities and activity, integration credentials (Home Assistant, CalDAV, Grocy, webhook secrets, agent tokens), and the integrity of published images.

| Threat actor | Example goal | Main controls |
| --- | --- | --- |
| Someone on the local network without a Home Assistant login | Read or change tasks by calling the App directly | Ingress-only access in App mode, token authentication, rate limits |
| A malicious web page visited by a household member | Make the browser change tasks (CSRF) or run script in Meitheal's origin (XSS) | Same-origin checks, CSP, output escaping, `frame-ancestors` policy |
| A leaked or over-scoped automation token | Do more than the automation needs | Hashed tokens, per-route scope checks, assigned-only scopes, revocation, bot rate limit |
| An attacker controlling an integration response or imported file | Inject markup, exhaust memory, steal credentials via redirect, or reach internal services | Input validation, bounded request/response bodies, import size limits, URL + connect-time DNS outbound checks (`fetchOutbound`), CalDAV same-origin redirect/href pinning |
| Someone reading logs or diagnostics | Collect credentials or personal data | Log redaction, private log mode, no secrets in diagnostics |
| A supply-chain attacker | Ship modified code or dependencies | Pinned actions, frozen lockfile, Dependabot, dependency review, CodeQL, signed provenance |

[ADR 0004](decisions/0004-threat-model.md) records the original threat model baseline and integration boundary updates.

## Trust boundaries

1. **Browser to Supervisor Ingress.** Home Assistant authenticates the person. Meitheal does not see their password.
2. **Supervisor to the App.** The App accepts identity headers only from the Supervisor's address and only in the expected format (`apps/web/src/domains/auth/ingress.ts`, `apps/web/scripts/ingress-transport.mjs`).
3. **Automations and agents to the App.** Callers outside Ingress must present an agent token (`apps/web/src/lib/agent-token-guard.ts`, `packages/domain-auth/src/agent-tokens.ts`).
4. **The App to Home Assistant Core and the Supervisor.** The App uses the Supervisor token that Home Assistant provides. It never exposes that token to the browser.
5. **The App to external services.** Webhooks, n8n, CalDAV calendars, Grocy, Loki, and other integrations cross this boundary. Outbound requests always verify TLS certificates (trusting custom local CAs only through `NODE_EXTRA_CA_CERTS`) and sign webhook payloads with HMAC-SHA256. Webhook, n8n, CalDAV, and Grocy traffic goes through `fetchOutbound`, which rejects embedded URL credentials and implicit redirects, validates both URLs and connect-time DNS answers against cloud metadata and Supervisor targets, and pins CalDAV redirects and collection hrefs to the configured origin; Grocy also validates base URLs via `validateGrocyBaseUrl` (resolving Supervisor-detected Grocy add-ons to their direct internal container URLs rather than `http://supervisor/*`), and Loki validates `http:`/`https:` schemes without embedded credentials and rejects implicit redirects (`redirect: "error"`).
6. **The custom integration inside Home Assistant Core.** It talks to the App over the internal Supervisor network, at the App's Supervisor host name (for example `local-meitheal`) on port 3000, with a scoped token. It registers two administrator-only Home Assistant LLM APIs (a read-only lookup and a task-management API, each requiring explicit enablement on a conversation agent) and an administrator-authenticated MCP HTTP endpoint (`POST /api/meitheal/mcp`).

## Secure design principles applied

| Principle | How Meitheal applies it |
| --- | --- |
| Economy of mechanism | Authentication is delegated to Home Assistant instead of adding another login. One middleware applies access, rate limits and headers to every route. |
| Fail-safe defaults | Requests without verified transport or a valid token are refused. Invalid URLs are treated as private and rejected. Unknown token scopes are dropped, and scopes kept from earlier releases authorize no routes. |
| Complete mediation | The middleware checks every page and API request, including agent discovery paths. Routes check scopes again for sensitive actions. |
| Open design | The source, security policy, and this assurance case are public. Security does not depend on hiding the design. |
| Separation of privilege | Administrator-only settings and credentials are separate from everyday task actions. Write scopes are separate from read scopes. |
| Least privilege | Workflows declare minimal `permissions`. The App runs under an AppArmor profile. Agent tokens carry only the scopes chosen for them. |
| Least common mechanism | Each agent gets its own token, and logs and activity record which token acted. |
| Psychological acceptability | Security is mostly invisible: people sign in to Home Assistant once, and tokens are created from Settings with plain descriptions of each scope. |
| Limited attack surface | The App publishes no host ports. It listens on port 3000 inside the internal Supervisor network, where Ingress and the custom integration reach it; requests there still need Ingress identity or an agent token. |
| Input validation with allowlists | Identity headers, IDs, enum values, URLs, and file uploads are validated against expected formats and sizes. |

## Common weaknesses and how they are countered

| Weakness (OWASP Top 10 / CWE) | Countermeasure |
| --- | --- |
| Broken access control (CWE-284, CWE-862) | Middleware enforces Ingress or token access; scope checks per route; Playwright specs cover denied cases. |
| Cryptographic failures (CWE-327, CWE-330) | Node's `crypto` module only: `randomBytes` and `randomUUID` for tokens and IDs, SHA-256 for token hashes, HMAC-SHA256 for webhook signatures, AES-256-GCM for stored CalDAV passwords (keyed from `SUPERVISOR_TOKEN` / `HA_TOKEN` or an atomically created `0600` per-install key beside the local database), Ed25519 for license keys. No home-made cryptography. |
| Injection (CWE-89, CWE-79) | SQL uses parameterized statements with bound arguments through the database client. Astro escapes output by default; client code uses the `escapeHtml` helper (`apps/web/src/lib/safe-html.ts`) where it builds markup. CSP limits script sources. |
| Insecure design | Decision records document trust choices; this assurance case is reviewed with each release. |
| Security misconfiguration | Security headers are set centrally (`apps/web/src/domains/auth/ingress-policy.ts`). Outbound integration calls always verify TLS certificates; local development CAs use Node's standard `NODE_EXTRA_CA_CERTS` trust store rather than disabling certificate verification. |
| Vulnerable components (CWE-1104) | Frozen lockfile, Dependabot for npm, pip, Docker and Actions, `pnpm audit` in CI, dependency review on pull requests, and overrides for known-vulnerable transitive packages. |
| Identification and authentication failures (CWE-287) | Home Assistant authenticates App users through verified ingress. [Standalone accounts](kcs/local-accounts.md) require host setup. A configured provider verifies credentials by default. Local passwords use salted scrypt. Browser tokens are random, hashed and revocable. |
| Software and data integrity failures (CWE-494) | Actions pinned to commit SHAs, signed build provenance, image digests verified with an anonymous pull before App Store promotion. |
| Logging and monitoring failures (CWE-532) | Structured, redacted JSON logs; audit events for changes; optional Loki and Grafana dashboards. |
| Server-side request forgery (CWE-918) | Shared outbound policy (`fetchOutbound`) for webhooks, n8n, CalDAV, and Grocy checks both URLs and connect-time DNS answers to block embedded URL credentials, cloud metadata services, the Home Assistant Supervisor API (by hostname, alias, and resolved IP), scoped IPv6 zone IDs, link-local, unspecified, IPv4-compatible, SIIT, non-`/96` NAT64, tunneling (6to4/Teredo/ISATAP), and reserved ranges, unmaps IPv4-mapped (`::ffff:0:0/96`) and well-known NAT64 (`64:ff9b::/96`) addresses before classification, and disables implicit redirects. `parseWebhookConfig`, Grocy URL validation (`validateGrocyBaseUrl` via `classifyNetworkHost`), and ad-hoc webhook test overrides (`POST /api/integrations/test-webhook`) reject loopback, private/shared-carrier (`100.64.0.0/10`), and unique-local addresses without following redirects (`parseWebhookConfig` rejects all IPv4-translation IPv6 literals, whereas `validateGrocyBaseUrl` and `fetchOutbound` classify the embedded IPv4 target for IPv4-mapped (`::ffff:0:0/96`) and well-known NAT64 (`64:ff9b::/96`) addresses while blocking SIIT, 6to4, and ISATAP; Grocy URLs and ad-hoc webhook overrides allow non-metadata `.internal` hostnames, Supervisor-detected Grocy add-ons resolve to their direct internal container URL rather than `http://supervisor/*`, and Grocy + ad-hoc webhook requests re-verify outbound DNS answers at connect time). CalDAV rejects literal loopback/private IP URLs and follows redirects only on the configured origin (`resolveCalDAVHref`). |
| Resource exhaustion (CWE-400) | Per-IP rate limits, a stricter limit for agent mutation endpoints, bounded request and CalDAV response bodies, import size limits, and capped in-memory maps. |

## Accepted risks

These choices weaken a control on purpose. Each one is reviewed with the Stable release.

| Choice | Why it is accepted | What limits it |
| --- | --- | --- |
| The CSP allows `'unsafe-inline'` scripts and styles. | Astro islands and the Home Assistant Ingress shell use inline bootstrap scripts. | Output is escaped by default, client code builds markup through `escapeHtml`, and `data:` script sources are not allowed. |
| Behind Ingress, `frame-ancestors` is `*`. | Home Assistant embeds Ingress pages in its own frontend, whose origin differs for each installation. | Ingress requests already require a Home Assistant session, and state-changing calls outside Ingress need same-origin proof. |
| Saved integration destinations may point at local network receivers. | Household automations and services such as n8n, Node-RED, CalDAV servers, or Companion Apps usually run on the local network. | Only an administrator can save a destination, `fetchOutbound` still blocks cloud metadata and the Home Assistant Supervisor API at URL and connect time, `validateGrocyBaseUrl` blocks loopback/metadata/Supervisor hosts and redirects, CalDAV pins credentials to the configured origin, and ad-hoc test URLs reject private/loopback addresses and redirects. |
| Supervisor mode trusts loopback callers inside the container. | The App's own server code calls its API over loopback, for example the Home Assistant connection and the MCP endpoint. | Nothing outside the container can use the loopback address. |
| The App runs with `hassio_role: manager` and Home Assistant API access. | It discovers companion Apps such as Grocy and Node-RED through the Supervisor, and reads users, entities and calendars through Home Assistant Core. | The Supervisor token stays on the server, outbound integration traffic cannot reach the Supervisor API, and the AppArmor profile limits the container. |

## Evidence

- **Automated tests.** More than 200 Playwright specs (end-to-end, unit, and governance) and pytest suites run on every push and pull request in [CI](../.github/workflows/ci.yml). They include ingress header validation, agent scope policy, webhook signing, outbound URL/DNS and origin-pinning guards, CalDAV key lifecycle/migration, and CSP checks.
- **Static analysis.** CodeQL code scanning covers JavaScript, TypeScript, Python, and GitHub Actions. Codacy runs its analysis tools on every push and pull request and uploads the results to GitHub code scanning. OpenSSF Scorecard checks supply-chain practices weekly and on every push to `dev`.
- **Dependency monitoring.** Dependabot, dependency review on pull requests, and `pnpm audit` in CI.
- **Accessibility and behavior checks.** axe-core checks run inside the Playwright suite.
- **Review.** Every change goes through the [code review standard](../CONTRIBUTING.md#code-review-standard), including the security checklist item.

## Keeping this current

Update this page in the same pull request as any change to authentication, authorization, token handling, outbound requests, logging, or release signing. The maintainer reviews it with each Stable release.
