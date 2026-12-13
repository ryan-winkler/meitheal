---
type: "Decision"
title: "ADR 0031: Sign in to one profile through separate trusted entry points"
description: "Keep automatic Home Assistant access and permit an independent sign-in without combining permissions."
---

# ADR 0031: Sign in to one profile through separate trusted entry points

- **Date** 2026-12-13
- **Status** Accepted. Standalone accounts and optional OpenID Connect use a separate service. HA profile linking still requires a verified authority and isolated entry point.
- **Deciders** Meitheal maintainers

## Context

Alex uses Home Assistant (HA) on a phone and wants to open the same Board from a laptop. Another household runs Meitheal without HA. Both need a way to identify each person. A task assignment in the [people directory](../../apps/web/src/domains/tasks/persistence/identity-repository.ts) is a name for work history. It proves no control over a login. The [request resolver](../../apps/web/src/lib/board-request-context.ts) has a local operator. Sharing that identity would give everyone the same access.

## Decision

Pin the installation mode and the authority for each entry point in persistent configuration. Preserve existing HA installations. Deny private access when the installation mode or restored state cannot be trusted. Missing credentials block the affected entry point. Failure of the optional direct listener leaves verified ingress available. Never infer standalone mode from a lost HA connection. Apply the same rule to pages, APIs, streams and background work.

| Entry point | Who can sign in | What to do on failure |
| --- | --- | --- |
| HA App | [Verified ingress](../../apps/web/src/domains/auth/ingress.ts) identifies the HA user automatically. An active link selects that profile. A never-linked user retains existing HA access. | Deny unknown or missing users and revoked links. Ignore direct cookies. Keep passwords and callbacks off this listener. |
| Separate HTTPS address | A standalone installation starts with a local administrator. An HA installation can opt into this address only after verifying isolation from ingress. Use a password, a linked OpenID Connect (OIDC) identity or a separately verified linked HA user. | Ignore proxy identity headers and integration credentials. If a provider fails, allow only explicitly enabled alternatives or host recovery. |
| Automation | On verified ingress, intersect human permissions and supplied agent scopes. Reject mixed bearer and browser credentials on direct routes. | Deny access to human account controls. Never substitute a local operator. |

Before enabling direct access on either installation, require single-use setup from the host. Preserve the installation identity and grants. A configured provider handles credentials by default. Keep recovery under host control. Require an explicit host choice to permit local passwords alongside a provider. Require proof of both methods to connect or disconnect an existing password. A provider-only account instead requires a single-use enrolment code and fresh signed provider proof for the same operation. Keep the provider subject reserved during recovery. Changing policy invalidates existing browser sessions and administrator-issued codes. A missing provider configuration must never silently enable passwords. Invite people individually. Keep public registration off. Before migrating a local operator, require explicit confirmation of the original owner and grants. Stop on ambiguous ownership. Preserve [Board continuity](0026-board-continuity-enrollment.md). An administrator may reset a password after independently verifying the person. Require host control to recover the last administrator or a missing link proof. Audit recovery, revoke sessions and suspend suspect links.

### Link two proven logins

1. Alex opens **Sign-in methods** at `/settings#sign-in` and proves control of an independent method again. Show the profile as **Alex Murphy** and `@alex`. Handles and email addresses never establish a link.
2. Require fresh interactive proof of the second identity. Use the configured HA authority and immutable HA user ID, or the exact [OIDC issuer and subject](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability). When linking an HA identity on an HA App installation, also require confirmation from the same HA user through verified ingress. Bind both proofs to one operation, browser, installation and account. Expire the operation after five minutes.
3. Display both accounts and the effect on access. On confirmation, recheck both proofs, consume the request once and write the unique mapping atomically. Reject conflicting identities and concurrent claims. Require both proofs and a working remaining method to unlink. Route a lost method through recovery.
4. Retain the sign-in method in each authorization decision. Use explicit profile grants for shared access. Existing HA-only grants stay on HA until a Board owner replaces them. When both grants apply on ingress, enforce their intersection. Hold ambiguous grants for owner review. Keep HA administration, Meitheal administration and [Board membership](0027-ordinary-board-workspaces.md) separate.

### Return to a Board

Support one configured HA authority and one optional OIDC issuer. Use exact HTTPS callbacks at `/auth/ha/callback` and `/auth/oidc/callback`. For both callbacks require [authorization code flow with S256 PKCE](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1.1) and single-use state bound to the initiating browser, operation and authority. For OIDC also verify the nonce, token signature, issuer, audience and lifetime. Qualify Pocket ID, Tinyauth or another issuer against the same requirements before listing support. Keep direct HA sign-in disabled until the configured authority meets these requirements, proves the individual user and permits immediate token revocation. After each HA exchange, discard the access token and revoke the temporary refresh token even on failure. Deny sign-in if cleanup cannot be confirmed.

Without a direct session, start direct HA authorization only when the person chooses **Continue with Home Assistant**. Offer automatic OIDC sign-in only for a qualified issuer by explicit choice on that browser. Attempt it once for the expected linked subject. On mismatch, cancellation or error, stop at the chooser. Sign-out, account switching, revocation and absolute expiry end the local session and revoke automatic entry even if the provider remains signed in. Require deliberate sign-in and a fresh opt-in to resume automatic entry. HA continues to control the HA App session.

Keep the intended destination on the server. Allow only known internal routes, such as `/boards/HOME` and `/tickets/HOME-42`. Recheck current access before opening one. Never put account IDs, proofs or ingress sessions in shared links.

## Alternatives and consequences

- Matching by name or trusting a forwarded username makes account ownership depend on mutable data. Separate proof costs one confirmation and keeps linked identities unique.
- Combining grants at sign-in could transfer HA privileges to another entry point. Separate grants require an explicit Board decision.
- On switch, sign-out or revocation, stop live updates and hide the previous person's data across tabs. Separate cached data and queued writes by installation, authority, entry point, actor and Board. Revalidate each write before replay. Never move a draft to another person.
- On link changes, disablement, recovery or authority replacement, invalidate affected sessions, pending proofs and subscriptions. Bind HA links to the verified installation. If continuity is uncertain, suspend access and linking through that authority. A replacement at the same address still deactivates old bindings. Require fresh proof of both identities before linking again. Preserve revocations across restore. A revoked HA link cannot revert to never-linked access.
- Before enabling a method, verify two independent users, recovery, changed grants, stale tabs and queued work after a restart. Confirm existing ingress, Companion and automation behavior on local Supervisor and physical HA hardware.
