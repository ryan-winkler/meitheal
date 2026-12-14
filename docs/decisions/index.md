# Architecture decision records (ADRs)

- [ADR template and guidelines](adr-template.md) - Template and do's and don'ts for writing durable Architecture Decision Records.
- [One Board model](0027-ordinary-board-workspaces.md) - User-defined peer Boards, one work engine, scoped planning and connected-work authority.
- [Shared Board workspace and recoverable removal](0025-board-workspace-lifecycle.md) - Records the shared Kanban, Area terminology and Board deletion and restoration behavior.

- [ADR 0001: Legal and Naming Strategy](0001-legal-and-naming-strategy.md) - Records the product naming and legal strategy.
- [ADR 0002: Target Architecture](0002-target-architecture.md) - Describes runtime, domain, persistence, and integration boundaries.
- [ADR 0003: Clean-Room Protocol](0003-clean-room-protocol.md) - Records rules for independently implementing compatible behavior.
- [ADR 0004: Threat Model Baseline](0004-threat-model.md) - Records the threat model and release security baseline.
- [ADR 0005: HA Calendar Sync and Idempotency](0005-ha-calendar-sync-and-idempotency.md) - Defines the calendar sync model and how repeated requests are handled.
- [ADR-0008: Phase 27 Security & Accessibility Hardening](0008-phase-27-security-accessibility.md) - Records security and accessibility decisions for the affected release.
- [ADR-0009: Rate Limiting Strategy](0009-rate-limiting-strategy.md) - Records the request rate-limiting strategy.
- [ADR-0011: Task Activity Log Design](0011-task-activity-log.md) - Defines the task activity history and its storage.
- [ADR-0012: Docker Hub Publishing for HA Add-on Distribution](0012-docker-hub-publishing.md) - Records the earlier decision to publish Home Assistant App images to Docker Hub.
- [ADR 0013: Dual-Licensing Strategy (AGPLv3 + Commercial)](0013-dual-licensing-strategy.md) - Records the earlier decision to document separate licensing scopes.
- [ADR-0014: Unified Observability Standard (Immutable Audit Ledger)](0014-unified-observability.md) - Records the structured logging and audit ledger design.
- [Home Assistant owns app backup consistency](0018-home-assistant-backup-ownership.md) - Records why the Home Assistant Supervisor owns consistent App backups.
- [ADR-007: Hierarchy Model — Area → Goal → Project → Task → Routine](ADR-007-hierarchy-model.md) - Defines the relationships between areas, goals, projects, tasks, and routines.
- [ADR-014: Eisenhower Matrix as First-Class Schema Columns](adr-014-eisenhower-schema-columns.md) - Records how task urgency and importance are represented in SQLite.
- [ADR-015: Hierarchy Architecture Overhaul — Parent Pages, Helpers, Breadcrumbs](adr-015-hierarchy-architecture-overhaul.md) - Records hierarchy routes, shared navigation helpers, and breadcrumbs.
- [ADR-016: Recurrence Engine vs Habit Cadence — Deliberate Separation](adr-016-recurrence-vs-habits.md) - Explains the distinction between recurring tasks and habits.
- [ADR-017: Pillars Domain — Identity-Based Motivational Anchors](adr-017-pillars-domain.md) - Defines pillars, principles, and their relationships to planning work.
- [Review custom AI URLs before household sharing](0019-household-ai-url-review.md) - Keeps legacy destinations private until an administrator explicitly reviews them.
- [Separate App, browser, A2A, and Home Assistant Core agent protocols](0020-agent-protocol-boundaries.md) - Defines protocol boundaries, authorization rules, and status aliases across MCP, WebMCP, A2A, and Home Assistant Core.
- [ADR 0021: Hardware, Memory, and UI Surface Architecture](0021-hardware-memory-and-ui-architecture.md) - Scopes Home Assistant entity state, streams Ingress HTML, bounds SQLite concurrency, standardizes Evergreen Carbon surfaces and Tabler sprites, and virtualizes the timeline.
- [ADR 0022: AGPL-3.0-only Source License with Commercial Licensing](0022-agpl-source-license.md) - Replaces the custom source-available license with AGPL-3.0-only, keeps commercial licensing through the contributor agreement, and keeps the OpenSSF FLOSS criteria met.
- [Temporary build-only Picomatch audit exception](0023-temporary-build-only-picomatch-audit.md) - Bounds GHSA-fc5q-39xc-vjpf handling to verified build dependencies through November 23, 2026.

- [Trusted Board continuity at startup and recovery](0026-board-continuity-enrollment.md) - First enrollment, current operator custody and fail-closed recovery.
- [ADR 0028: Sandboxed Plugin Bounded Context and Extension Contract](0028-plugin-bounded-context-and-sandbox.md) - Defines the dedicated plugins bounded context, dual-layer browser sandbox, server HTTP gateway, and permission model.
- [ADR 0029: Unified Task Experience, Hierarchy Boundaries, and Scoring Normalization](0029-unified-task-experience-and-scoring.md) - Defines canonical Epic/Story/Task hierarchy limits, shared editor shells, Markdown preservation, RICE percent scaling, board-scoped custom fields, and manual ordering invariants.
- [ADR 0030: Home Assistant Backup and Pre-0016 Upgrade Continuity](0030-home-assistant-backup-and-upgrade-continuity.md) - Includes the committed Board grant marker in Home Assistant cold backups and auto-enrolls pre-0016 local upgrades without conflicting markers.
- [Sign in to one profile through separate trusted entry points](0031-profile-sign-in.md) - Preserves automatic HA access and separates independent sign-in from Board permissions.
