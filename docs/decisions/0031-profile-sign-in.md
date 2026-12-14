---
type: "Decision"
title: "ADR 0031: Sign in to one profile through separate trusted entry points"
description: "Keep automatic Home Assistant access and permit an independent sign-in without combining permissions."
---

# ADR 0031: Sign in to one profile through separate trusted entry points

- **Date** 2026-12-13
- **Status** Accepted. Standalone accounts and optional OpenID Connect use a separate service. Paired Home Assistant sign-in uses that standalone service. Human sign-in to the HA App remains ingress-only.
- **Deciders** Meitheal maintainers

## Context

Alex has a standalone Meitheal profile and wants to open those Boards with either a Home Assistant (HA) login or an independent method. People who use the HA App want automatic access through HA. Another household runs Meitheal without HA. Both need a way to identify each person. A task assignment in the [people directory](../../apps/web/src/domains/tasks/persistence/identity-repository.ts) is a name for work history. An administrator can associate one human assignee with one profile without reassigning tasks or changing permissions. This does not establish a login. The [request resolver](../../apps/web/src/lib/board-request-context.ts) has a local operator. Sharing that identity would give everyone the same access.

## Decision

Pin the installation mode and the authority for each entry point in persistent configuration. Preserve existing HA installations. Deny private access when the installation mode or restored state cannot be trusted. Missing credentials block the affected entry point. The standalone service and the HA App are separate installations. Never infer standalone mode from a lost HA connection. Apply the same rule to pages, APIs, streams and background work.

| Entry point | Who can sign in | What to do on failure |
| --- | --- | --- |
| HA App | [Verified ingress](../../apps/web/src/domains/auth/ingress.ts) identifies the HA user automatically. Only the HA identity and its existing grants apply. | Deny unknown or missing users. Ignore direct cookies. Keep passwords and callbacks off this listener. |
| Separate HTTPS address | A standalone installation starts with an administrator enrolled through the host. Use a password, a linked OpenID Connect (OIDC) identity or a separately verified linked HA user. | Ignore proxy identity headers and integration credentials. If a provider fails, allow only explicitly enabled alternatives or host recovery. |
| Automation | For Board operations on verified ingress, intersect human permissions with supplied agent scopes. Reject [MCP tool calls over ingress](../kcs/operations-runbook.md). Reject mixed bearer and browser credentials on direct routes. | Deny access to human account controls. Never substitute a local operator. |

Before enabling standalone access, require single-use setup from the host. Preserve the installation identity and grants. A configured provider handles credentials by default. Keep recovery under host control. Require an explicit host choice to permit local passwords alongside a provider.

In mixed mode require both proofs to add or remove OIDC on a password account. In provider-only mode prohibit OIDC unlinking. Require host recovery to create a first password after an explicit policy change. Provider-only enrolment and recovery use a one-time code and fresh signed OIDC proof.

First-password recovery after switching to mixed mode uses the host code and a new password. It does not require the issuer. This switch enables all retained passwords in the household. Use the stopped host’s `review` command to check every retained password before changing policy. Clear uncertain disabled passwords without enabling the account. If configuration is lost, use [offline migration and review](../kcs/local-accounts.md#review-retained-passwords-offline) with the listener stopped. Keep access closed until all accounts are reconciled.

Keep the provider subject reserved during recovery. Reconcile registration and pairing at standalone startup. Setup, recovery and link commands check the provider-only flag applied at startup or offline migration. Offline review, clearing a disabled password and locking a restore do not need that flag to match. Use the same registration and pairing settings as the service. Host commands cannot change policy and do not verify those settings. Recheck password eligibility at redemption. A credential policy switch invalidates all browser sessions and one-time codes, including host recovery. Suspend paired HA links on a switch. Require fresh proof of both identities before resuming them. A missing provider configuration must never silently enable passwords.

Invite people individually. Keep public registration off. Before migrating a local operator, require explicit confirmation of the original owner and grants. Stop on ambiguous ownership. Preserve [Board continuity](0026-board-continuity-enrollment.md). An administrator may reset a password after independently verifying the person. Require host control to recover the last administrator or a missing link proof. Audit recovery, revoke sessions and suspend suspect links.

An OIDC outage stops provider actions. An already paired HA method can still sign in while the OIDC registration and link remain intact. Disabling an upstream account alone does not remove standalone access. Disable the person in Meitheal when permitted. Administrators and sole eligible Board owners, including owners of retired Boards, cannot be disabled this way. When disablement is unavailable, the host can immediately suspend access with the recovery command.

Missing provider-only configuration blocks access. Adding, removing or replacing an OIDC registration intentionally suspends all linked methods, including HA links on password accounts. The extra re-verification ensures every linked login has a proven independent method after changing authorities. Use an available local password or recover the independent account with the host and then pair again.

Host recovery takes precedence over administrator resets. An administrator can restore a delegated identity only at its existing issuer. A provider-only registration change cancels all codes. Keep the stored profile name during recovery. Show it on the provider confirmation page. Password recovery signs the person in directly.

### Link two proven logins

1. Alex opens **Sign-in & security** at `/settings#sign-in` and proves control of an independent method again. Show the profile as **Alex Murphy** and `@alex`. Handles and email addresses never establish a link.
2. Require a fresh provider proof. To change an HA link, first verify the independent password or, for delegated accounts, use fresh OIDC proof of the same profile. Use the configured HA authority and immutable HA user ID, or the exact [OIDC issuer and subject](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability). Bind both proofs to one operation, browser, installation and account. Expire the operation after five minutes.
3. Display both accounts and the effect on access. Show the signed HA username alongside its display name and host. For OIDC show the issuer including its path and make the signed subject available on the private confirmation page to distinguish people with identical names. On confirmation, recheck both proofs, consume the request once and write the unique mapping atomically. Reject conflicting identities and concurrent claims. Require both proofs and a working remaining method to unlink. Route a lost method through recovery.
4. Resolve the linked login to a standalone profile with a usable independent method. Authorize that profile on every request. Its session does not convey HA privileges or depend on the type of credential used. Keep HA administration, Meitheal administration and [Board membership](0027-ordinary-board-workspaces.md) separate.

### Return to a Board

Support one configured HA authority and one optional OIDC issuer. Use exact HTTPS callbacks at `/auth/ha/callback` and `/auth/oidc/callback`. For both callbacks require [authorization code flow with S256 PKCE](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1.1) and single-use state bound to the initiating browser, operation and authority. For OIDC also verify the nonce, token signature, issuer, audience and lifetime. Qualify Pocket ID, Tinyauth or another issuer against the same requirements before listing support. Keep direct HA sign-in disabled until the configured authority meets these requirements, proves the individual user and permits immediate token revocation.

Before redirect, explain that the trusted host temporarily receives HA access and refresh tokens. Cancelling a link prevents the mapping but cannot undo that exchange. Discard the access token and attempt revocation for every received refresh token, including on failure. Deny sign-in without the signed removal receipt and successful cleanup response. A lost token response or failed cleanup can leave a session in HA. Direct the person to review and remove unfinished sessions in HA before retrying.

Without a direct session, start direct HA authorization only when the person chooses **Continue with Home Assistant**. For either provider, require any entered handle to match the verified profile. Offer automatic OIDC sign-in only for a qualified issuer by explicit choice on that browser. Attempt it once for the expected linked subject. On mismatch, cancellation or error, stop at the chooser. Sign-out, account switching, revocation and absolute expiry end the local session and revoke automatic entry even if the provider remains signed in. Require deliberate sign-in and a fresh opt-in to resume automatic entry. HA continues to control the HA App session.

Run one web process per household. Keep up to 128 pending sign-in operations and 512 return destinations in memory for five minutes. At capacity refuse further identity flows or fall back to Boards for a new destination. A restart loses pending flows and destinations. Start again if needed. Keep the intended destination on the server. Allow only known internal routes, such as `/boards/HOME` and `/tickets/HOME-42`. Recheck current access before opening one. Never put account IDs, proofs or ingress sessions in shared links.

### Deployment boundary

The HA App has no independent listener. It continues to identify people through Supervisor ingress. The separate standalone service can pair with a specific Core installation through [Meitheal Sign-in](../../integrations/home-assistant/custom_components/meitheal_sign_in/README.md). Core confirms the native user and removes the temporary credential before signing a fresh challenge. The operator keeps a unique key outside restored data and rotates it on replacement. A standalone link cannot import HA permissions. Operating a separate service costs an additional HTTPS endpoint and a paired Core component. The HA App database and Supervisor trust remain isolated. The standalone host processes temporary HA tokens, shows the verified identity and retains the linked user ID. Any task integration is configured separately.

A future direct listener for the App would require isolated transport, confirmation from the same user through verified ingress, revocation history and intersection of overlapping grants. Sharing a database across these modes is unsupported.

## Alternatives and consequences

- Matching by name or trusting a forwarded username makes account ownership depend on mutable data. Separate proof costs one confirmation and keeps linked identities unique.
- Combining grants at sign-in could transfer HA privileges to another entry point. Separate grants require an explicit Board decision.
- For [standalone browser sessions](../kcs/browser-sessions.md), default to a browser cookie with a 12-hour server limit. Fixed expiry extends to 365 days. Unlimited removes scheduled server expiry and renews the one-year cookie on later visits, increasing lost-device exposure. HA and operator mode provide only a dismissible device pause. The following verification rules apply to standalone sessions. Recheck live access at each event or heartbeat. Other tabs leave on a browser change notification or failed authorization. Hide pages on backgrounding and verify before resuming. Visible tabs poll every minute. A disconnected visible tab can retain previously displayed content until hidden or reconnected. Lock a lost device and revoke upstream sessions as well as standalone access. Separate cached data and queued writes by installation, authority, entry point, actor and Board. Revalidate each write before replay. Never move a draft to another person.
- On link changes, disablement, recovery or authority replacement, invalidate affected sessions, pending proofs and subscriptions. Bind HA links to the verified installation. If continuity is uncertain, suspend access and linking through that authority. A replacement at the same address requires a new pairing key or OIDC registration. Reusing the same credentials would make a replacement indistinguishable. Require fresh proof of both identities before linking again. A snapshot cannot recover later revocations. Before reopening, the host must reconcile disabled accounts, grants and retired logins against a separate current owner-approved access record. Require a matching [retired login checksum](../kcs/local-accounts.md) before reopening. Without that record keep access locked. An unlinked HA identity cannot sign in to a standalone profile.
- For paired HA, verify native sign-in, removal before the signed receipt, idempotent HTTP cleanup and a second unrelated user on real Core. Before enabling a method, verify two independent users, recovery, changed grants, stale tabs and queued work after a restart. Confirm existing ingress, Companion and automation behavior on local Supervisor and physical HA hardware.
