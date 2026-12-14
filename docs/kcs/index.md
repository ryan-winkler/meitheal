# Using Meitheal

- [Dashboard Shell Guide](dashboard-shell-guide.md) - Understand the dashboard layout, docked 1440px task inspector, Ingress reload persistence, and shortcuts.
- [Today Shell Guide](today-shell-guide.md) - Understand the Today view and its task controls.
- [Upcoming Shell Guide](upcoming-shell-guide.md) - Understand the Upcoming view and its task controls.
- [Table Shell Guide](table-shell-guide.md) - Understand the task table and its controls.
- [Kanban Shell Guide](kanban-shell-guide.md) - Understand the board layout and task controls.
- [Rank work with RICE](planning-rice.md) - Compare estimates and prioritize work.
- [Triage Household Tasks](triage-workflow.md) - Review the Backlog and decide what to start.
- [Calendar Shell Guide](calendar-shell-guide.md) - Understand the calendar and virtualized timeline views and their controls.
- [Plan the household calendar](household-calendar.md) - View schedules by person, manage local assignments and print a filtered week or month.
- [Habits Shell Guide](habits-shell-guide.md) - Understand the habit view and cadence controls.
- [Search Hub Guide](search-hub-guide.md) - Find work, views, and settings.
- [PWA & Offline-First Guide](pwa-offline-guide.md) - Install the web app and understand offline behavior.
- [Review recent activity](recent-activity.md) - Find committed task changes by area and person.
- [Task Lifecycle Glossary](task-lifecycle-glossary.md) - Find task status definitions and transition rules.
- [Hierarchy Glossary — Meitheal Ubiquitous Language](hierarchy-glossary.md) - Find definitions for areas, goals, projects, and other planning terms.
- [Named Boards](named-boards.md) - Set up private Boards, send-only access and scoped planning.
- [Settings Shell Troubleshooting](settings-troubleshooting.md) - Find settings and diagnose navigation problems.
- [First-time setup](first-time-setup.md) - Choose workspace views, capture and theme and recover failed setup saves.
- [Save and restore rules and framework settings](settings-persistence.md) - Finish pending edits and recover from rejected saves or imports.
- [New ticket form](new-ticket-form.md) - Create tickets and preserve checklist and private draft values.
- [Quick Add](quick-add.md) - Enter a task or list, check the preview and recover an interrupted save.
- [Eisenhower matrix](eisenhower.md) - Create a task in a quadrant and keep the selected Board, Area and Project.
- [Settings outline icons](settings-outline-icons.md) - Maintain the build-extracted Tabler icon catalog, SVG sprites, 5-Bucket Emoji Policy, and MIT attribution.
- [Troubleshooting](troubleshooting.md) - Diagnose common connection, search, and sync problems.
- [Feedback and support](feedback-and-support.md) - Find GitHub support and preserve older installation reports.

# Integrations

- [API and Automation Guide](agent-automation-guide.md) - Maintain the API, event, and automation contracts.
- [WebMCP and A2A Setup](webmcp-a2a-setup.md) - Understand the current MCP and A2A interfaces and WebMCP status.
- [Webhook Setup Guide](webhook-setup-guide.md) - Connect an external automation receiver.
- [n8n / Node-RED Integration Examples](n8n-integration-example.md) - Connect Meitheal events to n8n or Node-RED.
- [Plugin Development Guide](plugin-development.md) - Build, package, secure, and test sandboxed Meitheal plugins and external connectors.

- [Mention someone in a comment](comment-mentions.md) - Send an in-app inbox item to another household member.

# Development and operations

- [Client-Side Patterns & HMR Gotchas](client-side-patterns.md) - Implement client controls that work with the application lifecycle.
- [Toast notifications](toast-notifications.md) - Unified notification container, Top-Layer overlay contracts, mobile gestures, and lifecycle guards.
- [Browser translations](browser-translations.md) - Maintain browser locale behavior and avoid duplicate translation catalogs.
- [Import a framework from YAML](framework-yaml-import.md) - Import a framework and diagnose validation or size errors.
- [Memory-Safe Event Listener Patterns](memory-safety-patterns.md) - Manage browser event listeners and clean up their resources.
- [Vertical Slice Runbook (Iteration 2+)](vertical-slice.md) - Understand the reference end-to-end task workflow.
- [Home Assistant devcontainer](home-assistant-devcontainer.md) - Run the Supervisor development environment and verify Meitheal through ingress.
- [CI test determinism](ci-test-determinism.md) - Run CI checks with isolated browser, database, and service fixtures.
- [Operations Runbook](operations-runbook.md) - Diagnose and recover from operating problems.
- [Home Assistant Core credentials](home-assistant-core-credentials.md) - Enroll, rotate, and recover the scoped integration token.
- [Home Assistant backup and restore](home-assistant-backup-and-restore.md) - Back up, restore, and verify Meitheal with the Home Assistant Supervisor.
- [Home Assistant Marketplace packaging](home-assistant-marketplace.md) - Stage and verify the standalone Core integration package.
- [Home Assistant Publishing Checklist](ha-publishing-checklist.md) - Check App packaging, discovery, and installation.
- [Releasing Meitheal](releasing.md) - Understand release channels and how to verify builds.
- [Dependency pinning and code scanning](dependency-pinning.md) - Update pinned build inputs and review security alerts.
- [Green Canary benchmark](green-canary-benchmark.md) - Qualify the fixed workload, memory limits and driver telemetry.
- [Licensing & Distribution — KCS Runbook](licensing.md) - Find the license boundaries for source, integrations, and distribution.

# Task automation and configuration

- [Agent task approvals](agent-task-approvals.md) - Submit and review scoped automation proposals.
- [Review agent proposals](proposal-review.md) - Compare displayed changes and submit a current administrator decision.
- [Recovering rules and framework settings](settings-configuration-recovery.md) - Preserve configuration when saves and imports fail.
- [Complete tasks with NFC](nfc-task-completion.md) - Use unique tag assignments and acknowledged task completion.
- [Task completion results](task-completion-results.md) - Understand committed completion rewards and optional failures.
- [Overdue task events](overdue-task-events.md) - Observe deadline transitions separately from notification delivery.
- [Routine check-ins and recurring Tasks](routine-scheduling-and-recurrence.md) - Use and troubleshoot routine check-ins and recurring Tasks.
- [NFC completion with limited credentials](nfc-completion-authority.md) - Use and troubleshoot nFC completion with limited credentials.
- [Task references, cancellation and compatibility capture](task-command-privacy-and-retries.md) - Use and troubleshoot task references, cancellation and compatibility capture.
- [Task activity attribution](task-activity-attribution.md) - Use and troubleshoot task activity attribution.
