#!/usr/bin/env node
/**
 * generate-openapi.mjs — Build-time OpenAPI 3.1 generator
 *
 * Generates apps/web/public/openapi.yaml from a declarative route catalog.
 * Uses plain JS objects (no Zod import) to avoid ESM/CJS issues at build time.
 * AI-prompt-engineered descriptions guide agent/automation usage.
 *
 * @domain integrations
 * @bounded-context code-to-spec
 */
import { writeFileSync, mkdirSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { stringify } from "yaml"

const OUTPUT = resolve(dirname(new URL(import.meta.url).pathname), "../public/openapi.yaml")
const JSON_OUTPUT = resolve(dirname(OUTPUT), ".well-known/jsondoc.json")

const taskCommentProperties = {
  id: { type: "integer" },
  task_id: { type: "string" },
  content: { type: "string" },
  author: { type: "string", description: "Display author recorded when the comment was added." },
  created_at: { type: "string", description: "SQLite UTC timestamp." },
}

// ─── Reusable Schema Components ───────────────────────────────────────────────

const feedbackCategory = { type: "string", enum: ["problem", "accessibility", "suggestion", "other"] }
const feedbackState = { type: "string", enum: ["open", "in_progress", "resolved", "declined"] }
const feedbackMessage = { type: "string", minLength: 1, maxLength: 4096, description: "Plain text, at most 4 KiB in UTF-8." }
const feedbackVersion = {
  type: "string", maxLength: 50,
  pattern: "^(?:\\d{1,5}\\.\\d{1,5}\\.\\d{1,5}(?:[-+][0-9a-zA-Z][0-9a-zA-Z.-]{0,31})?|[0-9a-f]{12})(?![\\s\\S])",
  description: "Optional bounded release version or exactly 12 lowercase hexadecimal characters for Canary.",
}
const feedbackRouteFamily = { type: "string", enum: ["home", "tasks", "calendar", "settings", "other"] }
const feedbackReceipt = {
  id: { type: "string", format: "uuid" },
  receivedAt: { type: "integer", description: "Epoch milliseconds." },
}

const commentBody = {
  required: true,
  content: { "application/json": { schema: { type: "object", required: ["content"], properties: { content: { type: "string", minLength: 1, maxLength: 5000 } } } } },
}
const commentResourceParameters = [
  { name: "id", in: "path", required: true, schema: { type: "string" } },
  { name: "commentId", in: "path", required: true, schema: { type: "integer", minimum: 1 } },
]

const reactionContent = {
  type: "string", minLength: 1, maxLength: 16,
  description: "One line of emoji or plain text. Surrounding whitespace is trimmed and the text is normalized to NFC.",
}
const reactionCursor = { type: "string", pattern: "^[1-9][0-9]*$" }

const pinContext = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", description: "Opaque, short-lived browser account binding." }
const pinTaskIdentifier = { type: "string", minLength: 1, maxLength: 128, description: "Canonical task identifier or MTH ticket key." }
const pinState = { id: { type: "string" }, pinned: { type: "boolean" }, pinned_at: { type: ["integer", "null"] } }
const pinContextParameter = { name: "X-Meitheal-Pin-Context", in: "header", required: true, schema: pinContext }

const schemas = {
  WorkBlockMatch: {
    type: "object", required: ["kind", "start", "end"],
    properties: { kind: { type: "string", enum: ["task", "calendar"] }, start: { type: "string" }, end: { type: "string" } },
  },
  WorkBinding: {
    type: "object", additionalProperties: false,
    required: ["id", "generation", "integration", "sourceId", "purpose", "enabled", "destination", "allowedOperations"],
    properties: {
      id: { type: "string" }, generation: { type: "integer", minimum: 1 },
      integration: { type: "string", enum: ["todo", "calendar", "caldav", "grocy", "calendar_reminder", "webhook", "ha_events", "notification", "notification_action", "builtin", "routine", "recurrence"] },
      retired: { const: true, readOnly: true, description: "Replaced receiver identity; cannot be re-enabled." },
      sourceId: { type: "string" }, purpose: { type: "string" }, enabled: { type: "boolean" },
      destination: { type: "object", additionalProperties: false, required: ["boardId"], properties: {
        boardId: { type: "string" }, areaId: { type: "string" }, projectId: { type: "string" },
      } },
      allowedOperations: { type: "array", items: { type: "object", additionalProperties: false, required: ["resource", "action"], properties: {
        resource: { const: "task" }, action: { type: "string", enum: ["read", "create", "edit", "complete", "reopen", "delete"] },
      } } }, recipientUserIds: { type: "array", uniqueItems: true, items: { type: "string" } },
    },
  },
  WebserverConfig: {
    type: "object",
    required: ["serverName", "internalUrl", "externalUrl", "homeAssistantUrl", "portsSpec", "ports", "bindAddress", "tlsEnabled", "sslCertificate", "sslPrivateKeyConfigured", "syncHaOptions"],
    properties: {
      serverName: { type: "string", maxLength: 100, description: "Human-readable server display name." },
      internalUrl: { type: "string", maxLength: 2048, description: "Internal LAN URL or domain (http:// or https://)." },
      externalUrl: { type: "string", maxLength: 2048, description: "External public URL or domain (https:// recommended)." },
      homeAssistantUrl: { type: "string", maxLength: 2048, description: "Home Assistant base URL used for integration links." },
      portsSpec: { type: "string", maxLength: 256, description: "Port specification supporting a single port (3000), comma list (3000, 8095), or range (3000-3005)." },
      ports: { type: "array", maxItems: 32, items: { type: "integer", minimum: 1, maximum: 65535 }, description: "Resolved sorted list of listening TCP ports." },
      bindAddress: { type: "string", description: "IPv4 or IPv6 bind interface (default 0.0.0.0)." },
      tlsEnabled: { type: "boolean", description: "Whether direct SSL/TLS encryption is enabled." },
      sslCertificate: { type: "string", description: "Certificate path (e.g. /ssl/fullchain.pem) or inline PEM." },
      sslPrivateKeyConfigured: { type: "boolean", readOnly: true, description: "Whether an SSL private key is stored (never returned in plaintext)." },
      syncHaOptions: { type: "boolean", description: "Whether changes synchronize with Home Assistant Supervisor add-on options." },
    },
  },
  WebserverMcpEndpoints: {
    type: "object",
    required: ["mcpServerUrl", "mcpManifestUrl", "baseUrl", "source", "homeAssistantConnected"],
    properties: {
      mcpServerUrl: { type: "string", description: "Resolved MCP JSON-RPC endpoint URL." },
      mcpManifestUrl: { type: "string", description: "Resolved MCP discovery manifest URL." },
      baseUrl: { type: "string" },
      source: { type: "string", enum: ["external", "internal", "current_origin", "port_fallback"] },
      homeAssistantUrl: { type: ["string", "null"] },
      homeAssistantAiUrl: { type: ["string", "null"], description: "Direct link to Home Assistant AI & Model Context Protocol page ({haDomain}/config/ai)." },
      homeAssistantMcpIntegrationUrl: { type: ["string", "null"], description: "Alias for Home Assistant AI & MCP setup page ({haDomain}/config/ai)." },
      homeAssistantIntegrationsUrl: { type: ["string", "null"] },
      homeAssistantConnected: { type: "boolean" },
    },
  },
  PluginManifest: {
    type: "object",
    required: ["id", "name", "version", "minMeithealVersion", "type", "description", "author", "license", "permissions", "allowedHosts", "dataSharing"],
    properties: {
      id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$" },
      name: { type: "string" },
      version: { type: "string" },
      minMeithealVersion: { type: "string" },
      type: { type: "string", enum: ["extension", "connector"] },
      description: { type: "string" },
      author: { type: "string" },
      license: { type: "string" },
      permissions: { type: "array", items: { type: "string" } },
      hooks: { type: "array", items: { type: "string" } },
      allowedHosts: { type: "array", items: { type: "string" } },
      dataSharing: {
        type: "object",
        required: ["outbound", "destinations", "dataTypes", "summary"],
        properties: {
          outbound: { type: "boolean" },
          destinations: {
            type: "array",
            items: {
              type: "object",
              required: ["host", "purpose"],
              properties: { host: { type: "string" }, purpose: { type: "string" } },
            },
          },
          dataTypes: { type: "array", items: { type: "string" } },
          summary: { type: "string" },
        },
      },
    },
  },
  PluginHealthReport: {
    type: "object",
    required: ["pluginId", "overall", "operationalState", "operationalLabel", "securityTone", "securityLabel", "passedChecks", "totalChecks", "checks"],
    properties: {
      pluginId: { type: "string" },
      overall: { type: "string", enum: ["healthy", "warning", "critical", "inactive"] },
      operationalState: { type: "string", enum: ["operational", "paused_safe_mode", "needs_config", "blocked_reconsent", "error", "disabled"] },
      operationalLabel: { type: "string" },
      securityTone: { type: "string", enum: ["healthy", "warning", "critical", "inactive"] },
      securityLabel: { type: "string" },
      passedChecks: { type: "integer" },
      totalChecks: { type: "integer" },
      remediation: { type: "string" },
      checks: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "label", "category", "status", "detail"],
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            category: { type: "string", enum: ["configuration", "execution"] },
            status: { type: "string", enum: ["pass", "warn", "fail"] },
            detail: { type: "string" },
          },
        },
      },
    },
  },
  PluginView: {
    type: "object",
    required: ["id", "source", "enabled", "needsReconsent", "manifest", "sha256", "health"],
    properties: {
      id: { type: "string" },
      source: { type: "string", enum: ["builtin", "uploaded"] },
      enabled: { type: "boolean" },
      needsReconsent: { type: "boolean" },
      manifest: { $ref: "#/components/schemas/PluginManifest" },
      sha256: { type: "string" },
      approvedUserServer: { type: ["string", "null"] },
      health: { $ref: "#/components/schemas/PluginHealthReport" },
    },
  },
  AgentContext: {
    type: "object", required: ["boards", "enrollmentBoardId"], properties: {
      enrollmentBoardId: { type: ["string", "null"], description: "Only an unambiguous current credential enrollment. Never a browser capture default." },
      boards: { type: "array", items: { type: "object", required: ["id", "name", "sharedEntityDelivery"], properties: {
        id: { type: "string" }, name: { type: "string" }, sharedEntityDelivery: { type: "boolean", description: "Current approved broad HA receiver and unrestricted readable audience; private task data is not returned." },
      } } },
    },
  },
  TaskReaction: {
    type: "object",
    required: ["id", "content", "author", "can_manage"],
    properties: {
      id: { type: "integer", minimum: 1 },
      content: reactionContent,
      author: { type: "string", description: "Display author recorded when the reaction was added." },
      can_manage: { type: "boolean", description: "Whether the caller owns and can remove this reaction." },
    },
  },
  TaskReactionPage: {
    type: "object",
    required: ["reactions", "next_cursor", "can_react"],
    properties: {
      reactions: { type: "array", items: { $ref: "#/components/schemas/TaskReaction" }, maxItems: 50 },
      next_cursor: { anyOf: [reactionCursor, { type: "null" }], description: "Supply this value as cursor to continue." },
      can_react: { type: "boolean", description: "Whether the caller may add reactions." },
      groups: {
        type: "array",
        description: "Grouped reaction counts and whether the current caller reacted.",
        items: {
          type: "object",
          required: ["content", "count", "reacted", "my_reaction_id"],
          properties: {
            content: reactionContent,
            count: { type: "integer", minimum: 1 },
            reacted: { type: "boolean" },
            my_reaction_id: { type: ["integer", "null"], minimum: 1 },
          },
        },
      },
    },
  },
  TaskReactionCounts: {
    type: "object",
    required: ["counts"],
    properties: { counts: { type: "object", additionalProperties: { type: "integer", minimum: 1 }, maxProperties: 100 } },
  },
  TaskComment: {
    type: "object",
    required: ["id", "task_id", "content", "author", "created_at"],
    properties: taskCommentProperties,
  },
  TaskCommentListItem: {
    allOf: [
      { $ref: "#/components/schemas/TaskComment" },
      {
        type: "object",
        required: ["can_manage"],
        properties: {
          can_manage: { type: "boolean", description: "Whether the caller can edit and delete this comment." },
        },
      },
    ],
  },
  FeedbackSubmission: {
    type: "object",
    properties: {
      submissionId: { type: "string", format: "uuid", description: "Client-generated UUIDv4. Reuse it for identical retries." },
      category: feedbackCategory,
      message: feedbackMessage,
      appVersion: feedbackVersion,
      routeFamily: feedbackRouteFamily,
    },
    required: ["submissionId", "category", "message"],
  },
  FeedbackReceipt: { type: "object", properties: feedbackReceipt, required: ["id", "receivedAt"] },
  FeedbackExport: {
    type: "object",
    properties: {
      category: feedbackCategory,
      message: feedbackMessage,
      appVersion: { anyOf: [feedbackVersion, { type: "null" }] },
      routeFamily: { anyOf: [feedbackRouteFamily, { type: "null" }] },
    },
    required: ["category", "message", "appVersion", "routeFamily"],
  },
  FeedbackReport: {
    type: "object",
    properties: {
      ...feedbackReceipt,
      category: feedbackCategory,
      message: feedbackMessage,
      appVersion: { anyOf: [feedbackVersion, { type: "null" }] },
      routeFamily: { anyOf: [feedbackRouteFamily, { type: "null" }] },
      state: feedbackState,
      submitterId: { type: "string" },
      claimedBy: { type: ["string", "null"] },
      closedBy: { type: ["string", "null"] },
      disposition: { type: ["string", "null"], description: "Plain text, at most 1 KiB in UTF-8." },
    },
    required: ["id", "receivedAt", "category", "message", "appVersion", "routeFamily", "state", "submitterId",
      "claimedBy", "closedBy", "disposition"],
  },
  TaskId: { type: "string", description: "Unique task identifier (UUID)", example: "a1b2c3d4-e5f6-7890-abcd-ef1234567890" },
  Task: {
    type: "object",
    properties: {
      id: { $ref: "#/components/schemas/TaskId" },
      title: { type: "string", description: "Task title — the primary human-readable label" },
      description: { type: "string", nullable: true, maxLength: 10000, description: "Rich text task description. Oversized create or update requests are rejected without truncation." },
      status: { type: "string", description: "Current workflow status. Also supports custom workflow statuses.", example: "pending" },
      priority: { type: "integer", minimum: 1, maximum: 5, description: "Priority level: 1=Urgent, 2=High, 3=Medium, 4=Low, 5=Minimal" },
      is_promoted: { type: "boolean", description: "Shared Kanban promotion — pins card to top of lane with Tabler ribbon sash." },
      actions: { type: "array", items: { type: "string", enum: ["edit", "complete", "delete"] }, description: "Detail-only hints for the current caller. Each write verifies current permission separately." },
      due_date: { type: "string", nullable: true, description: "Due date as YYYY-MM-DD calendar day or ISO timestamp" },
      start_date: { type: ["string", "null"], description: "Start date or ISO timestamp (primary schedule timestamp for calendar_event)" },
      end_date: { type: ["string", "null"], description: "End date or ISO timestamp" },
      progress: { type: "integer", minimum: 0, maximum: 100 },
      color: { type: "string", nullable: true },
      assigned_to: { type: "string", nullable: true, description: "User ID prefixed with 'ha_' or 'custom_'" },
      kanban_position: { type: "number", nullable: true, description: "Persisted shared board position; unranked tasks have null." },
      table_position: { type: "number", nullable: true, description: "Persisted table view sort order position; unranked tasks have null." },
      nfc_tag_id: { type: "string", nullable: true },
      urgency: { type: "integer", minimum: 0, maximum: 5 },
      importance: { type: "integer", minimum: 0, maximum: 5 },
      eisenhower_override: { type: "integer", enum: [0, 1] },
      effort_minutes: { type: "integer", nullable: true, minimum: 1, maximum: 480 },
      effort_type: { type: "string", nullable: true },
      blocked_by: { type: "string", nullable: true },
      time_tracked: { type: "integer", minimum: 0 },
      calendar_sync_state: { type: "string", nullable: true },
      calendar_export: { type: "string", enum: ["created", "partial", "uncertain", "reminder"], readOnly: true, description: "Local Home Assistant delivery receipt on editable task details. No provider link." },
      calendar_push: { type: "string", enum: ["minimal", "details"], readOnly: true, description: "Manual export field preview for an eligible Board." },
      recurrence_rule: { type: "string", nullable: true },
      recurrence_anchor: { type: "string", enum: ["due_date", "completion_date"] },
      recurrence_owner: { type: "string", enum: ["routine", "calendar"], readOnly: true },
      board_id: { type: "string", nullable: true },
      area_id: { type: "string", nullable: true },
      goal_id: { type: "string", nullable: true },
      project_id: { type: "string", nullable: true },
      parent_id: { type: "string", nullable: true, description: "Parent task ID for subtask hierarchy" },
      parent_ticket_key: { type: "string", nullable: true },
      parent_title: { type: "string", nullable: true },
      parent_task_type: { type: "string", enum: ["epic", "story", "task"], nullable: true },
      task_type: { type: "string", enum: ["epic", "story", "task"], description: "Hierarchy work item type (epic, story, task)" },
      task_kind: { type: "string", enum: ["standard_action", "shopping_item", "checklist", "routine_instance", "calendar_event", "quick_capture"], description: "Behavioral kind — determines UI rendering and lifecycle rules" },
      labels: { type: "string", nullable: true, description: "JSON-encoded array of label names" },
      framework_payload: { type: "string", nullable: true, description: "JSON-encoded strategic framework payload (RICE / dRICE)" },
      custom_fields: { type: "string", description: "JSON-encoded custom fields object; shopping_item tasks store structured ShoppingListItem entries under items." },
      checklists: { type: ["string", "null"], description: "A JSON-encoded array of checklist items with text, done, and an optional id. Historical tasks may have null." },
      ticket_key: { type: "string", nullable: true, description: "Human-readable key like MTH-42" },
      created_at: { type: "integer", description: "Unix timestamp (ms)" },
      updated_at: { oneOf: [{ type: "integer" }, { type: "string" }], description: "Stored Unix milliseconds or legacy ISO timestamp" },
      task_version: { type: "integer", minimum: 0, description: "Normalized workflow timestamp used by guarded writes" },
      deferred_at: { type: "integer", nullable: true, description: "Unix milliseconds when open work was deferred" },
      deferral_revision: { type: "string", nullable: true, pattern: "^[a-f0-9]{32}$", description: "Opaque deferral concurrency token" },
    },
    required: ["id", "title", "status"],
  },
  ShoppingListItem: {
    type: "object",
    required: ["name"],
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, description: "Item name" },
      qty: {
        oneOf: [{ type: "string" }, { type: "number", exclusiveMinimum: 0 }],
        description: "Optional quantity label (e.g. '2L', '1 bunch') or positive number",
      },
      category: { type: "string", enum: ["produce", "dairy", "meat", "pantry", "frozen", "beverages", "household", "other"], description: "Aisle category" },
      checked: { type: "boolean", description: "Whether the item has been picked up" },
    },
  },
  Area: {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      description: { type: "string", nullable: true },
      icon: { type: "string", nullable: true },
      color: { type: "string", nullable: true },
      sort_order: { type: "integer" },
    },
    required: ["id", "name"],
  },
  Goal: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      area_id: { type: "string", nullable: true },
      status: { type: "string", enum: ["active", "paused", "completed", "abandoned"] },
      metric_type: { type: "string", nullable: true },
      metric_target: { type: "number", nullable: true },
      metric_current: { type: "number", nullable: true },
      progress: { type: "number", minimum: 0, maximum: 100, description: "Percentage derived from the stored metric. An update maps this percentage to the goal's metric target, or initializes a percentage target of 100." },
    },
    required: ["id", "title"],
  },
  Project: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string", minLength: 1, maxLength: 200 },
      description: { type: "string", maxLength: 2000, nullable: true },
      area_id: { type: "string", nullable: true },
      goal_id: { type: "string", nullable: true },
      status: { type: "string", enum: ["active", "completed", "paused", "archived"] },
      icon: { type: "string", maxLength: 10 },
      color: { type: "string" },
      position: { type: "integer" },
      is_default: { type: "boolean" },
      created_at: { type: "integer", format: "int64" },
      updated_at: { type: "integer", format: "int64" },
      task_counts: {
        type: "object",
        properties: { active_open: { type: "integer" }, total: { type: "integer" }, complete: { type: "integer" } },
        required: ["active_open", "total", "complete"],
      },
    },
    required: ["id", "title"],
  },
  SharedGoal: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      area_id: { type: ["string", "null"] },
      shared: { type: "boolean", const: true },
      status: { type: "string", const: "shared" },
      project_count: { type: "integer", minimum: 0 },
      completed_project_count: { type: "integer", minimum: 0 },
    },
    required: ["id", "title", "area_id", "shared", "status", "project_count", "completed_project_count"],
  },
  NamedBoardGoal: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      area_id: { type: ["string", "null"] },
      named: { type: "boolean", const: true },
      status: { type: "string" },
      description: { type: ["string", "null"] },
      target_date: { type: ["string", "null"] },
      project_count: { type: "integer", minimum: 0 },
      completed_project_count: { type: "integer", minimum: 0 },
    },
    required: ["id", "title", "area_id", "named", "status", "project_count", "completed_project_count"],
  },
  Pillar: {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      slug: { type: "string" },
      userId: { type: "string" },
      manifesto: { type: ["string", "null"] },
      icon: { type: "string" },
      colorHex: { type: "string" },
      weight: { type: "number" },
      position: { type: "number" },
      isActive: { type: "boolean" },
      createdAt: { type: "integer", format: "int64" },
      updatedAt: { type: "integer", format: "int64" },
    },
    required: ["id", "name"],
  },
  Label: {
    type: "object",
    properties: { id: { type: "integer" }, title: { type: "string" }, color: { type: "string" } },
    required: ["id", "title"],
  },
  Setting: {
    type: "object",
    properties: { key: { type: "string" }, value: {} },
    required: ["key", "value"],
  },
  WebhookEvent: {
    type: "object",
    description: "Outbound event fired on task lifecycle changes. Subscribe via webhook settings or HA event bus.",
    properties: {
      eventId: { type: "string", format: "uuid" },
      eventType: { type: "string", enum: ["task.created", "task.updated", "task.completed", "task.deleted", "task.overdue", "task.commented", "area.updated"] },
      occurredAt: { type: "string", format: "date-time" },
      requestId: { type: "string" },
      payload: { type: "object" },
    },
    required: ["eventId", "eventType", "occurredAt", "payload"],
  },
  ProblemDetail: {
    type: "object",
    description: "RFC 9457 Problem Details (application/problem+json). Agents MUST read `invalidParams` to self-correct validation errors.",
    properties: {
      type: { type: "string", format: "uri", description: "URI identifying the problem type — resolves to human docs" },
      title: { type: "string", description: "Short human-readable summary of the problem type" },
      status: { type: "integer", description: "HTTP status code" },
      detail: { type: "string", description: "Human-readable explanation for this specific occurrence" },
      instance: { type: "string", description: "URI reference identifying the specific request path" },
      traceId: { type: "string", description: "Trace ID for correlation with structured logs" },
      error: { type: "string", description: "Legacy alias for detail — backward compatibility" },
      invalidParams: {
        type: "array",
        description: "Validation errors — agents should rewrite payload fields listed here and retry",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "JSON path to the invalid field (e.g., body.title)" },
            reason: { type: "string", description: "Why the field is invalid" },
          },
          required: ["name", "reason"],
        },
      },
    },
    required: ["type", "title", "status"],
  },
  HealthResponse: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["ok", "degraded"] },
      service: { type: "string" },
      version: { type: "string" },
      time: { type: "string", format: "date-time" },
      uptime_seconds: { type: "integer" },
      db_status: { type: "string" },
      db_integrity: { type: "string" },
      schema_version: { type: "integer" },
      ha_mode: { type: "string", enum: ["ha-addon", "standalone"] },
      supervisor_reachable: { type: "boolean" },
    },
  },
  RuntimeVitalsResponse: {
    type: "object",
    required: [
      "ts",
      "rss_bytes",
      "heap_used_bytes",
      "heap_total_bytes",
      "heap_limit_bytes",
      "old_space_used_bytes",
      "external_bytes",
      "cgroup_current_bytes",
      "cgroup_max_bytes",
      "cgroup_oom_kill_count",
      "ha_tracked_entities",
      "ha_cached_entities",
      "ha_cache_approx_bytes",
      "sse_clients_active",
      "sse_backpressure_drops_total",
      "ingress_stream_aborts_total",
      "sqlite_busy_retries_total",
      "sqlite_busy_exhausted_total",
      "sqlite_read_pool_hits_total",
      "sqlite_read_pool_overflow_total",
      "sqlite_read_lease_slow_warnings_total",
    ],
    properties: {
      ts: { type: "string", format: "date-time" },
      rss_bytes: { type: "integer" },
      heap_used_bytes: { type: "integer" },
      heap_total_bytes: { type: "integer" },
      heap_limit_bytes: { type: "integer" },
      old_space_used_bytes: { type: "integer" },
      external_bytes: { type: "integer" },
      cgroup_current_bytes: { type: ["integer", "null"] },
      cgroup_max_bytes: { type: ["integer", "null"] },
      cgroup_oom_kill_count: { type: ["integer", "null"] },
      ha_tracked_entities: { type: "integer" },
      ha_cached_entities: { type: "integer" },
      ha_cache_approx_bytes: { type: "integer" },
      sse_clients_active: { type: "integer" },
      sse_backpressure_drops_total: { type: "integer" },
      ingress_stream_aborts_total: { type: "integer" },
      sqlite_busy_retries_total: { type: "integer" },
      sqlite_busy_exhausted_total: { type: "integer" },
      sqlite_read_pool_hits_total: { type: "integer" },
      sqlite_read_pool_overflow_total: { type: "integer" },
      sqlite_read_lease_slow_warnings_total: { type: "integer" },
    },
  },
  SearchResult: {
    type: "object",
    required: ["query", "sections", "meta"],
    properties: {
      query: { type: "string" },
      sections: { type: "array", items: {
        type: "object", required: ["id", "label", "items"],
        properties: {
          id: { type: "string" }, label: { type: "string" },
          items: { type: "array", items: {
            type: "object", required: ["id", "kind", "title"],
            properties: {
              id: { type: "string" }, kind: { type: "string" }, title: { type: "string" },
              taskId: { type: "string" }, actionId: { type: "string" },
              href: { type: "string" }, subtitle: { type: "string" }, description: { type: "string" },
              icon: { type: "string" }, color: { type: ["string", "null"] }, meta: { type: "object" },
            },
          } },
        },
      } },
      meta: { type: "object", properties: {
        scope: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 12 },
        sort: { type: "string" }, include_completed: { type: "boolean" }, include_archived: { type: "boolean" },
        board_id: { type: "string", description: "Resolved Board for a board_tasks lookup." },
        task_fields: { type: "array", items: { type: "string" } },
      } },
    },
  },
  AgentScope: {
    type: "string",
    enum: ["tasks:read", "tasks:propose", "tasks:write:assigned", "tasks:write", "tasks:delete", "projects:read", "projects:write", "search:read", "mcp:execute", "a2a:execute"],
    description: "Fine-grained permission scope for agent tokens. Grant only the scopes each client needs; tasks:write:assigned limits changes to tasks assigned to the token's agent assignee.",
  },
  AgentToken: {
    type: "object",
    description: "Public metadata for an agent token. The plaintext token is only returned once on creation.",
    properties: {
      id: { type: "string", format: "uuid" },
      name: { type: "string", minLength: 1, maxLength: 100, description: "Human label (e.g., 'n8n-prod', 'claude-agent')" },
      tokenPrefix: { type: "string", description: "Token prefix and suffix for identification" },
      scopes: { type: "array", items: { $ref: "#/components/schemas/AgentScope" } },
      assigneeId: { type: "string", maxLength: 128, nullable: true, description: "Agent assignee this token acts as (custom user with kind agent). Tasks assigned to it are the token's own tasks." },
      createdAt: { type: "string", format: "date-time" },
      expiresAt: { type: "string", format: "date-time", nullable: true },
      lastUsedAt: { type: "string", format: "date-time", nullable: true },
      revoked: { type: "boolean" },
    },
    required: ["id", "name", "tokenPrefix", "scopes", "createdAt"],
  },
  CreateAgentTokenRequest: {
    type: "object",
    description: "Payload for creating a new agent token. Scopes determine API access.",
    properties: {
      name: { type: "string", minLength: 1, maxLength: 100, description: "Human label for the token" },
      scopes: { type: "array", items: { $ref: "#/components/schemas/AgentScope" }, minItems: 1 },
      assigneeId: { type: "string", maxLength: 128, nullable: true, description: "ID of an agent assignee (custom user with kind agent). Required when tasks:write:assigned is granted without tasks:write." },
      assignee_id: { type: "string", maxLength: 128, nullable: true, description: "Snake-case alias for assigneeId" },
      expiresAt: { type: "string", format: "date-time", nullable: true, description: "Optional expiry. Null = no expiry." },
    },
    required: ["name", "scopes"],
  },
  CreateAgentTokenResponse: {
    type: "object",
    description: "Response from token creation — includes the plaintext token (shown ONCE).",
    properties: {
      id: { type: "string", format: "uuid" },
      name: { type: "string", minLength: 1, maxLength: 100 },
      token: { type: "string", description: "⚠️ Show-once. The Bearer token the agent must use. Never stored or retrievable again." },
      tokenPrefix: { type: "string" },
      scopes: { type: "array", items: { $ref: "#/components/schemas/AgentScope" } },
      assigneeId: { type: "string", maxLength: 128, nullable: true },
      createdAt: { type: "string", format: "date-time" },
      expiresAt: { type: "string", format: "date-time", nullable: true },
    },
    required: ["id", "name", "token", "tokenPrefix", "scopes", "createdAt"],
  },
}

// ─── Helper: standard JSON responses ──────────────────────────────────────────

const jsonContent = (schema, desc) => ({
  description: desc,
  content: { "application/json": { schema } },
})

const labelCleanupError = (description, codes) => jsonContent({
  type: "object", additionalProperties: false, required: ["ok", "errorCode", "detail"],
  properties: { ok: { const: false }, errorCode: { type: "string", enum: codes }, detail: { type: "string" } },
}, description)

const labelMutationErrors = Object.fromEntries(Object.entries({
  400: labelCleanupError("Invalid ID, label change or unexpected deletion body", ["invalid"]),
  403: labelCleanupError("Current HA administrator or local standalone operator required; agent tokens denied", ["denied"]),
  404: labelCleanupError("Label no longer available", ["missing"]),
  409: labelCleanupError("No change committed: ambiguous/conflicting names or malformed stored selections", ["conflict", "blocked"]),
  413: labelCleanupError("Body exceeds 4 KiB", ["tooLarge"]),
  415: labelCleanupError("PUT requires application/json", ["media"]),
  499: labelCleanupError("Request cancelled before repository work", ["cancelled"]),
  503: labelCleanupError("Current administrator verification, bounded body read or storage unavailable", ["unavailable"]),
}).map(([status, response]) => [status, { ...response,
  headers: { "Cache-Control": { schema: { type: "string", const: "private, no-store" } } },
}]))
const labelMutationId = [{ name: "id", in: "path", required: true, schema: { type: "integer", minimum: 1, maximum: 9007199254740991 } }]
const labelDeletionErrors = Object.fromEntries(Object.entries(labelMutationErrors).filter(([status]) => !["413", "415"].includes(status)))

const ref = (name) => ({ $ref: `#/components/schemas/${name}` })
const arrOf = (name) => ({ type: "array", items: ref(name) })

const problemContent = (desc) => ({
  description: desc,
  content: { "application/problem+json": { schema: ref("ProblemDetail") } },
})

const workBlockConflict = {
  type: "object", required: ["code", "timezone"],
  properties: { code: { const: "TASK_WORK_BLOCK_CONTEXT_CHANGED" }, timezone: { type: "string" } },
}

const err400 = problemContent("Validation error (RFC 9457 — read invalidParams to self-correct)")
const err500 = problemContent("Internal server error (RFC 9457)")

// ─── Route Catalog ────────────────────────────────────────────────────────────
// Each route has AI-prompt-engineered descriptions that guide agent usage.

const ingressSession = [{ haIngressSession: [] }]
const feedbackTag = ["Local feedback"]
const feedbackHeader = {
  in: "header", name: "X-Meitheal-Feedback", required: true, schema: { type: "string", const: "1" },
  description: "Same-origin Settings request marker. The route also checks Fetch Metadata when the browser provides it.",
}
const feedbackId = { in: "path", name: "id", required: true, schema: { type: "string", format: "uuid" } }
const feedbackForbidden = problemContent("A verified Home Assistant ingress user with the required role is needed.")
const feedbackUnavailable = problemContent("Current Home Assistant authority could not be verified, the local feedback database is busy, or the queue is full.")
const feedbackJsonErrors = {
  400: err400,
  408: problemContent("The feedback body did not arrive within five seconds."),
  499: problemContent("The feedback request was cancelled."),
  403: feedbackForbidden,
  413: problemContent("The request body exceeds 8 KiB."),
  415: problemContent("The request body must be application/json."),
  500: err500,
  503: feedbackUnavailable,
}
const feedbackJsonBody = schema => ({ required: true, content: { "application/json": { schema } } })

const reactionSecurity = [...ingressSession, { bearerAuth: [] }]
const reactionForbidden = problemContent("An active, nonsystem Home Assistant account or an automation token with the required task scope is needed.")
const reactionNotFound = problemContent("The task or comment does not exist.")
const reactionUnauthenticated = problemContent("An ingress session or a valid automation token is required.")
const reactionResponseErrors = { 401: reactionUnauthenticated, 403: reactionForbidden, 500: err500 }

function reactionPaths(resource, label, parameters) {
  return {
    collection: {
      get: {
        operationId: `get${resource}Reactions`,
        tags: ["Tasks"],
        summary: `List reactions on a ${label}`,
        description: "Returns up to 50 reactions, newest first. Home Assistant ingress requires current membership. Automation tokens need tasks:read.",
        security: reactionSecurity,
        parameters: [...parameters, { name: "cursor", in: "query", schema: reactionCursor }],
        responses: { 200: jsonContent(ref("TaskReactionPage"), "Reactions and continuation cursor"), 400: err400,
          404: reactionNotFound, ...reactionResponseErrors },
      },
      post: {
        operationId: `add${resource}Reaction`,
        tags: ["Tasks"],
        summary: `React to a ${label}`,
        description: "The same reaction by the same caller on the same target returns the existing reaction. The JSON body is limited to 1 KiB. Home Assistant ingress requires a fresh membership check before writing. Automation tokens need tasks:write.",
        security: reactionSecurity,
        parameters,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["content"], properties: { content: reactionContent } } } },
        },
        responses: {
          201: jsonContent(ref("TaskReaction"), "Added or already present reaction"),
          400: err400,
          404: reactionNotFound,
          408: problemContent("The request body did not arrive in time."),
          413: problemContent("The request body exceeds 1 KiB."),
          415: problemContent("The request body must be application/json."),
          ...reactionResponseErrors,
        },
      },
    },
    item: {
      delete: {
        operationId: `delete${resource}Reaction`,
        tags: ["Tasks"],
        summary: `Remove your reaction from a ${label}`,
        description: "Only the creator can remove a reaction. Home Assistant ingress requires a fresh membership check. Automation tokens need tasks:write.",
        security: reactionSecurity,
        parameters: [...parameters, { name: "reactionId", in: "path", required: true, schema: { type: "integer", minimum: 1 } }],
        responses: {
          204: { description: "Reaction removed" },
          404: problemContent("The reaction was not found on this target or is owned by a different caller."),
          ...reactionResponseErrors,
        },
      },
    },
  }
}
const taskReactionPaths = reactionPaths("Task", "task card", commentResourceParameters.slice(0, 1))
const commentReactionPaths = reactionPaths("TaskComment", "task comment", commentResourceParameters)

const inactivityRevision = { type: ["string", "null"], pattern: "^[a-f0-9]{32}$" }
const inactivityCatalogRevision = { type: ["string", "null"], pattern: "^[a-f0-9]{64}$" }
const inactivityId = { type: "string", minLength: 1, maxLength: 128 }
const inactivityArea = { ...inactivityId, type: ["string", "null"] }
const inactivityDays = { type: "integer", minimum: -1, maximum: 365 }
const inactivityEpoch = { type: "integer", format: "int64", description: "Epoch milliseconds" }
const inactivityObject = (properties) => ({
  type: "object", required: Object.keys(properties), additionalProperties: false, properties,
})
const inactivityPolicy = inactivityObject({ days: inactivityDays, revision: inactivityRevision })

const boardIdParam = { name: "id", in: "path", required: true, schema: { type: "string" } }
const boardTicketParam = { name: "ticket", in: "path", required: true, schema: { type: "string" } }
const boardSessionParam = { name: "X-Meitheal-Board-Session", in: "header", required: true, schema: { type: "string" } }
const boardTicketSessionParam = { ...boardSessionParam, required: false, description: "Required for requests authenticated through Home Assistant ingress." }
const boardJson = properties => ({
  required: true,
  content: { "application/json": { schema: { type: "object", properties } } },
})
const boardString = { type: "string" }
const boardBoolean = { type: "boolean" }
const boardVersion = { type: "integer" }
const boardOperation = (operationId, summary, parameters, responses, requestBody, agentScope) => ({
  operationId, summary, tags: ["Boards"], parameters, responses,
  security: agentScope ? [...ingressSession, { bearerAuth: [] }] : ingressSession,
  ...(agentScope ? { description: `An agent token needs ${agentScope} and an explicit service grant on this Board.` } : {}),
  ...(requestBody ? { requestBody } : {}),
})
const boardUnavailable = { description: "Board, ticket, or destination unavailable" }

const boardKanbanParams = [
  { name: "kanban", in: "query", description: "With view=tasks, filter before paging 25 cards per lane and include lane totals and page metadata.", schema: { type: "string", enum: ["1"] } },
  ...["search", "status", "user", "types", "advancedFilter", "home_assistant_area_id"].map(name => ({ name, in: "query", schema: boardString })),
  ...["pending", "active", "complete"].map(key => ({ name: `kp.${key}`, in: "query", schema: { type: "integer", minimum: 1 } })),
]

const calendarResponse = (description, properties) => ({
  200: jsonContent({ type: "object", properties }, description),
  400: err400, 403: problemContent("Browser or Board access required"),
  404: problemContent("Unavailable task"), 409: problemContent("Refresh to see the latest saved version"),
  413: problemContent("Request too large"), 415: problemContent("JSON required"),
  502: problemContent("Check the original calendar before retrying"), 503: problemContent("Calendar unavailable"),
})
const calendarRequest = (required, properties) => ({
  required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required, properties } } },
})
const calendarText = { type: "string" }
const calendarHeaders = [boardSessionParam, { ...boardSessionParam, name: "X-Meitheal-Board-Id" }]
const appointment = { type: "object", required: ["title", "start", "end"],
  properties: { title: calendarText, start: calendarText, end: calendarText } }
const calendarFlag = { type: "boolean" }
const calendarItems = { type: "array", items: { type: "object" } }
const calendarDates = { type: "array", items: calendarText }
const repeatResponse = calendarResponse("Upcoming fixed schedule", {
  dates: calendarDates, skipped: { type: ["string", "null"] }, finite: calendarFlag,
  version: { type: "integer" }, consumed: calendarFlag, canUndo: calendarFlag,
})
const paths = {
  "/api/tasks/{id}/repeat": {
    get: { operationId: "previewTaskRepeat", tags: ["Tasks"], security: ingressSession, parameters: [boardIdParam, ...calendarHeaders],
      summary: "Preview the next dates of a local task", responses: repeatResponse },
    post: { operationId: "changeTaskRepeat", tags: ["Tasks"], security: ingressSession, parameters: [boardIdParam, ...calendarHeaders],
      summary: "Skip or restore one future task date", responses: repeatResponse,
      requestBody: calendarRequest(["action", "day", "version"], {
        action: { type: "string", enum: ["skip", "undo"] }, day: { type: "string", format: "date" }, version: { type: "integer" },
      }) },
  },
  "/api/calendar/planner": {
    post: { operationId: "saveCalendarPlanner", parameters: calendarHeaders, tags: ["Tasks"], security: ingressSession,
      summary: "Save Board calendar rules or local assignments",
      requestBody: calendarRequest(["version"], { version: calendarText, settings: calendarText, task: calendarText, also: calendarDates }),
      responses: calendarResponse("Saved calendar choices", { ok: calendarFlag }) },
  },
  "/api/calendar/right-now": {
    get: { operationId: "readCalendarNow", tags: ["Tasks"], security: ingressSession,
      summary: "Read the current and next permitted calendar entries",
      parameters: [...calendarHeaders, ...["details", "presence"].map(name => ({ name, in: "query", schema: { type: "string", enum: ["1"] } }))],
      responses: calendarResponse("Current and next events", { rows: calendarItems, truncated: calendarFlag }) },
  },
  "/api/calendar/review": {
    post: { operationId: "reviewCalendarLink", parameters: calendarHeaders, tags: ["Tasks"], security: ingressSession,
      summary: "Review saved task and calendar changes",
      description: "Send the task ID to list destinations. Choose a target to compare versions. Include its review version and an offered action to confirm a change.",
      requestBody: calendarRequest(["task"], { task: calendarText, target: calendarText, date: calendarText, version: calendarText,
        action: { type: "string", enum: ["create", "merge", "push", "pull", "unlink", "delete", "retire", "restore", "omit", "future", "separate"] } }),
      responses: calendarResponse("Calendar review or receipt", { choices: calendarItems, version: calendarText, message: calendarText,
        local: appointment, base: appointment, remote: appointment, merged: appointment, proposed: appointment,
        detachVersion: calendarText, rule: calendarText, conflicts: calendarDates, canSeparate: calendarFlag, uncertain: calendarFlag,
        moved: { type: "object", additionalProperties: calendarText },
        decision: { type: "object", properties: { retired: calendarFlag, separate: calendarFlag, omitted: calendarDates, from: calendarText } },
        actions: calendarDates, dates: calendarDates, changed: calendarFlag, unavailable: calendarFlag }) },
  },
  "/api/agent-context": {
    get: { operationId: "getAgentContext", tags: ["Agents"], summary: "Read the current credential's Board enrollment metadata",
      security: [{ bearerAuth: [] }], description: "Requires tasks:read. Genuine Supervisor ingress also intersects the current HA caller. No task fields or capture default are returned. A verified human ingress response can provide the existing Board session header.",
      responses: { 200: { description: "Credential and current caller metadata", content: { "application/json": { schema: { $ref: "#/components/schemas/AgentContext" } } } }, 403: { description: "Credential or current caller unavailable" }, 409: { description: "Current access changed" } },
    },
  },
  "/api/integrations/work-destinations": {
    get: boardOperation("getWorkDestinations", "Read approved sources for the selected Board", [], { 200: { description: "Current configuration revision and this Board's bindings" }, 403: boardUnavailable }),
    put: boardOperation("saveWorkDestination", "Review an integration source and its selected Board destination", [boardSessionParam], {
      200: { description: "Committed binding receipt. Refresh work access after the journal revision changes." }, 400: { description: "Invalid source or destination" }, 403: boardUnavailable, 409: { description: "Approval changed or a required Board is unavailable" },
    }, boardJson({ revision: { type: "string" }, binding: { $ref: "#/components/schemas/WorkBinding" } })),
  },
  "/api/boards": {
    get: boardOperation("listPrivateBoards", "List Boards and send destinations for the current Home Assistant user", [], {
      200: { description: "Accessible Boards, personal sidebar preferences, and authorized send destinations. Response includes the Board session header." },
      403: { description: "A current Home Assistant session is required" },
    }),
    head: boardOperation("verifyBoardDirectory", "Verify the current Board directory projection", [], { 200: { description: "The current projection hash and session are in the response headers" } }),
    post: boardOperation("createPrivateBoard", "Create a Board owned by the current Home Assistant user", [boardSessionParam], {
      201: { description: "The owned Board ID" }, 202: { description: "The Board was saved, and access verification is pending" },
      400: { description: "Invalid Board name or preset" }, 503: { description: "Board access is locked" },
    }, boardJson({ name: boardString, preset: { type: "string", enum: ["standard", "project", "chores"], default: "standard" } })),
  },
  "/api/boards/routines": {
    get: boardOperation("listPrivateBoardRoutines", "List eligible named Board Routine check-ins for the current period", [], { 200: { description: "Up to 100 current actor-scoped Routines and whether there are more" } }),
  },
  "/api/boards/due-today": {
    get: boardOperation("listPrivateBoardDueWork", "List open tasks due today or earlier on eligible named Boards", [], {
      200: { description: "Up to 30 eligible tasks and whether there are more" },
    }),
  },
  "/api/boards/{id}": {
    get: boardOperation("getPrivateBoard", "Read a Board and a page of its tickets", [boardIdParam,
      { name: "offset", in: "query", schema: boardVersion },
      ...boardKanbanParams,
      { name: "view", in: "query", description: "Use groups to page Areas, or Projects within the selected Area; tasks reads the Board workspace.", schema: { type: "string", enum: ["groups", "tasks"] } },
      { name: "after", in: "query", schema: boardString },
      { name: "selected", in: "query", schema: boardString },
      { name: "area", in: "query", description: "Board-owned Area ID. With view=groups, returns its paginated Projects.", schema: boardString },
      { name: "project", in: "query", schema: boardString },
      { name: "ticket", in: "query", schema: boardString },
      { name: "planning", in: "query", schema: { type: "string", enum: ["1"] } },
    ], {
      200: { description: "Authorized Board work or paged hierarchy. Hierarchy pages include current resource/action hints, clamped by effective actor and feature permissions; these hints never grant command authority." }, 404: boardUnavailable,
    }, undefined, "tasks:read"),
    head: boardOperation("verifyPrivateBoard", "Verify the current Board view", [boardIdParam,
      { name: "offset", in: "query", schema: boardVersion },
      ...boardKanbanParams,
      { name: "view", in: "query", description: "Use groups to verify the current Areas or selected Area Project page.", schema: { type: "string", enum: ["groups", "tasks"] } },
      { name: "after", in: "query", schema: boardString },
      { name: "selected", in: "query", schema: boardString },
      { name: "area", in: "query", description: "Board-owned Area ID, including the parent for a Project catalog page.", schema: boardString },
      { name: "project", in: "query", schema: boardString },
      { name: "ticket", in: "query", schema: boardString },
      { name: "planning", in: "query", schema: { type: "string", enum: ["1"] } },
    ], {
      200: { description: "The current projection hash and session are returned to a Home Assistant browser" }, 404: boardUnavailable,
    }, undefined, "tasks:read"),
    patch: boardOperation("changePrivateBoard", "Change a personal sidebar preference, manage Board access or delete and restore a Board", [boardIdParam, boardSessionParam], {
      200: { description: "Saved" }, 404: boardUnavailable, 409: { description: "A Board must retain an active owner" },
    }, boardJson({
      action: { type: "string", enum: ["sidebar", "policy", "member", "agent", "retire", "restore"] }, hidden: boardBoolean,
      tokenId: boardString, enabled: boardBoolean,
      denyCompletion: boardBoolean, denyDeletion: boardBoolean, denyAgentDeletion: boardBoolean,
      revision: { type: "integer", minimum: 1, description: "Required by browser-only retire and restore actions. Household deletion pauses shared capture and syncing until restored." },
      memberId: boardString, role: { type: ["string", "null"], enum: ["owner", "member", "viewer", null] },
    })),
  },
  "/api/boards/{id}/tickets": {
    post: boardOperation("createPrivateBoardTicket", "Create a ticket in an authorized Board column", [boardIdParam, boardTicketSessionParam], {
      201: { description: "Created ticket identifier, reference and edit version" }, 403: { description: "Ticket creation or completion is denied" }, 404: boardUnavailable,
    }, boardJson({ title: boardString, description: boardString, laneId: boardString, areaId: boardString, projectId: boardString, goalId: boardString,
      due_date: { type: ["string", "null"], format: "date" },
      placement: { type: "object", properties: { areaId: { type: ["string", "null"] }, projectId: { type: ["string", "null"] } } },
    }), "tasks:write"),
  },
  "/api/boards/{id}/tickets/{ticket}": {
    patch: boardOperation("changePrivateBoardTicket", "Edit, schedule or move a ticket", [boardIdParam, boardTicketParam, boardTicketSessionParam], {
      200: { description: "New ticket version" }, 403: { description: "A required effect is denied" }, 404: boardUnavailable, 409: { description: "Ticket version is stale" },
    }, boardJson({ version: boardVersion, title: boardString, description: boardString, laneId: boardString,
      due_date: { type: ["string", "null"], format: "date" },
      action: { type: "string", enum: ["file"] }, areaId: { type: ["string", "null"] }, projectId: { type: ["string", "null"] },
    }), "tasks:write"),
    delete: boardOperation("deletePrivateBoardTicket", "Delete a ticket when the current Board and actor allow deletion", [boardIdParam, boardTicketParam, boardTicketSessionParam], {
      200: { description: "Deleted" }, 403: { description: "Deletion is denied" }, 404: boardUnavailable, 409: { description: "Ticket version or relationship changed" },
    }, boardJson({ version: boardVersion }), "tasks:delete"),
  },
  "/api/boards/{id}/intakes": {
    post: boardOperation("createPrivateBoardIntake", "Create a send-only destination for selected people", [boardIdParam, boardSessionParam], {
      201: { description: "Destination created" }, 404: boardUnavailable,
    }, boardJson({ label: boardString, laneId: boardString, senderIds: { type: "array", items: boardString }, recipientId: boardString })),
    patch: boardOperation("changePrivateBoardIntake", "Enable or disable a send destination", [boardIdParam, boardSessionParam], {
      200: { description: "Saved" }, 404: boardUnavailable,
    }, boardJson({ id: boardString, enabled: boardBoolean })),
  },
  "/api/boards/{id}/planning": {
    post: boardOperation("savePrivateBoardPlanning", "Create or manage planning and Pillars on an owned Board", [boardIdParam, boardSessionParam], {
      200: { description: "Saved" }, 400: { description: "Invalid planning change" }, 404: boardUnavailable,
      409: { description: "A Routine period changed or an Area still has active planning records" },
    }, boardJson({
      action: { type: "string", enum: ["area", "goal", "project", "project-edit", "project-goal", "project-status", "goal-share", "retire", "pillar", "pillar-principle", "pillar-link", "routine", "routine-complete"] },
      title: boardString, description: boardString, icon: boardString, color: boardString, id: boardString, areaId: boardString, projectId: { type: ["string", "null"] }, goalId: { type: ["string", "null"] },
      status: { type: "string", enum: ["active", "completed", "archived"] }, enabled: boardBoolean,
      cadence: { type: "string", enum: ["daily", "weekly"] }, period: { type: "string", format: "date" },
      entity: { type: "string", enum: ["area", "goal", "project", "routine"] },
      entityType: { type: "string", enum: ["goal", "routine", "task"] }, pillarId: boardString, nonNegotiable: boardBoolean,
    })),
  },
  "/api/board-intake": {
    get: boardOperation("listPrivateBoardIntakes", "List send-only destinations for the current user", [], {
      200: { description: "Send aliases, assignment options, and recent submissions owned by the sender" }, 403: { description: "A current Home Assistant session is required" },
    }),
    post: boardOperation("submitPrivateBoardIntake", "Prepare, send, or retry a task without Board read access", [boardSessionParam], {
      200: { description: "An opaque acknowledgment bound to the sender" }, 201: { description: "A sender-bound submission expires after 24 hours" },
      404: boardUnavailable, 409: { description: "The token was used with different content" }, 429: { description: "Sender limit reached" },
    }, boardJson({ action: { type: "string", enum: ["prepare", "send", "retry"] }, id: boardString, token: boardString, resumeId: boardString, title: boardString, description: boardString, assignToRecipient: boardBoolean })),
  },

  "/api/feedback": {
    post: {
      operationId: "submitLocalFeedback",
      tags: feedbackTag,
      summary: "Save local feedback and return a durable receipt",
      description: "Available to verified Home Assistant ingress users. An identical retry returns the same receipt.",
      security: ingressSession,
      parameters: [feedbackHeader],
      requestBody: feedbackJsonBody(ref("FeedbackSubmission")),
      responses: {
        ...feedbackJsonErrors,
        201: jsonContent(ref("FeedbackReceipt"), "Feedback saved"),
        409: problemContent("This submission ID was already used with different content."),
      },
    },
    get: {
      operationId: "listLocalFeedback",
      tags: feedbackTag,
      summary: "List local feedback for a verified Home Assistant administrator",
      description: "Returns up to 50 reports. Pass both parts of nextCursor for the next page.",
      security: ingressSession,
      parameters: [
        { in: "query", name: "state", schema: feedbackState },
        { in: "query", name: "before", schema: feedbackReceipt.receivedAt },
        { in: "query", name: "beforeId", schema: feedbackReceipt.id },
      ],
      responses: {
        200: jsonContent({
          type: "object",
          properties: { reports: arrOf("FeedbackReport"), nextCursor: { anyOf: [ref("FeedbackReceipt"), { type: "null" }] } },
          required: ["reports", "nextCursor"],
        }, "Local reports and cursor"),
        400: err400,
        403: feedbackForbidden,
        500: err500,
        503: feedbackUnavailable,
      },
    },
  },
  "/api/feedback/{id}": {
    patch: {
      operationId: "reviewLocalFeedback",
      tags: feedbackTag,
      summary: "Claim or close a report as a verified Home Assistant administrator",
      security: ingressSession,
      parameters: [feedbackId, feedbackHeader],
      requestBody: feedbackJsonBody({
        type: "object",
        properties: {
          state: { type: "string", enum: ["in_progress", "resolved", "declined"] },
          disposition: { type: "string", maxLength: 1024, description: "Required for closure, omitted for claim. At most 1 KiB in UTF-8." },
        },
        required: ["state"],
      }),
      responses: {
        ...feedbackJsonErrors,
        200: jsonContent(ref("FeedbackReport"), "Updated report"),
        404: problemContent("Report no longer exists."),
        409: problemContent("The report changed or the state transition is unavailable."),
      },
    },
    delete: {
      operationId: "deleteLocalFeedback",
      tags: feedbackTag,
      summary: "Permanently delete a closed report as a verified Home Assistant administrator",
      security: ingressSession,
      parameters: [feedbackId, feedbackHeader],
      responses: {
        204: { description: "Report removed" },
        400: err400,
        403: feedbackForbidden,
        404: problemContent("Report no longer exists."),
        409: problemContent("Close the report before deletion."),
        500: err500,
        503: feedbackUnavailable,
      },
    },
  },
  "/api/feedback/{id}/export": {
    post: {
      operationId: "prepareLocalFeedbackExport",
      tags: feedbackTag,
      summary: "Preview a reviewed report as a verified Home Assistant administrator",
      security: ingressSession,
      parameters: [feedbackId, feedbackHeader],
      requestBody: feedbackJsonBody({
        type: "object",
        properties: { reviewedMessage: feedbackMessage },
        required: ["reviewedMessage"],
      }),
      responses: {
        ...feedbackJsonErrors,
        200: jsonContent(ref("FeedbackExport"), "Reviewed text and selected context"),
        404: problemContent("Report no longer exists."),
      },
    },
  },
  // ── Health ──
  "/api/auth/session": {
    get: {
      operationId: "checkBrowserSession",
      tags: ["System"],
      summary: "Check the current standalone browser session",
      responses: { 200: { description: "Current browser session" }, 401: { description: "Sign in again" } },
    },
    post: {
      operationId: "manageBrowserSession",
      tags: ["System"],
      summary: "Sign in or manage this standalone browser and local accounts",
      description: "Same-origin browser requests only. The session accepts browser, 1, 7, 30, 90, 365 or unlimited. Use the active browser proof for signed-in requests. A configured provider verifies enrolment, session changes and account administration by default. Local passwords are available without a provider or by explicit host choice. Linking or removing a sign-in method requires proof of both identities. A paired Home Assistant installation can verify the person for a linked profile. Board membership is separate. Never use automation credentials.",
      responses: { 200: { description: "Action accepted" }, 400: { description: "Invalid request" }, 401: { description: "Sign in again" }, 403: { description: "Permission required" }, 409: { description: "Account or confirmation changed" }, 429: { description: "Try later" }, 503: { description: "Provider unavailable" } },
    },
  },
  "/api/health": {
    get: {
      operationId: "getHealth",
      tags: ["System"],
      summary: "Health and readiness probe",
      description: "Use this to verify Meitheal is running before making other API calls. Returns version, uptime, database status, and Home Assistant connectivity. Call this first in any automation workflow.",
      responses: {
        200: jsonContent(ref("HealthResponse"), "Service healthy"),
        503: jsonContent(ref("HealthResponse"), "Service degraded"),
      },
    },
    head: {
      operationId: "healthPing",
      tags: ["System"],
      summary: "Lightweight liveness ping",
      description: "Ultra-fast liveness check with no response body. Use this for frequent polling (e.g., every 30s) instead of the full GET health endpoint.",
      responses: { 200: { description: "Alive" }, 503: { description: "Down" } },
    },
  },
  "/api/diagnostics": {
    get: {
      operationId: "getRuntimeDiagnostics",
      tags: ["System"],
      summary: "Administrator runtime memory, SQLite, Home Assistant cache, and SSE vitals snapshot",
      description: "Returns V8 heap spaces, Linux cgroup limits, Home Assistant scoped entity cache statistics, SSE backpressure drops, Ingress stream aborts, and SQLite contention counters. Restricted to verified Home Assistant administrators or standalone local operator sessions.",
      security: ingressSession,
      responses: {
        200: jsonContent(ref("RuntimeVitalsResponse"), "Current runtime vitals snapshot"),
        401: problemContent("Authentication required."),
        403: problemContent("Administrator privileges required."),
        503: problemContent("Home Assistant administrator verification unavailable."),
      },
    },
  },

  // ── Tasks CRUD ──
  "/api/tasks": {
    get: {
      operationId: "listTasks",
      tags: ["Tasks"],
      summary: "List Household tasks with optional filters",
      description: "Retrieve Household tasks filtered by status, area, project, labels, priority, assignee, or due date. Use sort and limit parameters for pagination. This is the primary read endpoint for task management automations.",
      parameters: [
        { name: "status", in: "query", schema: { type: "string" }, description: "Filter: todo, in_progress, complete, archived" },
        { name: "deferred", in: "query", schema: { type: "string", enum: ["0", "1"] }, description: "Use 1 for deferred work and 0 for other work. Omission returns both." },
        { name: "area_id", in: "query", schema: { type: "string" } },
        { name: "project_id", in: "query", schema: { type: "string" } },
        { name: "task_kind", in: "query", schema: { type: "string", enum: ["standard_action", "shopping_item", "checklist", "routine_instance", "calendar_event", "quick_capture"] }, description: "Filter tasks by behavioral kind." },
        { name: "assigned_to", in: "query", schema: { type: "string" } },
        { name: "priority", in: "query", schema: { type: "integer" } },
        { name: "due_date", in: "query", schema: { type: "string", format: "date" }, description: "Match the household calendar day (YYYY-MM-DD in the configured household timezone). Invalid dates return 400." },
        { name: "task_type", in: "query", schema: { type: "string", enum: ["epic", "story", "task"] }, description: "Filter by work item type" },
        { name: "parent_id", in: "query", schema: { type: "string" }, description: "Get subtasks of a parent" },
        { name: "q", in: "query", schema: { type: "string" }, description: "Substring search across title and description" },
        { name: "label", in: "query", schema: { type: "string" }, description: "Filter by attached label name" },
        { name: "home_assistant_area_id", in: "query", schema: { type: "string" }, description: "Filter by permitted Home Assistant Area ID" },
        { name: "sort", in: "query", schema: { type: "string", enum: ["created_at", "updated_at", "title", "status", "priority", "due_date", "kanban_position", "table_position"] }, description: "Equal values use task ID ascending; null values sort last." },
        { name: "order", in: "query", schema: { type: "string", enum: ["asc", "desc"] }, description: "Sort direction. Defaults to asc for priority, due_date, title, status, kanban_position, and table_position; desc for created_at and updated_at." },
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
        { name: "offset", in: "query", schema: { type: "integer", default: 0 } },
      ],
      responses: {
        200: jsonContent({
          type: "object",
          properties: { tasks: arrOf("Task"), total: { type: "integer" }, limit: { type: "integer" }, offset: { type: "integer" } },
          required: ["tasks", "total", "limit", "offset"],
        }, "Task page and matching total"),
        400: problemContent("Invalid task filter"),
        404: problemContent("Requested Board unavailable"),
        500: err500,
      },
    },
  },
  "/api/tasks/today-counts": {
    get: {
      operationId: "getTodayTaskCounts",
      tags: ["Tasks"],
      summary: "Get the Today page task counters",
      description: "Returns counts over the full task database using the Today page rules. The optional completed=1 parameter also returns up to 20 completed task summaries for the household day.",
      parameters: [
        { name: "completed", in: "query", schema: { type: "string", enum: ["1"] } },
        { name: "expected_day", in: "query", schema: { type: "string", format: "date" }, description: "Household day shown by the caller. A rollover returns 409." },
        { name: "expected_timezone", in: "query", schema: { type: "string" }, description: "Household timezone shown by the caller. A timezone change returns 409." },
      ],
      responses: {
        200: jsonContent({
          type: "object",
          required: ["dueToday", "completedToday", "carriedForward", "remaining", "completionPercent"],
          properties: {
            dueToday: { type: "integer", minimum: 0 },
            completedToday: { type: "integer", minimum: 0 },
            carriedForward: { type: "integer", minimum: 0 },
            remaining: { type: "integer", minimum: 0 },
            completionPercent: { type: "integer", minimum: 0, maximum: 100 },
            completedTasks: { type: "array", maxItems: 20, items: {
              type: "object", required: ["id", "title"], properties: { id: { type: "string" }, title: { type: "string" }, ticket_key: { type: ["string", "null"] } },
            } },
          },
        }, "Today counters"),
        409: { description: "The household day or timezone changed" },
        503: problemContent("Today counters unavailable"),
      },
    },
  },
  "/api/calendar/agenda": {
    post: {
      operationId: "readCalendarAgenda",
      tags: ["Tasks"],
      summary: "Read the Calendar agenda for a household day",
      description: "Read-only browser operation. Returns due tasks and native events that start on the selected day, applying Calendar filters before pagination. The first page also returns saved linked Home Assistant and CalDAV occurrences when Events is selected. If one first-page read fails, its fields are null and the other result is returned. Live Home Assistant events are read separately.",
      security: ingressSession,
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: true, required: ["date", "filters", "limit", "offset"], properties: {
          date: { type: "string", format: "date" },
          filters: { type: "string", maxLength: 20000, description: "Encoded Calendar query without its leading question mark." },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
      } } } },
      responses: {
        200: jsonContent({
          type: "object", required: ["tasks", "total", "linkedEvents"], properties: {
            tasks: { type: ["array", "null"], items: {
              type: "object", required: ["id", "title", "status", "priority", "task_kind", "start_date", "due_date", "deferred_at"],
              properties: {
                id: { type: "string" }, title: { type: "string" }, status: { type: "string" }, priority: { type: "integer" },
                task_kind: { type: ["string", "null"] }, start_date: { type: ["string", "null"] },
                due_date: { type: ["string", "null"] }, deferred_at: { type: ["integer", "null"] },
              },
            } },
            total: { type: ["integer", "null"], minimum: 0 },
            linkedEvents: { type: ["array", "null"], items: {
              type: "object", required: ["id", "title", "start", "entity", "uid", "providerSummary"],
              properties: {
                id: { type: "string" }, title: { type: "string" }, start: { type: "string" },
                originalStart: { type: "string", description: "Original start of a moved CalDAV occurrence. Use start for the current schedule." },
                entity: { type: ["string", "null"] }, uid: { type: ["string", "null"] }, providerSummary: { type: ["string", "null"] },
              },
            } },
          },
        }, "Scheduled work page and matching total"),
        400: problemContent("Invalid Calendar query"),
        408: problemContent("Calendar query timed out"),
        413: problemContent("Calendar query too large"),
        415: problemContent("Expected JSON"),
        500: problemContent("Calendar agenda read failed"),
        503: problemContent("Calendar agenda unavailable"),
      },
    },
  },
  "/api/tasks/create": {
    post: {
      operationId: "createTask",
      tags: ["Tasks"],
      summary: "Create a new task",
      description: "Compatibility capture envelope over the canonical scoped task command. Calendar timestamps create an Event task; outbound calendar work follows approved Board source bindings. The events array contains no synchronous integration receipts. Retry an identical request with Idempotency-Key; successful replays retain HTTP 201 and idempotency-key-status: cached.",
      parameters: [
        { name: "Idempotency-Key", in: "header", schema: { type: "string" }, description: "Prevents duplicate creation on retry" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["title"],
              properties: {
                title: { type: "string", description: "Task title (required)" },
                description: { type: "string", maxLength: 10000 },
                status: { type: "string", description: "Initial status (e.g. backlog, pending, active, complete)" },
                priority: { type: "integer", minimum: 1, maximum: 5, description: "Priority 1-5 (1=Urgent, 5=Minimal)" },
                due_date: { type: "string", nullable: true, description: "Due date (YYYY-MM-DD or ISO datetime)" },
                start_date: { type: "string", nullable: true },
                end_date: { type: "string", nullable: true },
                progress: { type: "integer", minimum: 0, maximum: 100 },
                color: { type: "string", nullable: true },
                task_type: { type: "string", enum: ["epic", "story", "task"] },
                task_kind: { type: "string", enum: ["standard_action", "shopping_item", "checklist", "routine_instance", "calendar_event", "quick_capture"], description: "Behavioral kind — determines UI rendering and lifecycle rules" },
                parent_id: { type: "string", nullable: true },
                area_id: { type: "string", nullable: true },
                project_id: { type: "string", nullable: true },
                labels: {
                  oneOf: [{ type: "array", items: { type: "string" } }, { type: "string", description: "JSON-encoded array of label names" }],
                  description: "Label names, as an array or as a JSON-encoded array.",
                },
                custom_fields: {
                  oneOf: [
                    { type: "object", additionalProperties: true, properties: { items: { type: "array", items: ref("ShoppingListItem"), description: "Structured shopping items (with optional qty, category, checked) for shopping_item tasks" } } },
                    { type: "string", description: "JSON-encoded custom fields object" },
                  ],
                },
                checklists: {
                  oneOf: [
                    { type: "array", items: { type: "object", required: ["text"], properties: { id: { type: "string" }, text: { type: "string" }, done: { type: "boolean" } } } },
                    { type: "string", description: "JSON-encoded checklist array" },
                  ],
                },
                recurrence_rule: { type: "string", nullable: true },
                recurrence_anchor: { type: "string", enum: ["due_date", "completion_date"] },
                urgency: { type: "integer", minimum: 0, maximum: 5 },
                importance: { type: "integer", minimum: 0, maximum: 5 },
                effort_minutes: { type: "integer", nullable: true, minimum: 1, maximum: 480 },
                effort_type: { type: "string", enum: ["deep", "shallow", "admin"], nullable: true },
                blocked_by: { type: "string", nullable: true },
                is_promoted: { type: "boolean", description: "Pin the new task to the top of its Kanban lane with a promoted ribbon sash." },
                assigned_to: { type: "string", maxLength: 255, nullable: true, description: "Must start with 'ha_' or 'custom_'" },
                frameworkPayload: { type: "object" },
                calendar: {
                  type: "object",
                  properties: {
                    entityId: { type: "string", deprecated: true, description: "Does not retarget a provider. Configure an approved Board integration source." },
                    startDateTime: { type: "string", format: "date-time" },
                    endDateTime: { type: "string", format: "date-time" },
                    durationMinutes: { type: "integer", deprecated: true, description: "Use an explicit endDateTime for Event task dates." },
                    timezone: { type: "string", deprecated: true, description: "Provide offsets in the Event timestamps; the approved integration owns its timezone." },
                  },
                },
              },
            },
          },
        },
      },
      responses: {
        201: jsonContent({
          type: "object",
          required: ["task", "events", "integration"],
          properties: {
            task: { oneOf: [ref("Task"), { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" }, ticket_key: { type: ["string", "null"] } } }], description: "The full task requires current task-read authority; create-only callers receive their minimal acknowledgement." },
            events: { type: "array", items: { type: "object" } },
            integration: {
              type: "object",
              properties: {
                calendarSyncState: { type: "string" },
                confirmationId: { type: ["string", "null"] },
                errorCode: { type: ["string", "null"] },
                retryAfterSeconds: { type: ["integer", "null"] },
              },
            },
          },
        }, "Task created"),
        400: err400,
        404: problemContent("Requested Board unavailable"),
        500: err500,
      },
    },
  },
  "/api/nfc/complete": {
    post: { operationId: "completeTaskByNfcTag", tags: ["Tasks"], summary: "Complete the uniquely assigned incomplete task for an NFC tag",
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["tag_id"], properties: { tag_id: { type: "string" } } } } } },
      description: "Uses the selected Board's current completion permission. A caller without Task read permission receives only {ok:true}, including retries, without the Task identity or state. Readable callers retain the detailed completion or already-complete response.",
      responses: { 200: { description: "Completion accepted; details require current Task read permission", content: { "application/json": { schema: { oneOf: [
        { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { const: true } } },
        { type: "object", additionalProperties: false, required: ["ok", "task_id"], properties: { ok: { const: true }, task_id: { type: "string" }, task: { $ref: "#/components/schemas/Task" }, already_complete: { const: true } }, oneOf: [{ required: ["task"] }, { required: ["already_complete"] }] },
      ] } } } }, 400: err400, 403: { description: "Current completion permission is required" }, 404: { description: "No eligible matching task" }, 409: { description: "Tag is assigned ambiguously or current work changed" }, 500: err500 },
    },
  },
  "/api/tasks/{id}/handoff": {
    post: {
      operationId: "manageTaskHandoff",
      tags: ["Tasks"],
      summary: "Claim, release, or propose edits to a task",
      description: "Requires tasks:propose. Claim returns a five-minute lease. Release and propose require that lease and the issuing token. Propose sends title or description changes to the administrator review queue without changing the task.",
      security: [{ bearerAuth: [] }],
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Task ID or ticket key" }],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["claim", "release", "propose"] },
          lease: { type: "string", format: "uuid", description: "Required for release and propose" },
          summary: { type: "string", maxLength: 500, description: "Required for propose" },
          updates: { type: "object", description: "Required for propose. Include at least one field.", properties: {
            title: { type: "string", minLength: 1, maxLength: 500 },
            description: { type: "string", maxLength: 10000 },
          }, additionalProperties: false },
        },
        additionalProperties: false,
      } } } },
      responses: {
        200: { description: "Claim returns lease and expiresAt. Proposal returns hash and reviewUntil. Times are Unix milliseconds." },
        400: { description: "Invalid handoff request" },
        401: { description: "An active agent token is required" },
        403: { description: "The agent token lacks tasks:propose" },
        404: { description: "Task not found" },
        409: { description: "The task, claim, or proposal is unavailable or changed" },
        422: { description: "The proposal does not change the task" },
      },
    },
  },
  "/api/tasks/{id}/accept-proposal": {
    post: {
      operationId: "reviewTaskProposal",
      tags: ["Tasks"],
      summary: "Approve or reject a pending task proposal",
      description: "Home Assistant administrator session and same-site request required. A proposal hash ties the decision to the reviewed content. Agent tokens cannot review proposals.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object",
        required: ["action", "proposal_hash"],
        properties: { action: { type: "string", enum: ["accept", "reject"] }, proposal_hash: { type: "string", pattern: "^[a-f0-9]{64}$" } },
        additionalProperties: false,
      } } } },
      responses: {
        200: { description: "Review decision applied" },
        403: { description: "A same-site Home Assistant administrator session is required" },
        409: { description: "The proposal expired, was already reviewed, or its task changed" },
      },
    },
  },
  "/api/tasks/{id}": {
    get: {
      operationId: "getTask",
      tags: ["Tasks"],
      summary: "Get a single task by ID",
      description: "Retrieve full task details including subtasks, checklists, comments count, and framework payload. Use this before updating a task to get its current state.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: jsonContent(ref("Task"), "Task details"), 404: jsonContent(ref("ProblemDetail"), "Not found") },
    },
    put: {
      operationId: "updateTask",
      tags: ["Tasks"],
      summary: "Update a task",
      description: "Send only the fields you want to change. PATCH accepts the same fields as PUT. Set project_id to an existing project ID to move the task, or null to clear the assignment. Changing the project preserves task area and status. When a task transitions to 'complete', the update also saves the next occurrence if its recurrence rule yields one. Events are dispatched after the write. With expected_status 'backlog', send the exact updated_at from the current task and a target status of 'pending' or 'active'. To guard a checklist write, include checklists and expected_checklists. Set expected_checklists to the exact checklist string or null returned by GET.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { content: { "application/json": { schema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: 500 },
          description: { type: "string", description: "Task text. The server keeps the first 10,000 characters." },
          status: { type: "string", description: "Canonical task status, a supported alias, or a custom status. Backlog decisions require exactly pending or active." },
          priority: { type: "number", description: "The server rounds and clamps this to 1 through 5." },
          is_promoted: { type: "boolean", description: "Show the task above regular cards in its Kanban lane." },
          task_kind: { type: "string", enum: ["standard_action", "shopping_item", "checklist", "routine_instance", "calendar_event", "quick_capture"] },
          due_date: { type: ["string", "null"] },
          start_date: { type: ["string", "null"] },
          end_date: { type: ["string", "null"] },
          assigned_to: { type: ["string", "null"] },
          project_id: { type: ["string", "null"] },
          parent_id: { type: ["string", "null"] },
          area_id: { type: ["string", "null"] },
          goal_id: { type: ["string", "null"] },
          task_type: { type: "string", enum: ["epic", "story", "task"] },
          framework_payload: { type: "string", description: "JSON-encoded object string" },
          custom_fields: {
            oneOf: [
              { type: "object", additionalProperties: true, properties: { items: { type: "array", items: ref("ShoppingListItem"), description: "Structured shopping items for shopping_item tasks" } } },
              { type: "string", description: "JSON-encoded custom fields object" },
            ],
          },
          progress: { type: "number", minimum: 0, maximum: 100 },
          color: { type: ["string", "null"] },
          time_tracked: { type: "number", minimum: 0 },
          nfc_tag_id: { type: ["string", "null"] },
          recurrence_rule: { type: ["string", "null"] },
          recurrence_anchor: { type: "string", enum: ["due_date", "completion_date"] },
          time_block_start: { type: ["string", "null"], description: "Send both work block times as UTC ISO strings with milliseconds and the current task_version as updated_at. Set both to null to clear." },
          time_block_end: { type: ["string", "null"], description: "Exclusive end, one minute to 24 hours after the start." },
          urgency: { type: "number", minimum: 0, maximum: 5 },
          importance: { type: "number", minimum: 0, maximum: 5 },
          eisenhower_override: { type: "boolean" },
          effort_minutes: { type: ["number", "null"], minimum: 1, maximum: 480 },
          effort_type: { type: ["string", "null"], enum: ["deep", "shallow", "admin", null] },
          blocked_by: { type: ["string", "null"] },
          labels: {
            oneOf: [{ type: "array", items: { type: "string" } }, { type: "string", description: "JSON-encoded array of label names" }],
            description: "Label names, as an array or as a JSON-encoded array.",
            example: ["repair", "garage"],
          },
          checklists: { type: "string", description: "Replacement JSON-encoded checklist array" },
          expected_checklists: { type: ["string", "null"], description: "Exact previous checklist value returned by GET" },
          updated_at: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Observed task version as epoch milliseconds. Send the exact observed value with expected_status backlog." },
          expected_status: { type: "string", const: "backlog", description: "Requires exact updated_at and status pending or active. The task must still be in Backlog." },
        },
        dependentRequired: { expected_checklists: ["checklists"] },
        if: { required: ["expected_status"] },
        then: { required: ["updated_at", "status"], properties: { status: { enum: ["pending", "active"] } } },
        additionalProperties: true,
      } } } },
      responses: {
        200: jsonContent(ref("Task"), "Updated"),
        400: err400,
        404: jsonContent(ref("ProblemDetail"), "Not found"),
        409: {
          description: "Task version, intake state or checklist changed, dependencies remain open, or the destination is unavailable",
          content: {
            "application/json": { schema: { oneOf: [
              workBlockConflict,
              {
                type: "object",
                required: ["error", "code", "checklists"],
                properties: {
                  error: { type: "string" }, code: { const: "checklist_conflict" },
                  checklists: { type: ["string", "null"] },
                },
              },
              {
                type: "object",
                required: ["error", "errorCode", "server_updated_at", "client_updated_at"],
                properties: {
                  error: { type: "string" }, errorCode: { const: "TASK_VERSION_CONFLICT" },
                  server_updated_at: { type: "integer" }, client_updated_at: { type: "integer" },
                },
              },
              {
                type: "object",
                required: ["error", "errorCode", "blocked_by"],
                properties: {
                  error: { type: "string" }, errorCode: { const: "TASK_BLOCKED" },
                  blocked_by: { type: "array", items: {
                    type: "object",
                    required: ["id", "title", "status", "ticket_key"],
                    properties: {
                      id: { type: "string" }, title: { type: "string" },
                      status: { type: "string" }, ticket_key: { type: ["string", "null"] },
                    },
                  } },
                },
              },
            ] } },
            "application/problem+json": { schema: ref("ProblemDetail") },
          },
        },
        500: problemContent("Could not save task completion"),
        503: {
          ...problemContent("Database unavailable. Retry after the interval in Retry-After."),
          headers: { "Retry-After": { schema: { type: "integer" }, description: "Seconds before retrying" } },
        },
      },
    },
    delete: {
      operationId: "deleteTask",
      tags: ["Tasks"],
      summary: "Delete a task",
      description: "Permanently removes a task and its domain events. Consider setting status to 'archived' instead if you want recoverability.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 204: { description: "Deleted" }, 404: jsonContent(ref("ProblemDetail"), "Not found") },
    },
  },
  "/api/tasks/clear-completed": {
    post: {
      operationId: "clearCompletedTasks",
      tags: ["Tasks"],
      summary: "Archive Complete tasks last updated on the household day",
      description: "Moves every eligible Complete task to the archived status, including tasks outside the Today preview. Returns the number changed.",
      parameters: [
        { name: "expected_day", in: "query", schema: { type: "string", format: "date" }, description: "Household day the caller reviewed. A rollover returns 409 without changing any tasks." },
        { name: "expected_timezone", in: "query", schema: { type: "string" }, description: "Household timezone the caller reviewed. A timezone change returns 409 without changing any tasks." },
      ],
      responses: { 409: { description: "The household day or timezone changed" }, 200: jsonContent({ type: "object", required: ["ok", "cleared"], properties: {
        ok: { type: "boolean" }, cleared: { type: "integer" }, message: { type: "string" },
      } }, "Count of archived tasks") },
    },
  },
  "/api/tasks/delete-completed": {
    get: {
      operationId: "previewDeleteCompletedTasks",
      tags: ["Tasks"],
      summary: "Preview age-based deletion of completed tasks",
      description: "Dry-run preview returning the count of completed and archived tasks older than 3, 6, 12, or 24 months.",
      parameters: [
        { name: "months", in: "query", required: true, schema: { type: "integer", enum: [3, 6, 12, 24] }, description: "Retention threshold in months (3, 6, 12, or 24)" },
      ],
      responses: {
        200: jsonContent({
          type: "object",
          required: ["count", "months", "cutoffDate"],
          properties: {
            count: { type: "integer" },
            months: { type: "integer", enum: [3, 6, 12, 24] },
            cutoffDate: { type: "string", format: "date" },
          },
        }, "Preview count and cutoff date"),
        400: err400,
        500: err500,
      },
    },
    delete: {
      operationId: "deleteCompletedTasks",
      tags: ["Tasks"],
      summary: "Permanently delete completed tasks older than a retention threshold",
      description: "⚠️ Destructive. Permanently removes completed and archived tasks older than 3, 6, 12, or 24 months when confirm=true. Cannot be undone. Prefer clearCompletedTasks for safe archival.",
      parameters: [
        { name: "months", in: "query", required: true, schema: { type: "integer", enum: [3, 6, 12, 24] }, description: "Retention threshold in months (3, 6, 12, or 24)" },
        { name: "confirm", in: "query", required: true, schema: { type: "boolean", const: true }, description: "Must be true to execute permanent deletion" },
      ],
      responses: {
        200: jsonContent({
          type: "object",
          required: ["ok", "deleted", "months", "cutoffDate"],
          properties: {
            ok: { type: "boolean", const: true },
            deleted: { type: "integer" },
            months: { type: "integer", enum: [3, 6, 12, 24] },
            cutoffDate: { type: "string", format: "date" },
          },
        }, "Count of deleted tasks and cutoff date"),
        400: err400,
        500: err500,
      },
    },
  },
  "/api/tasks/reorder": {
    post: {
      operationId: "reorderTasks",
      tags: ["Tasks"],
      summary: "Reorder tasks by position",
      description: "Reorder the supplied tasks across their shared rank slots, or move one card relative to another card in the same Kanban lane and promotion group.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: {
          type: "object",
          properties: {
            ordered_ids: { type: "array", minItems: 1, items: { type: "string" } },
            scope: { type: "string", enum: ["kanban", "table"], description: "Rank column to update for ordered_ids (defaults to kanban)" },
            task_id: { type: "string" },
            anchor_id: { type: "string" },
            lane: { type: "string" },
            before: { type: "boolean" },
          },
          oneOf: [{ required: ["ordered_ids"] }, { required: ["task_id", "anchor_id", "lane", "before"] }],
        } } },
      },
      responses: {
        200: { description: "Reordered" },
        400: err400,
        409: jsonContent({
          type: "object",
          properties: { error: { type: "string" }, errorCode: { type: "string", const: "TASK_ORDER_CONFLICT" } },
          required: ["error", "errorCode"],
        }, "A requested card is missing, deferred, duplicated, or outside the required lane or promotion group"),
      },
    },
  },

  // ── Task Sub-resources ──
  "/api/task-drafts": {
    post: {
      operationId: "readTaskDraft",
      tags: ["Tasks"],
      summary: "Read your active New Task draft and publication receipt",
      description: "Private Home Assistant browser route. Send JSON with action read. An optional resolve object names a save attempt, or an exact publish attempt with draftId and revision. Verify the returned account context with HEAD before displaying data.",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["action"], additionalProperties: false,
        properties: { action: { const: "read" }, resolve: { type: "object" } },
      } } } },
      responses: {
        200: jsonContent({ type: "object", required: ["context", "draft", "latestReceipt"],
          properties: { context: pinContext, draft: { type: ["object", "null"] }, latestReceipt: { type: ["object", "null"] }, resolution: { type: "object" } },
        }, "Current owner’s draft and receipt"),
        400: problemContent("Invalid draft read"), 403: problemContent("Verified active Home Assistant account required"),
        413: problemContent("Body exceeds 64 KiB"), 415: problemContent("Expected JSON"),
      },
    },
    head: {
      operationId: "verifyTaskDraftContext",
      tags: ["Tasks"],
      summary: "Verify that the private draft context still belongs to the active account",
      parameters: [{ in: "header", name: "X-Meitheal-Draft-Context", required: true, schema: pinContext }],
      responses: {
        204: { description: "Account context still matches" }, 403: { description: "Verified active Home Assistant account required" },
        409: { description: "Account context changed or is missing" },
      },
    },
    put: {
      operationId: "writeTaskDraft",
      tags: ["Tasks"],
      summary: "Save, discard, publish, or abandon an unresolved publication",
      description: "Send at most 64 KiB. Expected is the current draftId and revision, or null for the first save. Use a stable attemptId for a save or publication. Retry an unresolved publication with its exact original task data, or advance its revision using abandon-publish. Snapshot and task may include optional placement {areaId, projectId} with nullable Household IDs; publication revalidates that placement.",
      parameters: [{ in: "header", name: "X-Meitheal-Draft-Context", required: true, schema: pinContext }],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["action", "expected"], additionalProperties: false,
        properties: {
          action: { enum: ["save", "discard", "publish", "abandon-publish"] }, expected: { type: ["object", "null"] },
          attemptId: { type: "string" }, snapshot: { type: "object" }, task: { type: "object" },
        },
      } } } },
      responses: {
        200: { description: "Draft action completed or existing publication receipt returned" },
        201: { description: "Published task with its immutable receipt" }, 400: problemContent("Invalid draft action"),
        403: problemContent("Verified active Home Assistant account required"),
        409: { description: "ACCOUNT_CHANGED or REVISION_CONFLICT" }, 413: problemContent("Body exceeds 64 KiB"),
        415: problemContent("Expected JSON"), 422: problemContent("Publication needs an available lane, goal, assignee and labels"),
        503: problemContent("Database writer busy. Retry the same action."),
      },
    },
  },
  "/api/task-inactivity": {
    post: {
      operationId: "taskInactivity",
      tags: ["Tasks"],
      summary: "Preview, manage, or display cues for task inactivity policies",
      description: "Online-only same-origin browser endpoint. On Home Assistant, an active browser account is required and saving requires a fresh administrator check. Home Assistant browser ingress requires HTTPS. A null Area selects the shared default. Days are elapsed days, zero turns the rule off, and minus one lets an Area inherit. A save uses the exact revisions and Area generation or shared Area catalog revision from a preview. The all filter shows ready tasks and deadlines within the next seven elapsed days. Page numbers beyond the result count return the last page, or one when empty.",
      requestBody: { required: true, content: { "application/json": { schema: { oneOf: [
        { type: "object", required: ["action", "areaId", "page", "filter"], additionalProperties: false,
          if: { properties: { areaId: { type: "null" } } },
          then: { properties: { days: { minimum: 0 } } }, properties: {
          action: { const: "preview" }, areaId: inactivityArea,
          page: { type: "integer", minimum: 1, maximum: 100000 }, filter: { enum: ["all", "ready", "upcoming", "stalled"] },
          days: inactivityDays,
        } },
        { type: "object", required: ["action", "areaId", "days", "expectedRevision", "expectedDefaultRevision", "areaGeneration", "expectedAreaCatalogRevision"],
          additionalProperties: false,
          if: { properties: { areaId: { type: "null" } } },
          then: { properties: { days: { minimum: 0 }, areaGeneration: { type: "null" }, expectedAreaCatalogRevision: { type: "string" } } },
          else: { properties: { areaGeneration: { type: "string" }, expectedAreaCatalogRevision: { type: "null" } } },
          properties: {
            action: { const: "save" }, areaId: inactivityArea,
            days: inactivityDays,
            expectedRevision: inactivityRevision,
            expectedDefaultRevision: inactivityRevision,
            areaGeneration: inactivityRevision, expectedAreaCatalogRevision: inactivityCatalogRevision,
          },
        },
        { type: "object", required: ["action", "ids"], additionalProperties: false, properties: {
          action: { const: "board" }, ids: { type: "array", minItems: 1, maxItems: 100,
            items: inactivityId },
        } },
      ] } } } },
      responses: {
        200: jsonContent({ oneOf: [
          inactivityObject({
            areaExists: { const: true }, areaGeneration: inactivityRevision, areaCatalogRevision: inactivityCatalogRevision,
            areas: { type: "array", items: inactivityObject({ id: inactivityId, name: { type: "string" } }) },
            policy: inactivityPolicy, defaultPolicy: inactivityPolicy, hasEffectivePolicy: { type: "boolean" },
            page: { type: "integer", minimum: 1 }, total: { type: "integer", minimum: 0 },
            tasks: { type: "array", maxItems: 25, items: inactivityObject({
              id: inactivityId, title: { type: "string" }, area_id: inactivityId,
              status: { type: "string" }, ticket_number: { type: ["integer", "null"] },
              last_activity: inactivityEpoch, deadline: { ...inactivityEpoch, type: ["integer", "null"] },
              stall_since: { ...inactivityEpoch, type: ["integer", "null"] },
            }) },
            now: inactivityEpoch, canSave: { type: "boolean" },
          }),
          inactivityObject({ policy: inactivityPolicy }),
          inactivityObject({
            now: inactivityEpoch,
            cues: { type: "object", additionalProperties: inactivityEpoch },
            stalled: { type: "object", additionalProperties: inactivityEpoch },
          }),
        ] }, "Policy preview, saved revision, or current cues for requested cards"),
        400: problemContent("Invalid action or scope"), 403: problemContent("Active browser access or administrator role required"),
        404: problemContent("Area unavailable"), 409: problemContent("Scope, revision, or Area generation changed"),
        413: problemContent("Request exceeds its action limit"), 415: problemContent("Expected JSON"),
        503: problemContent("Inactivity data or current administrator verification unavailable"),
      },
    },
  },
  "/api/comment-people": {
    post: {
      operationId: "findCommentPeople",
      tags: ["Tasks"],
      summary: "Find people to mention in a comment",
      description: "Verified same-origin Home Assistant editor only. Send the search term in a JSON body of at most 1 KiB. Returns up to five eligible people and opaque selectors.",
      parameters: [{ in: "header", name: "X-Meitheal-Mention-Context", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: false, required: ["q"], properties: { q: { type: "string", maxLength: 40 } },
      } } } },
      responses: {
        200: { description: "Eligible people" },
        400: problemContent("Invalid search body or URL parameters"),
        403: problemContent("Current editor session required"),
        413: problemContent("Search request exceeds 1 KiB"),
        415: problemContent("Expected JSON"),
      },
    },
  },
  "/api/mention-inbox": {
    post: {
      operationId: "useMentionInbox",
      tags: ["Tasks"],
      summary: "List or mark your comment mentions",
      description: "Verified same-origin Home Assistant inbox only. Send action list with before null or a cursor, or action mark with id and read. Null id marks all read.",
      parameters: [{ in: "header", name: "X-Meitheal-Mention-Context", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Your current inbox page" }, 204: { description: "Read state saved" },
        403: problemContent("Current inbox session required"), 409: problemContent("Session changed") },
    },
  },
  "/api/task-pins": {
    post: {
      operationId: "readTaskPins",
      tags: ["Tasks"],
      summary: "Read your personal pins, check whether you have any, or check one task",
      description: "Requires a verified Home Assistant browser session. Private reads use POST to avoid legacy worker caches. Send at most 1 KiB of JSON.",
      requestBody: { required: true, content: { "application/json": { schema: { oneOf: [
        { type: "object", required: ["action"], additionalProperties: false,
          properties: { action: { const: "list" }, page: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1 } } },
        { type: "object", required: ["action"], additionalProperties: false,
          properties: { action: { const: "presence" } } },
        { type: "object", required: ["action", "task"], additionalProperties: false,
          properties: { action: { const: "detail" }, task: pinTaskIdentifier } },
      ] } } } },
      responses: {
        200: jsonContent({ oneOf: [
          { type: "object", required: ["context", "page", "total", "items"], properties: {
            context: pinContext, page: { type: "integer" }, total: { type: "integer" },
            items: { type: "array", maxItems: 25, items: { type: "object",
              required: ["id", "ticket_key", "title", "status", "deferred_at", "pinned_at"], properties: {
                id: { type: "string" }, ticket_key: { type: ["string", "null"] }, title: { type: "string" },
                status: { type: "string" }, deferred_at: { type: ["integer", "null"] }, pinned_at: { type: "integer" },
              } } },
          } },
          { type: "object", required: ["context", "hasPins"], properties: { context: pinContext, hasPins: { type: "boolean" } } },
          { type: "object", required: ["context", ...Object.keys(pinState)], properties: { context: pinContext, ...pinState } },
        ] }, "Personal results and the account context required for a subsequent HEAD verification"),
        400: problemContent("Invalid pin request"), 401: problemContent("Ingress authentication required"),
        403: problemContent("Verified Home Assistant browser session required"), 404: problemContent("Task not found"),
        413: problemContent("Body exceeds 1 KiB"), 415: problemContent("Expected JSON"),
        429: problemContent("Rate limited"),
      },
    },
    head: {
      operationId: "verifyTaskPinContext",
      tags: ["Tasks"],
      summary: "Recheck the current Home Assistant account context",
      parameters: [pinContextParameter],
      responses: {
        204: { description: "Account context still matches" },
        401: { description: "Ingress authentication required" },
        403: { description: "Verified active Home Assistant account required" },
        409: { description: "Account context changed or is missing" },
        429: { description: "Rate limited" },
      },
    },
    put: {
      operationId: "setTaskPin",
      tags: ["Tasks"],
      summary: "Set the desired personal pin state",
      description: "Requires a verified Home Assistant browser session and the context from a successful private read. Send at most 1 KiB of JSON.",
      parameters: [pinContextParameter],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["task", "pinned"], additionalProperties: false,
        properties: { task: pinTaskIdentifier, pinned: { type: "boolean" } },
      } } } },
      responses: {
        200: jsonContent({ type: "object", required: Object.keys(pinState), properties: pinState }, "Saved pin state"),
        400: problemContent("Invalid pin request"), 401: problemContent("Ingress authentication required"),
        403: problemContent("Verified Home Assistant browser session required"), 404: problemContent("Task not found"),
        409: jsonContent({ type: "object", required: ["error", "errorCode"], properties: {
          error: { type: "string" }, errorCode: { const: "PIN_CONTEXT_CHANGED" },
        } }, "Account context changed or is missing"),
        413: problemContent("Body exceeds 1 KiB"), 415: problemContent("Expected JSON"),
        429: problemContent("Rate limited"),
      },
    },
  },
  "/api/tasks/{id}/work-block-conflicts": {
    post: {
      operationId: "checkTaskWorkBlock",
      security: ingressSession,
      tags: ["Tasks"],
      summary: "Check planned hours against visible tasks and authorized calendars",
      description: "Requires a signed-in Board editor. Returns times without titles. Incomplete coverage does not indicate free time.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: {
          type: "object", required: ["start", "end"], additionalProperties: false,
          properties: { start: { type: "string", format: "date-time" }, end: { type: "string", format: "date-time" } },
        } } },
      },
      responses: {
        200: jsonContent({ type: "object", properties: {
          timezone: { type: "string" }, context: { type: "string" },
          overlaps: { type: "array", items: ref("WorkBlockMatch") },
          allDay: { type: "array", items: ref("WorkBlockMatch") },
          coverage: { type: "object", properties: {
            complete: { type: "boolean" }, localChecked: { type: "boolean" }, configured: { type: ["integer", "null"] },
            checked: { type: "integer" }, failed: { type: "integer" }, skipped: { type: "integer" },
          } },
        } }, "Visible conflicts and calendar coverage"),
        400: problemContent("Invalid interval"), 403: problemContent("Board editor required"),
        404: problemContent("Task unavailable"),
        409: {
          description: "Task, schedule or calendar access changed. Check again before saving.",
          content: {
            "application/json": { schema: workBlockConflict },
            "application/problem+json": { schema: ref("ProblemDetail") },
          },
        },
      },
    },
  },
  "/api/tasks/{id}/deferral": {
    patch: {
      operationId: "setTaskDeferral",
      tags: ["Tasks"],
      summary: "Defer or resume open work",
      description: "Use the task_version and deferral_revision from the current task read. Resuming preserves the underlying workflow status.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: {
          type: "object",
          properties: {
            deferred: { type: "boolean" },
            updated_at: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            deferral_revision: { type: "string", nullable: true, pattern: "^[a-f0-9]{32}$" },
          },
          required: ["deferred", "updated_at", "deferral_revision"],
          additionalProperties: false,
        } } },
      },
      responses: {
        200: jsonContent({
          type: "object",
          properties: {
            id: { type: "string" }, status: { type: "string" }, updated_at: { type: "integer" },
            deferred_at: { type: "integer", nullable: true },
            deferral_revision: { type: "string", nullable: true, pattern: "^[a-f0-9]{32}$" },
          },
          required: ["id", "status", "updated_at", "deferred_at", "deferral_revision"],
        }, "Current deferral state"),
        400: problemContent("Invalid deferral request"),
        404: problemContent("Task not found"),
        409: jsonContent({
          type: "object",
          properties: {
            error: { type: "string" },
            errorCode: { type: "string", enum: ["TASK_VERSION_CONFLICT", "TASK_DEFERRAL_TERMINAL", "TASK_BLOCKED"] },
            server_updated_at: { type: "integer" }, client_updated_at: { type: "integer" },
            server_deferral_revision: { type: "string", nullable: true },
            client_deferral_revision: { type: "string", nullable: true },
            blocked_by: { type: "array", items: {
              type: "object",
              properties: { id: { type: "string" }, title: { type: "string" }, status: { type: "string" }, ticket_key: { type: "string", nullable: true } },
            } },
          },
          required: ["error", "errorCode"],
        }, "The current task conflicts with the requested change"),
        413: problemContent("Deferral request exceeds 1 KiB"),
      },
    },
  },
  "/api/tasks/{id}/comments": {
    get: {
      operationId: "getTaskComments",
      tags: ["Tasks"],
      summary: "List comments on a task",
      description: "Historical comments remain readable with task access. If Home Assistant cannot verify current membership, mention selectors are hidden and can_manage is false.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: jsonContent({ type: "object", required: ["comments"], properties: { comments: arrOf("TaskCommentListItem") } }, "Comments") },
    },
    post: {
      operationId: "addTaskComment",
      tags: ["Tasks"],
      summary: "Add a comment to a task",
      description: "Add a status update or handoff note. Home Assistant comment mentions require a current member, a rendered-account context, and a durable attempt header. Retry with the same text and attempt header for 48 hours under the original account. The JSON body is limited to 32 KiB.",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "X-Meitheal-Comment-Attempt", in: "header", schema: { type: "string" } },
        { name: "X-Meitheal-Mention-Context", in: "header", schema: { type: "string" } },
      ],
      requestBody: commentBody,
      responses: {
        201: jsonContent(ref("TaskComment"), "The comment added by this request"),
        400: err400,
        403: problemContent("An active, nonsystem Home Assistant account or an automation token with task-write permission is required."),
        404: problemContent("Task not found."),
        408: problemContent("The request body did not arrive in time."),
        409: problemContent("The rendered account changed, a selected person is unavailable, or the attempt already used different text."),
        410: problemContent("The comment from the original attempt was deleted."),
        413: problemContent("The request body exceeds 32 KiB."),
        415: problemContent("The request body must be application/json."),
      },
    },
  },
  "/api/tasks/{id}/comments/{commentId}": {
    get: {
      operationId: "getTaskComment",
      tags: ["Tasks"],
      summary: "Get one comment on a task",
      description: "If Home Assistant cannot verify current membership, mention selectors are hidden.",
      parameters: commentResourceParameters,
      responses: {
        200: jsonContent(ref("TaskComment"), "The comment"),
        404: problemContent("Comment not found on this task."),
      },
    },
    patch: {
      operationId: "updateTaskComment",
      tags: ["Tasks"],
      summary: "Edit your comment",
      description: "The same currently active Home Assistant user or automation credential that created the comment may edit it. A display name does not grant ownership. Home Assistant edits containing mentions require the rendered-account context.",
      parameters: [...commentResourceParameters, { name: "X-Meitheal-Mention-Context", in: "header", schema: { type: "string" } }],
      requestBody: commentBody,
      responses: {
        200: jsonContent(ref("TaskComment"), "The updated comment"),
        400: err400,
        403: problemContent("An active, nonsystem Home Assistant account or an automation token with task-write permission is required."),
        404: problemContent("The comment was not found on this task or does not belong to the caller."),
        408: problemContent("The request body did not arrive in time."),
        409: problemContent("The rendered account changed or a selected person is unavailable."),
        413: problemContent("The request body exceeds 32 KiB."),
        415: problemContent("The request body must be application/json."),
      },
    },
    delete: {
      operationId: "deleteTaskComment",
      tags: ["Tasks"],
      summary: "Delete your comment",
      description: "Permanently remove a comment created by the same currently active Home Assistant user or automation credential.",
      parameters: commentResourceParameters,
      responses: {
        204: { description: "Comment deleted" },
        403: problemContent("An active, nonsystem Home Assistant account or an automation token with task-write permission is required."),
        404: problemContent("The comment was not found on this task or does not belong to the caller."),
        408: problemContent("A keyed request body did not arrive in time."),
      },
    },
  },
  "/api/tasks/{id}/reactions": taskReactionPaths.collection,
  "/api/tasks/{id}/reactions/{reactionId}": taskReactionPaths.item,
  "/api/tasks/{id}/comments/{commentId}/reactions": commentReactionPaths.collection,
  "/api/tasks/{id}/comments/{commentId}/reactions/{reactionId}": commentReactionPaths.item,
  "/api/tasks/reaction-counts": {
    get: {
      operationId: "getTaskReactionCounts",
      tags: ["Tasks"],
      summary: "Count card reactions for a batch of tasks",
      description: "Returns positive counts keyed by task ID. Comment reactions are excluded. Home Assistant ingress requires current membership. Automation tokens need tasks:read.",
      security: reactionSecurity,
      parameters: [{ name: "ids", in: "query", required: true,
        schema: { type: "string", maxLength: 12899 }, description: "1 to 100 comma-separated task IDs." }],
      responses: { 200: jsonContent(ref("TaskReactionCounts"), "Positive card reaction counts"), 400: err400, ...reactionResponseErrors },
    },
  },
  "/api/tasks/{id}/links": {
    get: { operationId: "getTaskLinks", tags: ["Tasks"], summary: "Get linked tasks", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Links" } } },
    post: {
      operationId: "linkTask",
      tags: ["Tasks"],
      summary: "Link two tasks",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Source task ID or ticket key" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["target_task_id", "link_type"],
              properties: {
                target_task_id: { type: "string", format: "uuid", description: "Target task UUID" },
                link_type: { type: "string", enum: ["related_to", "blocked_by", "blocks", "duplicates", "duplicated_by"], description: "Relationship type" },
              },
            },
          },
        },
      },
      responses: { 200: { description: "Link already exists" }, 201: { description: "Linked" }, 400: err400, 403: { description: "Forbidden" }, 404: { description: "Not found" } },
    },
    delete: {
      operationId: "unlinkTask",
      tags: ["Tasks"],
      summary: "Remove a task link",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" }, description: "Task ID or ticket key" },
        { name: "link_id", in: "query", required: true, schema: { type: "string" }, description: "Link UUID to remove" },
      ],
      responses: { 200: { description: "Unlinked" }, 400: err400, 403: { description: "Forbidden" }, 404: { description: "Not found" } },
    },
  },
  "/api/tasks/{id}/activity": {
    get: { operationId: "getTaskActivity", tags: ["Tasks"], summary: "Get task activity timeline", description: "Returns the audit trail for a specific task — useful for understanding what changed and when.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Activity log" } } },
  },
  "/api/tasks/{id}/timeline": {
    get: { operationId: "getTaskTimeline", tags: ["Tasks"], summary: "Get task timeline entries", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Timeline" } } },
  },
  "/api/tasks/{id}/time": {
    get: { operationId: "getTaskTimeEntries", tags: ["Tasks"], summary: "Get time tracking entries", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Time entries" } } },
    post: { operationId: "addTaskTimeEntry", tags: ["Tasks"], summary: "Start or stop a time tracking entry on a task", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { action: { type: "string", enum: ["start", "stop"], default: "start" } } } } } }, responses: { 200: { description: "Time entry started or stopped" }, 400: { description: "Invalid action" }, 403: { description: "Task not assigned to caller" }, 404: { description: "Task not found" } } },
  },
  "/api/tasks/{id}/duplicate": {
    post: { operationId: "duplicateTask", tags: ["Tasks"], summary: "Duplicate a task", description: "Creates a copy of the task with a new ID. Useful for creating recurring instances or templates.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 201: jsonContent(ref("Task"), "Duplicated task") } },
  },

  // ── Search ──
  "/api/search": {
    get: {
      operationId: "searchMeitheal",
      tags: ["Search"],
      summary: "Universal search across tasks, views, settings, and actions",
      description: "The primary search endpoint for all Meitheal content. Supports scoped search (tasks, views, settings, actions), field selection, and sorting. Use scope=tasks for task-specific searches, or scope=all for universal discovery.",
      parameters: [
        { name: "q", in: "query", schema: { type: "string" }, description: "Search text. Omit for recent tasks." },
        { name: "scope", in: "query", schema: { type: "string", enum: ["all", "tasks", "board_tasks", "views", "settings", "actions"], default: "all" }, description: "board_tasks searches open task titles and identifiers on the current Board only. It uses relevance and ignores other filters except limit." },
        { name: "limit", in: "query", schema: { type: "integer", default: 8, minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, description: "Positive decimal integer. The effective per-section limit is capped at 12." },
        { name: "sort", in: "query", schema: { type: "string", enum: ["relevance", "updated"], default: "relevance" } },
        { name: "include_completed", in: "query", schema: { type: "boolean" } },
        { name: "include_archived", in: "query", schema: { type: "boolean" } },
        { name: "status", in: "query", schema: { type: "string" }, description: "Filter by status (backlog, pending, active, complete, todo, in_progress, done). Direct /api/search callers must also set include_completed=true to include done or complete tasks." },
        { name: "assigned_to", in: "query", schema: { type: "string" } },
        { name: "priority", in: "query", schema: { type: "integer" } },
        { name: "task_kind", in: "query", schema: { type: "string", enum: ["standard_action", "shopping_item", "checklist", "routine_instance", "calendar_event", "quick_capture"] }, description: "Filter tasks by behavioral kind." },
        { name: "task_fields", in: "query", schema: { type: "string" }, description: "Comma-separated: id,title,description,labels,custom_fields,comments" },
      ],
      responses: {
        200: jsonContent(ref("SearchResult"), "Search results"), 400: err400,
        401: problemContent("Ingress or API credential required"),
        403: problemContent("Agent token lacks search:read"),
        429: problemContent("Rate limit exceeded"), 500: err500,
      },
    },
  },

  // ── Areas ──
  "/api/areas": {
    get: { operationId: "listAreas", tags: ["Hierarchy"], summary: "List all areas", description: "Areas organize work by responsibility. Goals and projects can be linked to an area.", responses: { 200: jsonContent(arrOf("Area"), "Areas") } },
    post: { operationId: "createArea", tags: ["Hierarchy"], summary: "Create an area", requestBody: { content: { "application/json": { schema: ref("Area") } } }, responses: { 201: jsonContent(ref("Area"), "Created") } },
  },
  "/api/areas/{id}": {
    get: { operationId: "getArea", tags: ["Hierarchy"], summary: "Get area details", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonContent(ref("Area"), "Area") } },
    put: { operationId: "updateArea", tags: ["Hierarchy"], summary: "Update an area", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: ref("Area") } } }, responses: { 200: jsonContent(ref("Area"), "Updated") } },
    delete: { operationId: "deleteArea", tags: ["Hierarchy"], summary: "Delete an area", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } },
  },

  // ── Goals ──
  "/api/goals": {
    head: {
      operationId: "checkSharedGoalProjection", tags: ["Hierarchy"], summary: "Verify the current viewer's shared Goal projection",
      parameters: [
        { name: "X-Meitheal-Goal-Projection", in: "header", required: true, schema: { type: "string" } },
        { name: "area_id", in: "query", schema: { type: "string" } },
        { name: "project_id", in: "query", schema: { type: "string" } },
      ],
      responses: { 204: { description: "Current shared Goal projection matches" }, 409: { description: "Refresh Goals" }, 503: { description: "Cannot verify projection" } },
    },
    get: {
      operationId: "listGoals",
      tags: ["Hierarchy"],
      summary: "List goals",
      description: "List goals across all Areas, or filter by association. An Area can include shared goals with progress based on Projects the viewer can read.",
      parameters: [
        { name: "area_id", in: "query", schema: { type: "string" }, description: "Goals linked to this Area directly or through one of its projects." },
        { name: "project_id", in: "query", schema: { type: "string" }, description: "The goal linked to this project." },
        { name: "status", in: "query", schema: { type: "string", enum: ["active", "completed", "archived", "shared"] } },
        { name: "projection", in: "query", schema: { type: "string", enum: ["household"] }, description: "Select Household Goals for the legacy task editor." },
      ],
      responses: { 200: jsonContent({ type: "object", required: ["goals"], properties: {
        goals: { type: "array", items: { anyOf: [ref("Goal"), ref("SharedGoal"), ref("NamedBoardGoal")] } },
      } }, "Goals") },
    },
    post: { operationId: "createGoal", tags: ["Hierarchy"], summary: "Create a goal", requestBody: { content: { "application/json": { schema: ref("Goal") } } }, responses: { 201: jsonContent(ref("Goal"), "Created") } },
  },
  "/api/goals/{id}": {
    get: { operationId: "getGoal", tags: ["Hierarchy"], summary: "Get goal details", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonContent({ anyOf: [ref("Goal"), ref("SharedGoal"), ref("NamedBoardGoal")] }, "Goal") } },
    put: { operationId: "updateGoal", tags: ["Hierarchy"], summary: "Update a goal, including progress metrics", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: ref("Goal") } } }, responses: { 200: jsonContent(ref("Goal"), "Updated") } },
    delete: { operationId: "deleteGoal", tags: ["Hierarchy"], summary: "Delete a goal", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } },
  },

  // ── Projects ──
  "/api/projects": {
    get: {
      operationId: "listProjects",
      tags: ["Hierarchy"],
      summary: "List all projects",
      description: "Projects are containers for tasks within an area. They can be linked to goals for progress tracking.",
      parameters: [
        { name: "goal_id", in: "query", schema: { type: "string" } },
        { name: "area_id", in: "query", schema: { type: "string" }, description: "Use the project's explicit Area, then its linked goal's Area when no explicit Area is set." },
        { name: "status", in: "query", schema: { type: "string", enum: ["active", "completed", "paused", "archived"] } },
      ],
      responses: { 200: jsonContent({ type: "object", required: ["projects"], properties: { projects: arrOf("Project") } }, "Projects") },
    },
    post: {
      operationId: "createProject",
      tags: ["Hierarchy"],
      summary: "Create a project",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["title"],
              properties: {
                title: { type: "string", minLength: 1, maxLength: 200 },
                description: { type: "string", maxLength: 2000, nullable: true },
                area_id: { type: "string", nullable: true },
                goal_id: { type: "string", nullable: true },
                status: { type: "string", enum: ["active", "completed", "paused", "archived"], default: "active" },
                icon: { type: "string", maxLength: 10 },
                color: { type: "string" },
              },
            },
          },
        },
      },
      responses: { 201: jsonContent(ref("Project"), "Created"), 400: { description: "Invalid title" }, 429: { description: "Project limit reached" } },
    },
  },
  "/api/projects/{id}": {
    get: { operationId: "getProject", tags: ["Hierarchy"], summary: "Get project details", parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "task_counts", in: "query", schema: { type: "string", enum: ["1"] }, description: "Include full-project active, total and completed task counts." },
    ], responses: { 200: jsonContent(ref("Project"), "Project"), 404: { description: "Project not found" } } },
    put: {
      operationId: "updateProject",
      tags: ["Hierarchy"],
      summary: "Update a project",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                title: { type: "string", minLength: 1, maxLength: 200 },
                description: { type: "string", maxLength: 2000, nullable: true },
                area_id: { type: "string", nullable: true },
                goal_id: { type: "string", nullable: true },
                status: { type: "string", enum: ["active", "completed", "paused", "archived"] },
                icon: { type: "string", maxLength: 10 },
                color: { type: "string" },
                position: { type: "integer" },
              },
            },
          },
        },
      },
      responses: { 200: jsonContent(ref("Project"), "Updated"), 400: { description: "Invalid title" }, 404: { description: "Project not found or no changes" } },
    },
    delete: { operationId: "deleteProject", tags: ["Hierarchy"], summary: "Delete a project", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" }, 403: { description: "Cannot delete the default project" }, 404: { description: "Project not found" } } },
  },

  // ── Pillars ──
  "/api/pillars": {
    head: {
      operationId: "checkPersonalPillarSession", tags: ["Pillars"], summary: "Verify the current Personal Pillar viewer",
      parameters: [{ name: "X-Meitheal-Pillar-Session", in: "header", schema: { type: "string" } }],
      responses: { 200: { description: "Service available" }, 204: { description: "The Personal viewer still matches" }, 403: { description: "The viewer changed or verification is unavailable" } },
    },
    get: {
      operationId: "listPillars", tags: ["Pillars"], summary: "List visible Pillars",
      description: "Returns Household Pillars by default. Personal Pillars are opt-in for the verified current Home Assistant user.",
      parameters: [
        { name: "include_inactive", in: "query", schema: { type: "boolean" } },
        { name: "include_personal", in: "query", schema: { type: "boolean" } },
      ],
      responses: { 200: jsonContent({
        type: "object", properties: { pillars: arrOf("Pillar") }, required: ["pillars"],
      }, "Pillars in the requested audience"), 403: { description: "A current Home Assistant user is required for Personal Pillars" } },
    },
    post: {
      operationId: "createPillar", tags: ["Pillars"], summary: "Create a Pillar",
      requestBody: { content: { "application/json": { schema: { type: "object", properties: {
        name: { type: "string", maxLength: 100 },
        manifesto: { type: ["string", "null"] },
        icon: { type: ["string", "null"] },
        colorHex: { type: ["string", "null"] },
        weight: { type: "number", minimum: 1, maximum: 10 },
        audience: { type: "string", enum: ["household", "personal"], default: "household" },
        audienceProof: { type: "string", description: "Required for Personal creation. Issued to the current Home Assistant user in the Progress form." },
      }, required: ["name"] } } } },
      responses: { 201: jsonContent({
        type: "object", properties: { pillar: ref("Pillar"), warning: { type: "string" } }, required: ["pillar"],
      }, "Pillar created"), 409: { description: "Refresh Progress to confirm the current account" } },
    },
  },
  "/api/pillars/{id}": {
    get: { operationId: "getPillar", tags: ["Pillars"], summary: "Get pillar details", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: jsonContent({ type: "object", properties: { pillar: ref("Pillar") }, required: ["pillar"] }, "Pillar") } },
    patch: {
      operationId: "updatePillar", tags: ["Pillars"], summary: "Update a Pillar", description: "Its audience and owner are immutable.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { content: { "application/json": { schema: { type: "object", properties: {
        name: { type: "string", maxLength: 100 },
        manifesto: { type: ["string", "null"] },
        icon: { type: "string" },
        colorHex: { type: "string" },
        weight: { type: "number", minimum: 1, maximum: 10 },
        position: { type: "number" },
        isActive: { type: "boolean" },
      } } } } },
      responses: { 200: { description: "Pillar updated" }, 404: { description: "Pillar unavailable" } },
    },
    delete: { operationId: "deletePillar", tags: ["Pillars"], summary: "Delete a pillar", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } },
  },
  "/api/pillars/{id}/principles": {
    get: { operationId: "listPillarPrinciples", tags: ["Pillars"], summary: "List principles for a pillar", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Principles" } } },
    post: { operationId: "addPillarPrinciple", tags: ["Pillars"], summary: "Add a principle to a pillar", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } } } } } }, responses: { 201: { description: "Added" } } },
  },
  "/api/pillars/{id}/associations": {
    get: { operationId: "listPillarAssociations", tags: ["Pillars"], summary: "List goals/habits associated with a pillar", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Associations" } } },
    post: { operationId: "addPillarAssociation", tags: ["Pillars"], summary: "Associate a goal or habit with a pillar", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { entity_type: { type: "string", enum: ["goal", "habit"] }, entity_id: { type: "string" } } } } } }, responses: { 201: { description: "Associated" } } },
  },

  // ── Labels ──
  "/api/labels": {
    get: { operationId: "listLabels", tags: ["Labels"], summary: "List all labels", responses: { 200: jsonContent(arrOf("Label"), "Labels") } },
    post: { operationId: "createLabel", tags: ["Labels"], summary: "Create a label", requestBody: { content: { "application/json": { schema: ref("Label") } } }, responses: { 201: jsonContent(ref("Label"), "Created") } },
  },
  "/api/labels/cleanup": {
    post: {
      operationId: "useLabelCleanup", tags: ["Labels"], summary: "Review and remove selected unused label definitions",
      description: "Online-only same-origin administrator browser action. Home Assistant requires a fresh administrator check. Preview includes at most 25 definitions unused across all task states, legacy links, saved drafts and templates. Remove rechecks every selected revision and current usage in one transaction. A blocked or stale result deletes nothing. The 8 KiB request body contains filters and selections. Responses are private and no-store.",
      requestBody: { required: true, content: { "application/json": { schema: { oneOf: [
        { type: "object", additionalProperties: false, required: ["action", "afterId"], properties: {
          action: { const: "preview" }, afterId: { type: ["integer", "null"], minimum: 1, maximum: 9007199254740991 },
        } },
        { type: "object", additionalProperties: false, required: ["action", "labels"], properties: {
          action: { const: "remove" }, labels: { type: "array", minItems: 1, maxItems: 25, uniqueItems: true,
            items: { type: "object", additionalProperties: false, required: ["id", "revision"], properties: {
              id: { type: "integer", minimum: 1, maximum: 9007199254740991 }, revision: { type: "string", pattern: "^[a-f0-9]{64}$" },
            } },
          },
        } },
      ] } } } },
      responses: {
        200: jsonContent({ oneOf: [
          { type: "object", required: ["ok", "labels", "nextAfter"], properties: {
            ok: { const: true }, nextAfter: { type: ["integer", "null"] }, labels: { type: "array", maxItems: 25,
              items: { type: "object", required: ["id", "title", "hexColor", "revision"], properties: {
                id: { type: "integer" }, title: { type: "string" }, hexColor: { type: "string", pattern: "^#[a-fA-F0-9]{6}$" },
                revision: { type: "string", pattern: "^[a-f0-9]{64}$" },
              } },
            },
          } },
          { type: "object", required: ["ok", "removed"], properties: { ok: { const: true },
            removed: { type: "array", minItems: 1, maxItems: 25, items: { type: "integer" } },
          } },
        ] }),
        400: labelCleanupError("Invalid cleanup action or query parameters", ["invalid"]),
        401: labelCleanupError("Authenticated browser session required", ["denied"]),
        403: labelCleanupError("Current administrator browser required", ["denied"]),
        404: labelCleanupError("Noncanonical path alias rejected without redirect", ["invalid"]),
        405: { ...labelCleanupError("POST required", ["method"]), headers: { Allow: { schema: { type: "string", const: "POST" } } } },
        409: labelCleanupError("No selected definition was removed", ["stale", "blocked"]),
        413: labelCleanupError("Body exceeds 8 KiB", ["tooLarge"]), 415: labelCleanupError("Expected JSON", ["media"]),
        429: { ...labelCleanupError("Rate limited; retry after the indicated delay", ["busy"]),
          headers: { "Retry-After": { schema: { type: "string" } } } },
        499: labelCleanupError("Request cancelled", ["cancelled"]),
        503: labelCleanupError("Administrator verification, body read or storage unavailable", ["unavailable"]),
      },
    },
  },
  "/api/labels/{id}": {
    put: {
      operationId: "updateLabel", tags: ["Labels"], summary: "Update a shared label and its current references atomically",
      description: "Requires fresh Home Assistant administrator verification, or the existing local standalone operator boundary. Agent tokens are denied and this operation is excluded from MCP discovery. Renaming rewrites current task, saved-draft and template selections in one writer transaction. Ambiguous equivalent definitions or malformed selections commit nothing. Color-only edits do not scan private selections. Body limit is 4 KiB with a five-second read bound. Responses are private and no-store. Existing middleware authentication, CSRF and rate limits still apply.",
      parameters: labelMutationId,
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: false, minProperties: 1,
        properties: { title: { type: "string", description: "HTML is stripped, then the title is trimmed and validated as 1–100 UTF-16 code units with well-formed Unicode. The complete UTF-8 request must fit within 4 KiB." },
          hex_color: { type: "string", pattern: "^#?[a-fA-F0-9]{6}$" } },
      } } } },
      responses: { ...labelMutationErrors, 200: { ...jsonContent({ type: "object", required: ["id", "title", "hex_color"], properties: {
        id: { type: "integer", minimum: 1 }, title: { type: "string" }, hex_color: { type: "string", pattern: "^#[a-fA-F0-9]{6}$" },
      } }, "Committed label"), headers: { "Cache-Control": { schema: { type: "string", const: "private, no-store" } } } } },
    },
    delete: {
      operationId: "deleteLabel", tags: ["Labels"], summary: "Delete a shared label and its current references atomically",
      description: "Requires a current HA administrator or local standalone operator; agent tokens are denied and MCP excludes this operation. Send no body. The final equivalent definition removes matching current task, draft and template selections; deleting one duplicate retains their shared name references. The selected ID's legacy junctions and definition are removed in the same writer transaction. Private no-store responses contain no draft/template bodies. Middleware authentication, CSRF and rate limits still apply.",
      parameters: labelMutationId,
      responses: { ...labelDeletionErrors, 200: { ...jsonContent({ type: "object", required: ["ok", "deleted"], properties: {
        ok: { const: true }, deleted: { type: "integer", minimum: 1 },
      } }, "Committed deletion"), headers: { "Cache-Control": { schema: { type: "string", const: "private, no-store" } } } } },
    },
  },

  // ── Habits ──
  "/api/habits": {
    get: {
      operationId: "listHabits",
      tags: ["Habits"],
      summary: "List routine templates and streaks",
      parameters: [
        { name: "area_id", in: "query", schema: { type: "string" }, description: "List Routines in an existing Area, or use default for unassigned Routines." },
        { name: "project_id", in: "query", schema: { type: "string" }, description: "Filter Routines by Project ID." },
      ],
      responses: {
        200: jsonContent({
          type: "object",
          required: ["habits"],
          properties: {
            habits: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "name", "cadence"],
                properties: {
                  id: { type: "string" },
                  name: { type: "string" },
                  icon: { type: "string" },
                  cadence: { type: "string", description: "daily, weekly, or RFC 5545 RRULE" },
                  position: { type: "integer" },
                  template_json: { type: "string" },
                  boardId: { type: ["string", "null"] },
                  projectActive: { type: "boolean" },
                  todayCompleted: { type: "boolean" },
                  todayTaskId: { type: ["string", "null"] },
                  lastCompletedDate: { type: ["string", "null"] },
                  currentStreak: { type: "integer" },
                  longestStreak: { type: "integer" },
                  totalCompletions: { type: "integer" },
                  checklists: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["text", "done"],
                      properties: {
                        text: { type: "string" },
                        done: { type: "boolean" },
                      },
                    },
                  },
                },
              },
            },
          },
        }, "Routines list"),
      },
    },
    post: {
      operationId: "createHabit", tags: ["Habits"], summary: "Manage a Routine",
      description: "Create with a name and optional area_id or project_id. Send templateId for complete, update, or delete.",
      requestBody: { content: { "application/json": { schema: { type: "object", properties: {
        action: { type: "string", enum: ["create", "complete", "update", "delete"], default: "create" },
        templateId: { type: "string" },
        habitId: { type: "string", description: "Legacy template identifier for complete and delete." },
        name: { type: "string", maxLength: 100 },
        area_id: { type: "string", description: "Area for new work. Use default for unassigned work." },
        project_id: { type: ["string", "null"], description: "Project for new work." },
        cadence: { type: "string", enum: ["daily", "weekly"] },
        frequency: { type: "string", enum: ["daily", "weekly"], description: "Legacy alias for cadence." },
        icon: { type: "string" },
        description: { type: "string" },
        priority: { type: "number", minimum: 1, maximum: 5, description: "Default priority 1-5 (clamped by server)." },
        checklists: { type: "array", items: { type: "object", properties: {
          text: { type: "string" }, done: { type: "boolean" },
        }, required: ["text"] } },
        templateJson: { type: "object", additionalProperties: true, description: "Template fields to update, including area_id and project_id." },
      } } } } },
      responses: { 200: { description: "Routine action succeeded" }, 201: { description: "Created" } },
    },
  },

  // ── Settings ──
  "/api/ha/areas": {
    head: {
      operationId: "verifyHomeAssistantAreaContext", tags: ["Home Assistant"], summary: "Revalidate task location field access",
      responses: { 204: { description: "Field access proof in the response header" }, 404: { description: "Field unavailable for this account" } },
    },
    get: {
      operationId: "getHomeAssistantAreaChoices", tags: ["Home Assistant"],
      summary: "List optional Home Assistant Area choices for an eligible signed-in household user",
      responses: {
        200: jsonContent({ type: "object", required: ["areas"], properties: {
          areas: { type: "array", items: { type: "object", required: ["id", "name"], properties: {
            id: { type: "string" }, name: { type: "string" },
          } } },
        } }),
        404: { description: "Field unavailable for this account" },
        503: { description: "Home Assistant area registry unavailable" },
      },
    },
  },
  "/api/organization-features": {
    head: {
      operationId: "verifyOrganizationFeatureAdministration", tags: ["Settings"], summary: "Revalidate the current administrator session",
      responses: { 204: { description: "Administrator proof in the response header" }, 403: { description: "Current administrator required" } },
    },
    get: {
      operationId: "getOrganizationFeatureAvailability", tags: ["Settings"], summary: "Read organization feature audiences and eligible people",
      responses: { 200: { description: "Audience and verified Home Assistant roster" }, 403: { description: "Current administrator required" } },
    },
    put: {
      operationId: "saveOrganizationFeatureAvailability", tags: ["Settings"], summary: "Set who can use an organization feature",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["feature", "audience", "users", "revision"],
        properties: {
          feature: { enum: ["organizer", "groups", "projects", "planning", "goals", "routines", "pillars", "principles", "achievements", "home_assistant_area"] }, audience: { enum: ["everyone", "selected", "nobody"] },
          users: { type: "array", items: { type: "string" } }, revision: { type: ["string", "null"] },
        },
      } } } },
      responses: { 204: { description: "Saved" }, 403: { description: "Current administrator required" }, 409: { description: "Settings changed" } },
    },
  },
  "/api/tasks/{id}/home-assistant-area": {
    get: {
      operationId: "getHouseholdTaskHomeAssistantArea", tags: ["Tasks"], summary: "Read a visible task's optional Home Assistant Area and version",
      responses: { 200: { description: "Optional area registry ID, current task version and private location revision" }, 404: { description: "Task or field unavailable" } },
    },
    put: {
      operationId: "setHouseholdTaskHomeAssistantArea", tags: ["Tasks"], summary: "Set or clear a task's Home Assistant Area with its current version",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["version", "locationRevision", "home_assistant_area_id"],
        properties: { version: { type: "integer" }, locationRevision: { type: "integer" }, home_assistant_area_id: { type: ["string", "null"] } },
      } } } },
      responses: { 200: { description: "Saved with a new location revision" }, 404: { description: "Task or field unavailable" }, 409: { description: "Task changed" } },
    },
  },
  "/api/boards/{id}/tickets/{ticket}/home-assistant-area": {
    get: {
      operationId: "getNamedBoardTaskHomeAssistantArea", tags: ["Tasks"], summary: "Read a visible task's optional Home Assistant Area and version",
      responses: { 200: { description: "Optional area registry ID, current task version and private location revision" }, 404: { description: "Task or field unavailable" } },
    },
    put: {
      operationId: "setNamedBoardTaskHomeAssistantArea", tags: ["Tasks"], summary: "Set or clear a task's Home Assistant Area with its current version",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["version", "locationRevision", "home_assistant_area_id"],
        properties: { version: { type: "integer" }, locationRevision: { type: "integer" }, home_assistant_area_id: { type: ["string", "null"] } },
      } } } },
      responses: { 200: { description: "Saved with a new location revision" }, 404: { description: "Task or field unavailable" }, 409: { description: "Task changed" } },
    },
  },
  "/api/organization-labels": {
    get: {
      operationId: "getPersonalOrganizationLabels", tags: ["Settings"], summary: "Read personal labels for the current Home Assistant account and language",
      responses: { 200: { description: "Visible label forms, revision, terms and form proof" }, 403: { description: "Verified Home Assistant account required" } },
    },
    head: {
      operationId: "verifyPersonalOrganizationLabels", tags: ["Settings"], summary: "Revalidate the current personalized page context",
      responses: { 204: { description: "Current render proof in the response header" }, 403: { description: "Verified Home Assistant account required" } },
    },
    put: {
      operationId: "savePersonalOrganizationLabels", tags: ["Settings"], summary: "Save visible personal labels for the active display language",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["proof", "revision", "terms", "forms"],
        properties: {
          proof: { type: "string" }, revision: { type: "string" },
          terms: { type: "array", items: { type: "string" } },
          forms: { type: "object", additionalProperties: { type: "array", items: { type: "string", maxLength: 40 } } },
        },
      } } } },
      responses: { 204: { description: "Saved" }, 400: { description: "Invalid label forms" },
        403: { description: "Verified Home Assistant account required" },
        409: { description: "Previously saved labels or available features changed" },
        412: { description: "Account or language changed" } },
    },
  },
  "/api/settings": {
    get: {
      operationId: "getSettings", tags: ["Settings"], summary: "Read application settings",
      description: "Without key, returns a flat settings map. An administrator's map includes the read-only ai-handoff-editable flag. With key, returns a single { key, value } object; secret settings also include configured. System settings require administrator access and credential values are masked. Use key=ai-provider&handoff=1 for the saved provider and permitted destination in one snapshot. This view requires current Home Assistant household access or a local standalone operator. Members can read a custom URL after a current administrator explicitly shares that exact URL. Agent credentials cannot use the handoff view.",
      parameters: [
        { name: "key", in: "query", required: false, description: "Read one setting instead of the settings map", schema: { type: "string", minLength: 1 } },
        { name: "handoff", in: "query", required: false, description: "Request the current AI handoff snapshot with key=ai-provider", schema: { type: "string", const: "1" } },
      ],
      responses: {
        200: jsonContent({ anyOf: [
          { type: "object", additionalProperties: true, description: "Flat settings map when key is absent" },
          { type: "object", required: ["key", "value"], properties: { key: { type: "string" }, value: {}, configured: { type: "boolean", description: "Present for masked credential settings" } }, additionalProperties: false, description: "Single setting when key is supplied; value is null when unset" },
          { type: "object", required: ["key", "value", "canUseAssist"], properties: {
            key: { const: "ai-provider" }, value: { enum: [null, "chatgpt", "claude", "gemini", "ollama", "ha_llm", "custom"] },
            url: { type: "string", format: "uri", description: "Permitted HTTP(S) custom or Ollama destination" },
            urlProblem: { const: "invalid", description: "A current administrator can still use Assist when the secondary URL is invalid" },
            canUseAssist: { type: "boolean", description: "Current administrator or local standalone operator can use App-managed Assist" },
          }, additionalProperties: false, description: "AI handoff snapshot" },
        ] }, "Settings map or single setting"),
        403: { description: "Current access or explicit custom URL review required" },
        409: { description: "Saved AI provider or URL is invalid" },
        503: { description: "Home Assistant could not verify current access" },
      },
    },
    put: {
      operationId: "updateSettings", tags: ["Settings"], summary: "Update a setting",
      description: "Send a key and value. System settings and activating Custom mode require administrator access. With custom_theme_css, send name to save the CSS, filename and mode together. Send both strings empty to remove the theme. For a Settings editor save of ai-provider, include the previously saved provider, URL and sharing state. Custom and Ollama additionally require the new destination and sharing choice, which commit together with the provider. A legacy ai-custom-url write revokes approval if it changes the destination. Read ai-custom-url-approved as an administrator to inspect the approval; set it through the grouped save.",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["key"],
        properties: {
          key: { type: "string" }, value: {}, name: { type: "string", maxLength: 255 },
          custom_url: { type: "string", format: "uri" }, share_custom_url: { type: "boolean" },
          previous_provider: { type: ["string", "null"] }, previous_custom_url: { type: ["string", "null"] },
          previously_shared: { type: "boolean" },
        },
      } } } },
      responses: {
        200: { description: "Updated" }, 400: { description: "Invalid setting or AI handoff input" },
        403: { description: "Administrator required" }, 409: { description: "Saved AI provider, URL or sharing choice changed" },
        503: { description: "Home Assistant could not verify current access" },
      },
    },
  },

  // ── Custom Fields (Board-scoped) ──
  "/api/custom-fields": {
    get: { operationId: "listCustomFields", tags: ["Tasks"], summary: "List custom field definitions for the current board", responses: { 200: { description: "Board custom field definitions" } } },
    put: {
      operationId: "updateCustomFields", tags: ["Tasks"], summary: "Replace custom field definitions for the current board",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["fields"], properties: {
          fields: { type: "array", maxItems: 40, items: { type: "object", required: ["name", "type"], properties: {
            name: { type: "string", minLength: 1, maxLength: 60 },
            type: { type: "string", enum: ["text", "number", "url", "select", "date", "checkbox"] },
            options: { type: "array", maxItems: 30, items: { type: "string", minLength: 1, maxLength: 60 } },
          } } },
        },
      } } } },
      responses: { 200: { description: "Updated board custom field definitions" }, 400: err400 },
    },
  },

  // ── Lanes (Kanban) ──
  "/api/lanes": {
    get: { operationId: "listLanes", tags: ["Views"], summary: "List kanban board lanes", responses: { 200: { description: "Lanes" } } },
    post: {
      operationId: "createLane", tags: ["Views"], summary: "Create a kanban lane",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["label"], properties: {
          label: { type: "string", minLength: 1, maxLength: 50 },
          key: { type: "string" },
          icon: { type: "string" },
          color: { type: ["string", "null"], pattern: "^#[0-9a-fA-F]{6}$" },
          wip_limit: { type: "integer", minimum: 0 },
          position: { type: "integer", minimum: 0 },
          includes: { type: "array", items: { type: "string", pattern: "^[a-z0-9_]{1,50}$" } },
        },
      } } } },
      responses: { 201: { description: "Created" }, 400: err400, 409: { description: "Lane key already exists" } },
    },
    put: {
      operationId: "reorderLanes", tags: ["Views"], summary: "Reorder kanban board lanes",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["ordered_ids"], properties: { ordered_ids: { type: "array", minItems: 1, items: { type: "string" } } },
      } } } },
      responses: { 200: { description: "Reordered" }, 400: err400, 409: { description: "Lanes changed concurrently" } },
    },
  },
  "/api/lanes/{id}": {
    put: {
      operationId: "updateLane", tags: ["Views"], summary: "Update a kanban lane",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", properties: {
          label: { type: "string", minLength: 1, maxLength: 50 },
          icon: { type: "string" },
          color: { type: ["string", "null"] },
          wip_limit: { type: "integer", minimum: 0 },
          position: { type: "integer", minimum: 0 },
          includes: { oneOf: [{ type: "array", items: { type: "string", pattern: "^[a-z0-9_]{1,50}$" } }, { type: "string" }] },
        },
      } } } },
      responses: { 200: { description: "Updated" }, 400: err400, 403: { description: "Cannot change protected fields on built-in lanes" }, 404: { description: "Lane not found" } },
    },
    delete: {
      operationId: "deleteLane", tags: ["Views"], summary: "Delete a kanban lane",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: false, content: { "application/json": { schema: {
        type: "object", properties: { target_lane_id: { type: "string" } },
      } } } },
      responses: { 200: { description: "Deleted" }, 400: err400, 403: { description: "Cannot delete built-in lane" }, 404: { description: "Lane or target lane not found" }, 409: { description: "Lane is referenced by an active board intake" } },
    },
  },

  // ── Saved Filters ──
  "/api/saved-filters": {
    get: { operationId: "listSavedFilters", tags: ["Views"], summary: "List saved filter presets", responses: { 200: { description: "Saved filters" } } },
    post: {
      operationId: "createSavedFilter", tags: ["Views"], summary: "Create a saved filter",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["name"], additionalProperties: true, properties: {
          name: { type: "string", description: "Must contain 1–100 characters after trimming." },
          icon: { type: ["string", "null"], description: "Null or omission uses the default icon." },
          query_json: { type: ["object", "null"], properties: {
            createdFrom: { type: "string", description: "Inclusive lower creation date, YYYY-MM-DD. Empty omits the bound." },
            createdThrough: { type: "string", description: "Inclusive upper creation date, YYYY-MM-DD. Empty omits the bound." },
          } },
        },
      } } } },
      responses: {
        201: jsonContent({
          type: "object", required: ["id", "name", "position"], properties: {
            id: { type: "string" }, name: { type: "string" }, position: { type: "integer" },
          },
        }, "Created"),
        400: { description: "Invalid name, icon, query object or creation date range" },
      },
    },
    put: { operationId: "updateSavedFilter", tags: ["Views"], summary: "Update a saved filter", responses: { 200: { description: "Updated" } } },
    delete: { operationId: "deleteSavedFilter", tags: ["Views"], summary: "Delete a saved filter", responses: { 200: { description: "Deleted" } } },
  },

  // ── Templates ──
  "/api/templates": {
    get: { operationId: "listTemplates", tags: ["Tasks"], summary: "List task templates", responses: { 200: { description: "Templates" } } },
    post: { operationId: "createTemplate", tags: ["Tasks"], summary: "Create a task template", responses: { 201: { description: "Created" } } },
  },

  // ── Users ──
  "/api/users": {
    get: { operationId: "listUsers", tags: ["Users"], summary: "List all users (HA + custom)", description: "Returns Home Assistant and custom users. ha_roster_verified indicates whether the Home Assistant roster is verified and can distinguish an absent user from an unavailable roster.", responses: { 200: { description: "User list" } } },
  },
  "/api/users/custom": {
    post: {
      operationId: "createCustomUser", tags: ["Users"], summary: "Create a custom user or agent assignee",
      description: "A custom user is an assignee without a Home Assistant account. Set kind to agent for an AI agent that works its tasks through a linked agent token.",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["name"], properties: {
          name: { type: "string", maxLength: 100 },
          color: { type: "string", description: "Hex colour, for example #6366f1" },
          kind: { type: "string", enum: ["human", "agent"], default: "human" },
        },
      } } } },
      responses: { 201: { description: "Created" }, 400: { description: "Invalid name or kind" }, 409: { description: "Name already used or limit reached" } },
    },
  },

  // ── Gamification ──
  "/api/gamification": {
    get: { operationId: "getGamificationStats", tags: ["Progress"], summary: "Get gamification stats and achievements", description: "Returns XP, level, streaks, and unlocked achievements. Useful for motivation dashboards and daily briefings.", responses: { 200: { description: "Stats" } } },
  },

  // ── Pomodoro ──
  "/api/pomodoro": {
    get: { operationId: "getPomodoroState", tags: ["Focus"], summary: "Get current pomodoro timer state", responses: { 200: { description: "Timer state" } } },
    post: { operationId: "startPomodoro", tags: ["Focus"], summary: "Start or control a pomodoro session", responses: { 200: { description: "Timer updated" } } },
  },

  // ── Reminders ──
  "/api/reminders": {
    get: { operationId: "listReminders", tags: ["Tasks"], summary: "List all active reminders", responses: { 200: { description: "Reminders" } } },
    post: { operationId: "createReminder", tags: ["Tasks"], summary: "Create a reminder", responses: { 201: { description: "Created" } } },
  },

  // ── Review ──
  "/api/review/weekly": {
    get: { operationId: "getWeeklyReview", tags: ["Review"], summary: "Get weekly review summary", description: "Returns completed tasks, velocity trends, focus areas, and suggestions for the current or specified week. Perfect for weekly automation digests.", responses: { 200: { description: "Weekly review" } } },
  },
  "/api/review/velocity": {
    get: { operationId: "getVelocity", tags: ["Review"], summary: "Get task completion velocity", responses: { 200: { description: "Velocity data" } } },
  },

  // ── Frameworks (RICE, etc.) ──
  "/api/frameworks": {
    get: { operationId: "listFrameworks", tags: ["Strategy"], summary: "List available strategic frameworks", responses: { 200: { description: "Frameworks" } } },
    post: {
      operationId: "createFramework", tags: ["Strategy"], summary: "Create or import a framework",
      requestBody: { required: true, content: {
        "application/json": { schema: { type: "object", description: "Framework configuration using the existing camelCase JSON fields." } },
        "application/yaml": { schema: { type: "string", maxLength: 65536, description: "Framework YAML, at most 64 KiB of UTF-8. Uses snake_case YAML fields; generates the ID from name and sets source to imported. Alias expansion is limited to 100 and AST nesting to 64 levels." } },
      } },
      responses: { 201: { description: "Created" }, 400: { description: "Invalid YAML or framework validation errors" }, 409: { description: "Framework ID already exists" }, 413: { description: "YAML exceeds the 64 KiB UTF-8 limit" } },
    },
  },
  "/api/frameworks/{id}": {
    get: { operationId: "getFramework", tags: ["Strategy"], summary: "Get framework details", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Framework" } } },
    put: { operationId: "updateFramework", tags: ["Strategy"], summary: "Update a framework", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Updated" } } },
  },
  "/api/frameworks/{id}/export": {
    get: { operationId: "exportFramework", tags: ["Strategy"], summary: "Export framework data", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Export" } } },
  },

  // ── Rules Engine ──
  "/api/rules": {
    get: { operationId: "listRules", tags: ["Automation"], summary: "List automation rules", description: "Rules engine for automatic task mutations (e.g., auto-assign, auto-label, auto-prioritize).", responses: { 200: { description: "Rules" } } },
    post: { operationId: "createRule", tags: ["Automation"], summary: "Create an automation rule", responses: { 201: { description: "Created" } } },
    put: {
      operationId: "replaceRules", tags: ["Automation"], summary: "Replace validated task context rules atomically",
      description: "Omit replaceIds to replace the complete list. Supply replaceIds to replace only the displayed rules and preserve other custom rules. Invalid input or a failed insert preserves the previous configuration.",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["rules"], properties: {
          rules: { type: "array", maxItems: 1000, items: { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 500 } } } },
          replaceIds: { type: "array", maxItems: 1000, items: { type: "string", maxLength: 128 } },
        },
      } } } },
      responses: { 200: { description: "Rules replaced" }, 400: { description: "Invalid rules or replacement IDs" }, 500: { description: "Replacement failed; previous rules unchanged" } },
    },
  },
  "/api/rules/{id}": {
    put: { operationId: "updateRule", tags: ["Automation"], summary: "Update a rule", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Updated" } } },
    delete: { operationId: "deleteRule", tags: ["Automation"], summary: "Delete a rule", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } },
  },
  "/api/rules/defaults": {
    post: { operationId: "restoreRuleDefaults", tags: ["Automation"], summary: "Atomically restore Strategic rules and clear framework overrides", responses: { 200: { description: "Defaults restored" }, 500: { description: "Reset failed; previous configuration unchanged" } } },
  },
  "/api/rules/resolve": {
    post: { operationId: "resolveRules", tags: ["Automation"], summary: "Test rule resolution against a task payload", description: "Dry-run: shows what rules would fire for a given task payload without applying changes.", responses: { 200: { description: "Resolution result" } } },
  },

  // ── Features ──
  "/api/features": {
    get: { operationId: "getFeatureFlags", tags: ["System"], summary: "Get runtime feature flags", responses: { 200: { description: "Feature flags" } } },
  },

  // ── Export ──
  "/api/export/tasks.json": { get: { operationId: "exportTasksJson", tags: ["Export"], summary: "Export all tasks as JSON", responses: { 200: { description: "JSON export" } } } },
  "/api/export/tasks.csv": { get: { operationId: "exportTasksCsv", tags: ["Export"], summary: "Export all tasks as CSV", responses: { 200: { description: "CSV export" } } } },
  "/api/export/tasks.ics": { get: { operationId: "exportTasksIcs", tags: ["Export"], summary: "Export tasks as iCalendar feed", responses: { 200: { description: "ICS export" } } } },
  "/api/export/database.sqlite": {
    post: {
      operationId: "exportDatabase",
      tags: ["Export"],
      summary: "Download a consistent SQLite snapshot as the verified current Home Assistant owner",
      description: "Submit the native form from the current owner's Meitheal Settings page. The form token is valid for 15 minutes and bound to the verified user. Includes committed writes in the write-ahead log. Databases containing protected organization data require Home Assistant backups instead. The download remains bound to its admitted access revision: loss before publication returns unavailable, and loss after headers aborts the remaining stream. Use the database host's backup tools for remote databases.",
      security: ingressSession,
      requestBody: {
        required: true,
        content: {
          "application/x-www-form-urlencoded": {
            schema: { type: "object", required: ["token"], properties: { token: { type: "string" } } },
          },
        },
      },
      responses: {
        200: { description: "SQLite snapshot", content: { "application/x-sqlite3": { schema: { type: "string", format: "binary" } } } },
        400: { description: "The form could not be read or the app uses a remote database" },
        403: { description: "Current Home Assistant owner access, an eligible database and a valid same-origin download form are required" },
        404: { description: "Local database or download path unavailable" },
        409: { description: "Another database download is in progress" },
        413: { description: "The form exceeds 256 bytes" },
        415: { description: "The form must use application/x-www-form-urlencoded" },
        503: { description: "Current owner or installation continuity could not be verified before response publication" },
        507: { description: "Insufficient free space for a snapshot on the database volume" },
      },
    },
  },
  "/api/export/settings.json": { get: { operationId: "exportSettings", tags: ["Export"], summary: "Export settings as JSON", description: "Requires a current Home Assistant administrator. Exports a version-2 configuration bundle with decoded JSON values marked _settingsEncoding: json-values. Credential settings and household AI URL approval are omitted. A saved destination can still contain sensitive values. This is not an App database backup.", responses: { 200: { description: "Settings JSON" }, 403: { description: "Current administrator required" }, 503: { description: "Home Assistant could not verify current access" } } } },
  "/api/import/settings": { post: { operationId: "importSettings", tags: ["Export"], summary: "Import settings from JSON", description: "Requires a current Home Assistant administrator. Imports known non-secret settings. Version-2 payloads can replace rules and built-in framework overrides and restore custom definitions in the same transaction. Unrelated custom frameworks are kept. Accepts typed values and historical native version-2 exports containing serialized values. An imported AI provider or URL requires fresh household sharing approval.", responses: { 200: { description: "Imported" }, 403: { description: "Current administrator required" }, 503: { description: "Home Assistant could not verify current access" } } } },

  // ── License ──
  "/api/license/status": {
    get: { operationId: "getLicenseStatus", tags: ["System"], summary: "Get license key verification status", description: "Returns plan type, expiry, and validation state. Grace mode: app is fully functional without a license.", responses: { 200: { description: "License status" } } },
  },

  // ── Webserver ──
  "/api/webserver": {
    get: {
      operationId: "getWebserverSettings",
      tags: ["System"],
      summary: "Get webserver, ports, domains, MCP URL, and Supervisor status",
      description: "Requires an administrator session. Returns normalized webserver configuration (ports single/list/range, internal/external/Home Assistant URLs, bind interface, TLS status with private key redacted), live MCP server endpoint with Home Assistant deep-link, security posture notices, and Home Assistant Supervisor services/network snapshot.",
      responses: {
        200: {
          description: "Webserver settings and Supervisor snapshot",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  config: { $ref: "#/components/schemas/WebserverConfig" },
                  mcp: { $ref: "#/components/schemas/WebserverMcpEndpoints" },
                  provenance: {
                    type: "object",
                    description: "Per-field source of truth across database, supervisor, process_env, dotenv, and default.",
                  },
                  activeRuntime: {
                    type: "object",
                    description: "Live active HTTP listener ports/host, .env detection state, and restartRequired indicator.",
                  },
                },
              },
            },
          },
        },
        403: { description: "Administrator required" },
      },
    },
    put: {
      operationId: "updateWebserverSettings",
      tags: ["System"],
      summary: "Save webserver ports, domains, TLS, and bind interface settings",
      description: "Requires an administrator session. Validates single port, comma list, or port range (max 32 ports), HTTP/HTTPS domains, bind IP, and TLS material. Persists settings and optionally synchronizes Home Assistant Supervisor add-on options.",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                serverName: { type: "string", maxLength: 100 },
                internalUrl: { type: "string", maxLength: 2048 },
                externalUrl: { type: "string", maxLength: 2048 },
                homeAssistantUrl: { type: "string", maxLength: 2048 },
                portsSpec: { oneOf: [{ type: "string" }, { type: "integer" }, { type: "array", items: { type: "integer" } }] },
                bindAddress: { type: "string" },
                tlsEnabled: { type: "boolean" },
                sslCertificate: { type: "string" },
                sslPrivateKey: { type: ["string", "null"] },
                syncHaOptions: { type: "boolean" },
              },
            },
          },
        },
      },
      responses: {
        200: { description: "Saved webserver configuration and Supervisor sync status" },
        400: { description: "Validation failed" },
        403: { description: "Administrator required" },
      },
    },
  },
  "/api/webserver/verify": {
    post: {
      operationId: "verifyWebserverSettings",
      tags: ["System"],
      summary: "Verify proposed webserver settings before saving",
      description: "Requires an administrator session. Runs deterministic port, domain, bind interface, TLS pairing, MCP endpoint, and Home Assistant Supervisor checks without mutating persisted settings.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: { type: "object" } } },
      },
      responses: {
        200: { description: "Verification checklist and resolved MCP endpoints" },
        400: { description: "Malformed request body" },
        403: { description: "Administrator required" },
      },
    },
  },

  // ── Plugins ──
  "/api/plugins": {
    get: {
      operationId: "listPlugins",
      tags: ["Plugins"],
      summary: "List built-in and uploaded plugins, fleet health, or active runtime bundles",
      description: "Returns the plugin catalog, health reports, and Safe Mode state for administrators. Active browser sessions can use ?runtime=1 to request enabled runtime bundles without secrets.",
      parameters: [
        { name: "runtime", in: "query", schema: { type: "string", enum: ["1"] }, description: "Return active runtime bundles only." },
      ],
      responses: {
        200: { description: "Plugin catalog with health telemetry or active runtime bundles" },
        403: { description: "Administrator or active session required" },
      },
    },
    post: {
      operationId: "managePlugins",
      tags: ["Plugins"],
      summary: "Upload a plugin ZIP, install an AI JSON bundle, toggle Safe Mode, or remove all uploaded plugins",
      description: "Administrator only. Supports multipart ZIP upload, JSON install_bundle (AI builder), set_safe_mode, and remove_all_uploaded with full size, zip-bomb, Zip Slip, manifest, SVG, and dataSharing validation.",
      responses: {
        200: { description: "Administrative plugin action completed" },
        201: { description: "Uploaded or AI-built plugin installed" },
        400: { description: "Archive, bundle, or manifest validation failed" },
        403: { description: "Administrator required" },
      },
    },
  },
  "/api/plugins/{id}": {
    get: {
      operationId: "getPlugin",
      tags: ["Plugins"],
      summary: "Get details for one plugin",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Plugin view" }, 403: { description: "Administrator required" }, 404: { description: "Plugin not found" } },
    },
    patch: {
      operationId: "updatePlugin",
      tags: ["Plugins"],
      summary: "Enable, disable, approve updated permissions, or save plugin configuration",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Updated plugin" }, 400: { description: "Validation failed" }, 403: { description: "Administrator required" }, 409: { description: "Re-consent required" } },
    },
    delete: {
      operationId: "uninstallPlugin",
      tags: ["Plugins"],
      summary: "Uninstall an uploaded plugin and delete its storage and secrets",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Plugin uninstalled" }, 400: { description: "Built-in plugins cannot be uninstalled" }, 403: { description: "Administrator required" } },
    },
  },
  "/api/plugins/{id}/storage": {
    get: {
      operationId: "readPluginStorage",
      tags: ["Plugins"],
      summary: "Read isolated key-value storage for an active plugin",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "key", in: "query", schema: { type: "string" } },
      ],
      responses: { 200: { description: "Stored value(s)" }, 403: { description: "Plugin disabled, Safe Mode active, or permission denied" } },
    },
    put: {
      operationId: "writePluginStorage",
      tags: ["Plugins"],
      summary: "Write isolated key-value storage for an active plugin (256 KB quota)",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Stored" }, 403: { description: "Permission denied" }, 413: { description: "Storage quota exceeded" } },
    },
    delete: {
      operationId: "deletePluginStorage",
      tags: ["Plugins"],
      summary: "Delete one key from a plugin's isolated storage",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "key", in: "query", required: true, schema: { type: "string" } },
      ],
      responses: { 200: { description: "Deleted" }, 403: { description: "Permission denied" } },
    },
  },
  "/api/plugins/{id}/secrets": {
    get: {
      operationId: "listPluginSecrets",
      tags: ["Plugins"],
      summary: "List configured write-only secret keys (values are never returned)",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Configured secret keys" }, 403: { description: "Administrator required" } },
    },
    put: {
      operationId: "setPluginSecret",
      tags: ["Plugins"],
      summary: "Save or rotate a write-only plugin secret",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Secret configured" }, 403: { description: "Administrator required" } },
    },
    delete: {
      operationId: "deletePluginSecret",
      tags: ["Plugins"],
      summary: "Remove a write-only plugin secret",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "key", in: "query", required: true, schema: { type: "string" } },
      ],
      responses: { 200: { description: "Secret deleted" }, 403: { description: "Administrator required" } },
    },
  },
  "/api/plugins/{id}/http": {
    post: {
      operationId: "proxyPluginHttp",
      tags: ["Plugins"],
      summary: "Send an SSRF-guarded outbound HTTPS request on behalf of an active plugin",
      description: "Enforces allowedHosts, HTTPS policy, DNS/private-IP CIDR blocking, redirect blocking, and server-side {{secret:key}} header substitution.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Upstream response" }, 403: { description: "Host blocked or permission denied" }, 502: { description: "Redirect blocked or upstream error" } },
    },
  },
  "/api/plugins/{id}/connector": {
    post: {
      operationId: "runPluginConnector",
      tags: ["Plugins"],
      summary: "Test or idempotently sync an external connector plugin",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { 200: { description: "Connector test or sync result" }, 400: { description: "Configuration error" }, 403: { description: "Administrator required" } },
    },
  },

  // ── Home Assistant ──
  "/api/ha/connection": { get: { operationId: "getHAConnection", tags: ["HomeAssistant"], summary: "Get HA WebSocket connection status", responses: { 200: { description: "Connection status" } } } },
  "/api/ha/calendars": { get: {
    operationId: "getHACalendars", security: ingressSession, tags: ["HomeAssistant"], summary: "List HA calendar entities",
    description: "Administrators can discover calendars for setup. Board members see only approved inbound sources. Include entity_id, start and end together for an administrator preview.",
    parameters: [
      { name: "configured", in: "query", schema: { type: "integer", enum: [1] }, description: "Return only readable calendar IDs for the current Board." },
      ...["entity_id", "start", "end"].map(name => ({ name, in: "query", schema: { type: "string" } })),
    ],
    responses: { 200: { description: "Calendars or a preview" }, 403: { description: "Access denied" }, 404: { description: "Source unavailable" } },
  } },
  "/api/ha/events": { get: {
    operationId: "getHAEvents", security: ingressSession, tags: ["HomeAssistant"], summary: "List events from an approved HA calendar",
    description: "Requires a household user or local operator with full visibility of the selected Board. Use an enabled inbound source and ISO dates or timestamps.",
    parameters: ["entity_id", "start", "end"].map(name => ({ name, in: "query", required: true, schema: { type: "string" } })),
    responses: {
      200: { description: "Calendar events and supported features" }, 400: { description: "Missing or duplicate parameters" },
      403: { description: "Access denied" }, 404: { description: "Source unavailable" },
      409: { description: "Access changed" }, 502: { description: "Provider unavailable" },
    },
  } },
  "/api/ha/services": { get: { operationId: "getHAServices", tags: ["HomeAssistant"], summary: "List HA services, Supervisor services, and webserver options", description: "Returns Home Assistant Core services, Supervisor Services registry entries, and (for administrators) Meitheal webserver add-on options.", responses: { 200: { description: "Services and webserver options" } } } },
  "/api/ha/addons": { get: { operationId: "getHAAddons", tags: ["HomeAssistant"], summary: "List HA add-ons", responses: { 200: { description: "Add-ons" } } } },
  "/api/ha/agents": { get: { operationId: "getHAAgents", tags: ["HomeAssistant"], summary: "List HA Assist agents", responses: { 200: { description: "Agents" } } } },
  "/api/ha/assist": { post: { operationId: "sendHAAssist", tags: ["HomeAssistant"], summary: "Send a message to HA Assist", requestBody: { content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } } } } } }, responses: { 200: { description: "Assist response" } } } },

  // ── Integrations ──
  "/api/integrations/status": { get: { operationId: "getIntegrationsStatus", tags: ["Integrations"], summary: "Get status of all integrations", responses: { 200: { description: "Status map" } } } },
  "/api/integrations/test-webhook": { post: { operationId: "testWebhook", tags: ["Integrations"], summary: "Fire a test webhook event", description: "Sends a test event to configured webhook endpoints. Use this to verify webhook connectivity.", responses: { 200: { description: "Test result" } } } },
  "/api/integrations/test-event": { post: { operationId: "testEvent", tags: ["Integrations"], summary: "Fire a test HA event bus event", responses: { 200: { description: "Test result" } } } },
  "/api/routines": {
    get: { operationId: "listRoutines", tags: ["Routines"], summary: "List routine templates and streaks", responses: { 200: { description: "Routines list" } } },
    post: { operationId: "manageRoutine", tags: ["Routines"], summary: "Create, complete, update, or delete a routine", responses: { 200: { description: "Routine operation result" } } },
  },
  "/api/integrations/calendar/sync": { post: { operationId: "syncCalendar", tags: ["Integrations"], summary: "Sync approved calendars on the current Board",
    description: "Manual sync requires Board management access. Administrator settings can configure Home Assistant sources or discover, enable and pause a CalDAV selection on an approved Board destination. Up to ten Home Assistant destinations can be active across Boards. Discovery omits unsupported CalDAV paths and returns their count in unsupportedCollections. Enabling CalDAV requires the current binding, generation, distinct discovered collection IDs and interval. Zero selects manual imports.",
    requestBody: { content: { "application/json": { schema: { type: "object", properties: {
      action: { type: "string", enum: ["sync", "configure", "discover", "enable", "disable"], default: "sync" },
      binding_id: { type: "string" }, generation: { type: "integer", minimum: 1 },
      entities: { type: "array", items: { type: "string" } }, entity_id: { type: "string" },
      interval_ms: { type: "integer", oneOf: [{ const: 0 }, { minimum: 60000, maximum: 2147483647 }] },
      collections: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string" } },
      sync_mode: { type: "string", enum: ["import", "export", "bidirectional"] },
      sync_modes: { type: "object", additionalProperties: { type: "string" } },
      manual_push: { type: "boolean" }, write_back: { type: "boolean" }, write_ticket_details: { type: "boolean" },
    } } } } },
    responses: { 200: { description: "Registration, discovery or sync result" }, 400: { description: "Invalid selection, interval or calendar limit" }, 409: { description: "Approval changed or capacity reached" }, 502: { description: "Provider unavailable or partial import" } } } },
  "/api/integrations/calendar/push": {
    post: {
      operationId: "pushTaskToCalendar",
      tags: ["Integrations"],
      summary: "Create one event per approved Home Assistant export calendar for a scheduled task",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["task_id"],
              properties: {
                task_id: { type: "string" },
                task_version: { type: "integer", minimum: 0, description: "Send only if the task still has this saved version." },
                entity_id: { type: "string", description: "Limit the request to this approved calendar." },
                include_details: { type: "boolean", description: "False limits this export to title, dates and attribution. True cannot override the saved privacy setting." },
              },
            },
          },
        },
      },
      responses: {
        200: { description: "One or more events created. Inspect status for skipped or uncertain destinations. Events do not have a provider link.",
          content: { "application/json": { schema: { type: "object", properties: {
            ok: { type: "boolean" }, status: { type: "string", enum: ["created", "partial", "uncertain"] },
            linked: { type: "boolean", const: false }, pushed: { type: "integer" }, existing: { type: "integer" },
            uncertain: { type: "integer" }, skipped: { type: "integer" }, message: { type: "string" },
            entityIds: { type: "array", items: { type: "string" } },
          } } } } },
        400: { description: "Task missing due date or invalid input" },
        404: { description: "Task or enabled calendar binding not found" },
        409: { description: "Export blocked, existing, covered by an acknowledged due reminder (status reminder) or uncertain. Check the original calendar before creating an event there." },
        502: { description: "Home Assistant or calendar creation unavailable" },
      },
    },
  },
  "/api/integrations/calendar/status": { get: { operationId: "getCalendarSyncStatus", security: ingressSession, tags: ["Integrations"], summary: "Get calendar sync status", responses: { 200: { description: "Current Board registrations. sync.capacityReached indicates that this Board has an approved destination waiting for a Home Assistant sync slot." }, 403: { description: "Administrator access required" } } } },
  "/api/integrations/n8n/health": { get: { operationId: "getN8nHealth", tags: ["Integrations"], summary: "Check n8n connectivity", responses: { 200: { description: "Health" } } } },
  "/api/integrations/n8n/workflows": { get: { operationId: "listN8nWorkflows", tags: ["Integrations"], summary: "List n8n workflows", responses: { 200: { description: "Workflows" } } } },
  "/api/integrations/nodered/status": { get: { operationId: "getNodeRedStatus", tags: ["Integrations"], summary: "Check Node-RED connectivity", responses: { 200: { description: "Status" } } } },
  "/api/integrations/nodered/flows": { get: { operationId: "listNodeRedFlows", tags: ["Integrations"], summary: "List Node-RED flows", responses: { 200: { description: "Flows" } } } },

  // ── Grocy ──
  "/api/grocy/sync": { post: { operationId: "syncGrocy", tags: ["Integrations"], summary: "Sync shopping list with Grocy", responses: { 200: { description: "Sync result" } } } },
  "/api/grocy/settings": { get: { operationId: "getGrocySettings", tags: ["Integrations"], summary: "Get Grocy integration settings", responses: { 200: { description: "Settings" } } } },
  "/api/grocy/test": { post: { operationId: "testGrocy", tags: ["Integrations"], summary: "Test Grocy connectivity", responses: { 200: { description: "Test result" } } } },

  // ── SSE ──
  "/api/sse": {
    get: { operationId: "subscribeSSE", tags: ["Events"], summary: "Subscribe to server-sent events", description: "Real-time event stream for task changes, sync status, and system events. Use EventSource API to connect. Events: task_updated, sync_status, notification.", responses: { 200: { description: "SSE stream", content: { "text/event-stream": { schema: { type: "string" } } } } } },
  },

  // ── Todo (HA sync) ──
  "/api/todo": { get: { operationId: "listTodoLists", tags: ["HomeAssistant"], summary: "List HA todo list entities", responses: { 200: { description: "Todo lists" } } } },
  "/api/todo/items": { get: { operationId: "getTodoItems", tags: ["HomeAssistant"], summary: "Get items from a HA todo list", responses: { 200: { description: "Items" } } } },
  "/api/todo/sync": { post: { operationId: "syncTodo", tags: ["HomeAssistant"], summary: "Sync tasks with HA todo lists", responses: { 200: { description: "Sync result" } } } },

  // ── Unfurl ──
  "/api/unfurl": {
    post: {
      operationId: "unfurlUrl",
      tags: ["Tasks"],
      summary: "Read metadata for a public web link",
      description: "Send the final public HTTP or HTTPS URL without embedded credentials. The App reads up to 256 KiB of decoded HTML within the request deadline.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string", maxLength: 2048 } } } } },
      },
      responses: {
        200: { description: "Available preview metadata" },
        400: { description: "Invalid input, restricted network target, or upstream redirect" },
        408: { description: "Request body deadline exceeded" },
        413: { description: "Request exceeds 16 KiB" },
        415: { description: "Target returned a media type other than HTML" },
        502: { description: "Unable to fetch the target" },
        504: { description: "Upstream deadline exceeded" },
      },
    },
  },

  // ── MCP ──
  "/api/mcp": {
    post: {
      operationId: "mcpEndpoint", tags: ["Agents"], summary: "Model Context Protocol JSON-RPC endpoint",
      description: "Streamable HTTP with JSON responses. Use server/discover for MCP 2026-07-28 or initialize for older revisions, then tools/list and tools/call. Requires a Meitheal token with mcp:execute and the scope of each called tool.",
      requestBody: { content: { "application/json": { schema: {
        type: "object",
        properties: {
          jsonrpc: { type: "string", const: "2.0" },
          id: { type: ["string", "number"] },
          method: { type: "string", enum: ["server/discover", "initialize", "notifications/initialized", "notifications/cancelled", "ping", "tools/list", "tools/call"] },
          params: { type: "object" },
        },
      } } } },
      responses: {
        200: { description: "JSON-RPC response" },
        202: { description: "Legacy notification accepted" },
        400: { description: "Invalid request, protocol version or metadata" },
        401: { description: "Missing or invalid agent token" },
        403: { description: "Token lacks mcp:execute or origin is not allowed" },
        404: { description: "MCP disabled or method unavailable" },
        413: { description: "Request exceeds 1 MiB" },
        415: { description: "Request is not application/json" },
        503: { description: "Protocol setting unavailable" },
      },
    },
  },

  // ── A2A ──
  "/api/a2a/agent-card": { get: { operationId: "getA2AAgentCard", tags: ["Agents"], summary: "Get the A2A agent card for task search and assigned tasks", responses: { 200: { description: "Agent card with the JSON-RPC A2A interface" }, 401: { description: "Ingress or agent token required in managed-ingress mode" }, 403: { description: "Token lacks a2a:execute" }, 404: { description: "A2A disabled" }, 503: { description: "Protocol setting unavailable" } } } },
  "/api/a2a/message": {
    post: {
      operationId: "sendA2AMessage",
      tags: ["Agents"],
      summary: "Call A2A JSON-RPC 1.0 methods (SendMessage, GetTask, ListTasks, CancelTask)",
      description: "Requires a token with a2a:execute and search:read (plus tasks:read for GetTask, ListTasks, and CancelTask) and the A2A-Version: 1.0 header. SendMessage returns up to eight active task titles and links; ListTasks returns open tasks assigned to the linked agent assignee; GetTask returns a single task by ID or ticket key.",
      parameters: [
        { name: "A2A-Version", in: "header", required: true, schema: { type: "string", enum: ["1.0"] } },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["jsonrpc", "method"],
              properties: {
                jsonrpc: { type: "string", const: "2.0" },
                id: { type: ["string", "integer", "null"] },
                method: { type: "string", enum: ["SendMessage", "GetTask", "ListTasks", "CancelTask"] },
                params: { type: "object" },
              },
            },
          },
        },
      },
      responses: { 200: { description: "JSON-RPC result or error" }, 401: { description: "Missing or invalid agent token" }, 403: { description: "Token lacks required A2A/search/read scopes" }, 404: { description: "A2A disabled" }, 413: { description: "Request exceeds 16 KiB" }, 415: { description: "Request is not application/json" }, 503: { description: "Protocol setting unavailable" } },
    },
  },
  "/api/a2a/tasks/{id}": {
    get: {
      operationId: "getA2ATask",
      tags: ["Agents"],
      summary: "Get a single household task in A2A task representation",
      description: "Requires a token with a2a:execute, search:read, and tasks:read, plus A2A-Version: 1.0.",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string", maxLength: 128 }, description: "Task UUID or ticket key (e.g., MTH-42)" },
        { name: "A2A-Version", in: "header", required: true, schema: { type: "string", enum: ["1.0"] } },
      ],
      responses: {
        200: { description: "A2A Task object" },
        401: { description: "Missing or invalid agent token" },
        403: { description: "Token lacks a2a:execute, search:read, or tasks:read" },
        404: { description: "Task not found or A2A disabled" },
        400: { description: "Unsupported A2A version" },
        503: { description: "Protocol setting unavailable" },
      },
    },
  },

  // ── Agent Tokens (Zero-Trust Auth) ──
  "/api/agent-tokens": {
    post: {
      operationId: "createAgentToken",
      tags: ["Auth"],
      summary: "Create a scoped API token for an agent or automation",
      description: "Issue a zero-trust agent token with fine-grained scopes. The plaintext token is returned ONCE in the response — store it securely. Requires Home Assistant admin access.\n\n**For n8n/Node-RED**: Create a token with only the scopes your workflow needs, then set it as Bearer token in your HTTP Request node.",
      requestBody: { required: true, content: { "application/json": { schema: ref("CreateAgentTokenRequest") } } },
      responses: {
        201: jsonContent(ref("CreateAgentTokenResponse"), "Token created — copy the plaintext token immediately"),
        400: err400,
        403: problemContent("Admin access required or cross-origin request denied"),
        413: problemContent("Request exceeds 16 KiB"),
        415: problemContent("Request body must be application/json"),
        503: problemContent("Home Assistant Core could not verify administrator access"),
      },
    },
    get: {
      operationId: "listAgentTokens",
      tags: ["Auth"],
      summary: "List agent tokens (metadata only)",
      description: "Returns public metadata for active tokens, or active and soft-revoked tokens when `include_revoked=1`. Token hashes and plaintexts are never exposed. Requires Home Assistant admin access.",
      parameters: [
        { name: "include_revoked", in: "query", schema: { type: "string", enum: ["0", "1"] }, description: "Set to `1` to include soft-revoked tokens in the list" },
      ],
      responses: {
        200: jsonContent(arrOf("AgentToken"), "Token list"),
        403: problemContent("Admin access required"),
        503: problemContent("Home Assistant Core could not verify administrator access"),
      },
    },
    patch: {
      operationId: "updateAgentToken",
      tags: ["Auth"],
      summary: "Update a token's name, scopes, or assignee",
      description: "Modify the display name, permission scopes, or linked agent assignee of an existing token. The token value itself cannot be changed — revoke and recreate if compromised.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, name: { type: "string", minLength: 1, maxLength: 100 }, scopes: { type: "array", items: ref("AgentScope"), minItems: 1 }, assigneeId: { type: "string", maxLength: 128, nullable: true }, assignee_id: { type: "string", maxLength: 128, nullable: true } }, required: ["id"] } } },
      },
      responses: {
        200: jsonContent({ type: "object", properties: { ok: { type: "boolean" }, id: { type: "string" } } }, "Updated"),
        400: err400,
        403: problemContent("Admin access required or cross-origin request denied"),
        404: problemContent("Token not found"),
        413: problemContent("Request exceeds 16 KiB"),
        415: problemContent("Request body must be application/json"),
        503: problemContent("Home Assistant Core could not verify administrator access"),
      },
    },
    delete: {
      operationId: "deleteAgentToken",
      tags: ["Auth"],
      summary: "Revoke or permanently delete a token",
      description: "By default, soft-revokes the token (keeps record for audit trail). Set `hard: true` to permanently delete. Revoked tokens immediately stop working.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, hard: { type: "boolean", default: false, description: "true = permanent delete, false = soft revoke" } }, required: ["id"] } } },
      },
      responses: {
        200: jsonContent({ type: "object", properties: { ok: { type: "boolean" }, id: { type: "string" }, action: { type: "string", enum: ["revoked", "deleted"] } } }, "Token revoked or deleted"),
        400: err400,
        403: problemContent("Admin access required or cross-origin request denied"),
        404: problemContent("Token not found"),
        413: problemContent("Request exceeds 16 KiB"),
        415: problemContent("Request body must be application/json"),
        503: problemContent("Home Assistant Core could not verify administrator access"),
      },
    },
  },
}

// ─── Webhook events ───────────────────────────────────────────────────────────

const webhooks = {
  "task.created": {
    post: {
      operationId: "onTaskCreated",
      summary: "Fires when a new task is created",
      description: "Delivered to configured webhook endpoints and HA event bus (meitheal_task_created). Payload includes full task object.",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
  "task.updated": {
    post: {
      operationId: "onTaskUpdated",
      summary: "Fires when a task is updated",
      description: "Delivered to webhooks and HA event bus (meitheal_task_updated). If status changes to 'complete', also fires task.completed.",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
  "task.completed": {
    post: {
      operationId: "onTaskCompleted",
      summary: "Fires when a task is marked complete",
      description: "Delivered via meitheal_task_completed HA event. Includes completed_at timestamp.",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
  "task.deleted": {
    post: {
      operationId: "onTaskDeleted",
      summary: "Fires when a task is permanently deleted",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
  "task.overdue": {
    post: {
      operationId: "onTaskOverdue",
      summary: "Fires when a task passes its due date without completion",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
  "task.commented": {
    post: {
      operationId: "onTaskCommented",
      summary: "Fires when a comment is added to a task",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
  "area.updated": {
    post: {
      operationId: "onAreaUpdated",
      summary: "Fires when an area is modified",
      requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } },
      responses: { 200: { description: "Acknowledged" } },
    },
  },
}

// ─── Build the document ───────────────────────────────────────────────────────

const document = {
  openapi: "3.1.0",
  info: {
    title: "Meitheal Hub API",
    version: "0.2.35",
    description: "Meitheal is a Home Assistant-native household and homelab execution hub. This API powers task management, strategic planning, habits, calendar sync, agent orchestration, and automation integrations. All endpoints accept and return JSON unless noted otherwise.\n\n**For AI agents**: Use operationId values as tool names. Prefer searchMeitheal for discovery, createTask/updateTask for mutations. Check getHealth before starting workflows.",
    contact: { name: "Ryan Winkler", url: "https://github.com/ryan-winkler/meitheal" },
    license: { name: "AGPL-3.0-only", url: "https://www.gnu.org/licenses/agpl-3.0.html" },
  },
  servers: [
    { url: "./", description: "Meitheal App origin relative to this document" },
    { url: "http://localhost:4321", description: "Development server" },
  ],
  components: {
    schemas,
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", description: "Meitheal API token (mth_... prefix). Administrators create tokens via POST /api/agent-tokens with the scopes the client needs." },
      haIngressSession: {
        type: "apiKey", in: "cookie", name: "ingress_session",
        description: "Home Assistant browser session. Supervisor validates it and asserts the user on the trusted transport.",
      },
      haIngressToken: { type: "apiKey", in: "header", name: "Authorization", description: "Home Assistant Supervisor ingress token (auto-injected by HA)" },
    },
  },
  security: [{ bearerAuth: [] }],
  tags: [
    { name: "System", description: "Health, features, and license" },
    { name: "Tasks", description: "Task CRUD and sub-resources (comments, links, time, activity)" },
    { name: "Search", description: "Universal search across all content types" },
    { name: "Hierarchy", description: "Areas → Goals → Projects organizational structure" },
    { name: "Pillars", description: "Identity pillars (the WHY layer), principles, and associations" },
    { name: "Labels", description: "Task labels for categorization" },
    { name: "Habits", description: "Habit templates, streaks, and routine tracking" },
    { name: "Local feedback", description: "Household Settings workflow behind verified Home Assistant ingress." },
    { name: "Settings", description: "Application configuration" },
    { name: "Views", description: "Kanban lanes, saved filters, and view configuration" },
    { name: "Users", description: "User management (HA + custom)" },
    { name: "Progress", description: "Gamification, achievements, and XP" },
    { name: "Focus", description: "Pomodoro and focus session tracking" },
    { name: "Review", description: "Weekly review, velocity, and productivity insights" },
    { name: "Strategy", description: "Strategic frameworks (RICE scoring, etc.)" },
    { name: "Automation", description: "Rules engine for automatic task mutations" },
    { name: "Export", description: "Data export (JSON, CSV, ICS, SQLite)" },
    { name: "Events", description: "Server-sent events for real-time updates" },
    { name: "HomeAssistant", description: "Home Assistant integration endpoints" },
    { name: "Integrations", description: "External integrations (n8n, Node-RED, Grocy, calendar)" },
    { name: "Boards", description: "Named Home Assistant Board access and send-only capture" },
    { name: "Agents", description: "MCP and A2A agent protocol endpoints" },
    { name: "Auth", description: "Agent token management — zero-trust authorization for automations" },
  ],
  paths,
  webhooks,
}

// ─── Write output ─────────────────────────────────────────────────────────────

mkdirSync(dirname(OUTPUT), { recursive: true })

// ─── Strict Structured Outputs: enforce additionalProperties: false ───────────
// LLMs using structured output mode (Gemini, OpenAI) require strict schemas
// to guarantee 100% deterministic outputs. Walk all object schemas and inject.
function enforceStrictSchemas(obj) {
  if (!obj || typeof obj !== "object") return
  if (Array.isArray(obj)) { obj.forEach(enforceStrictSchemas); return }
  if (obj.type === "object" && obj.properties && !("additionalProperties" in obj)) {
    obj.additionalProperties = false
  }
  for (const val of Object.values(obj)) {
    enforceStrictSchemas(val)
  }
}
enforceStrictSchemas(document.components?.schemas)
enforceStrictSchemas(document.paths)
enforceStrictSchemas(document.webhooks)
// Mark the spec as strict for LLM tooling discovery
document["x-strict"] = true

const yaml = stringify(document, { lineWidth: 120 })
writeFileSync(OUTPUT, yaml, "utf-8")
mkdirSync(dirname(JSON_OUTPUT), { recursive: true })
writeFileSync(JSON_OUTPUT, JSON.stringify({
  ...document,
  servers: [{ ...document.servers[0], url: "../" }, ...document.servers.slice(1)],
}), "utf-8")

// Count endpoints for summary
let endpointCount = 0
for (const methods of Object.values(paths)) {
  endpointCount += Object.keys(methods).length
}
console.log(`✅ Generated OpenAPI 3.1 spec → ${OUTPUT}`)
console.log(`   ${endpointCount} operations across ${Object.keys(paths).length} paths`)
console.log(`   ${Object.keys(schemas).length} component schemas`)
console.log(`   ${Object.keys(webhooks).length} webhook events`)
