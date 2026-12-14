---
type: "Guide"
title: "Search Hub Guide"
description: "Find work, views, and settings."
---

# Search Hub Guide

## Purpose

Meitheal uses one universal search hub for finding work, navigating views, jumping into settings, and launching Home Assistant-aware actions.

## How To Open It

1. Focus or click the topbar search field.
2. Press `Cmd+K` on macOS or `Ctrl+K` on Windows/Linux.
3. Press `/` when focus is not already inside a text field.

All three entry points open the same overlay.

## Search Scopes

- `All`: mixed results from tasks, views, settings, and actions
- `Tasks`: advanced task search with field controls
- `Views`: navigation targets such as Kanban, Table, Calendar, and saved filters
- `Settings`: section and field deep links powered by the shared settings registry
- `Actions`: quick actions such as creating a task or opening Home Assistant Assist. Assist uses the App’s Home Assistant connection and requires a currently active Home Assistant administrator. From Today, **Ask AI** can prefill the Assist prompt for review before you send it. Custom provider links in Settings must use HTTP or HTTPS and omit embedded credentials.

A saved filter result opens the same Table view as applying the preset from **Presets**. It carries the Area, task kinds, labels, rules, grouping, sort and visible columns. Malformed legacy presets are omitted so the rest of Views remains available.

## Task Search Fields

Task search can match:

- task IDs and ticket keys
- titles
- descriptions
- labels
- custom fields
- comments

Use the field toggles in the hub to narrow matching, then use:

- `Completed` to include completed work
- `Archived` to include archived work
- `Sort` to switch between relevance and recently updated

Results display behavioral kind labels (`Event`, `Shopping list`, `Routine`, `Checklist`, `Quick capture`) and API/agent callers (`GET /api/search`, App MCP `searchTasks`, Core MCP `searchTasks`, and LLM `meitheal_search_tasks`) accept an optional `task_kind` filter (`standard_action`, `shopping_item`, `checklist`, `routine_instance`, `calendar_event`, `quick_capture`).

Relevance puts an exact task ID or ticket such as `MTH-42` first in Tasks, followed by exact and prefix title matches. The selected fields determine which results match and which snippets appear. A Comments-only result shows a matching comment. Percent signs and underscores match literally. Clear the query to see recent tasks.

Task search ranks a bounded set of results within the selected Board. Task lists without Area or Project filters select the page before resolving related records. Lists filtered by placement check the visible relation before paging.

An empty labels list or custom fields object adds no relevance points to a word search. A literal search for `[]` in Labels or `{}` in Custom fields can still match stored empty values. Matching comments contribute to relevance only when Comments is selected.

The task reader reuses SQL templates for the same Board, principal, and access constraints. Each request still verifies current access and reads the current data. The cache holds SQL templates and bound inputs.

Open a result with Enter or a click. Close Details with its Close button or Escape to return to the query and selected result. Escape again returns focus to the search launcher. Use the Details permalink control when you want to share a task or return directly to it later. Browser Back and Forward restore the destination page and its open ticket, if any. This also preserves a Settings section and its ticket query through Home Assistant ingress.

## Home Assistant Parity

The Home Assistant integration and MCP `searchTasks` tool use the task-search backend. Core 2026.11 or later also offers **Meitheal Tasks (read only)** as an optional LLM API for an active Home Assistant administrator.

Search parity covers:

- Meitheal UI search hub
- `meitheal.search_tasks` service
- `meitheal_search_tasks` LLM API tool
- MCP `searchTasks`

## Troubleshooting

1. If the hub opens but task results look incomplete, check the selected task fields and the completed/archive toggles.
2. If view or settings results are missing, switch to the matching scope instead of staying on `Tasks`.
3. If a Home Assistant caller returns fewer results than the UI, confirm it is calling the current add-on version and not a stale cached endpoint.
4. API clients should use the canonical `GET /api/search` path. Use the normal Home Assistant ingress prefix in a browser. Encoded aliases and trailing slashes return 404. Agent tokens need `search:read`. Search responses are marked private and no-store.
5. If Search offers **Activate update**, activate it to allow fresh online results. If only **Retry** is available, retry after reconnecting or updating Meitheal. Task and Settings results require a connection.
