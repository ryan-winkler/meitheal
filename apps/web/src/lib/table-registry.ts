import { type SectionDescriptor, defineSections } from "./section-registry"

export type TableSectionId =
  | "table-overview"
  | "table-filters"
  | "table-fields"
  | "table-flow"

export type TableSectionDescriptor = SectionDescriptor<TableSectionId>

export const TABLE_SECTIONS = defineSections<TableSectionId>([
  {
    id: "table-overview",
    label: "Overview",
    icon: "⊞",
    description: "Counts, current workload signal, and route-level orientation.",
  },
  {
    id: "table-filters",
    label: "Filters",
    icon: "🧰",
    description: "Filter toolbar, saved presets, and the fastest way to narrow work.",
  },
  {
    id: "table-fields",
    label: "Fields",
    icon: "🧾",
    description: "Column visibility and the dense field surface of the table view.",
  },
  {
    id: "table-flow",
    label: "Flow",
    icon: "↗",
    description: "Cross-view movement into Kanban and Calendar without losing context.",
  },
])

import type { CanonicalIconName } from "../generated/icon-registry"

export interface TableColumnDef {
  id: string
  label: string
  icon: CanonicalIconName
  group: "core" | "planning"
  required?: boolean
  defaultVisible?: boolean
}

function coreColumn(id: string, label: string, icon: CanonicalIconName): TableColumnDef {
  return { id, label, icon, group: "core", defaultVisible: true }
}

function planningColumn(id: string, label: string, icon: CanonicalIconName): TableColumnDef {
  return { id, label, icon, group: "planning", defaultVisible: false }
}

export const TABLE_COLUMNS: readonly TableColumnDef[] = [
  // Core task columns (visible by default)
  coreColumn("key", "Key", "hash"),
  { ...coreColumn("title", "Title", "file-text"), required: true },
  coreColumn("type", "Type", "tag"),
  coreColumn("status", "Status", "checkbox"),
  coreColumn("priority", "Priority", "flame"),
  coreColumn("due-date", "Due Date", "calendar-due"),
  coreColumn("rice", "Score", "target"),
  coreColumn("calendar", "Calendar", "calendar-event"),
  coreColumn("custom-fields", "Custom Fields", "list"),
  coreColumn("assigned", "Assigned", "user"),
  coreColumn("labels", "Labels", "tag"),
  // Planning & Strategy columns (opt-in via Columns customizer)
  planningColumn("start-date", "Start Date", "calendar"),
  planningColumn("effort", "Effort", "clock"),
  planningColumn("story-points", "Story Points", "bolt"),
  planningColumn("eisenhower", "Eisenhower", "layout-grid"),
  planningColumn("progress", "Progress", "chart-bar"),
  planningColumn("area", "Area", "folder"),
  planningColumn("project", "Project", "package"),
  planningColumn("epic", "Epic", "rocket"),
  planningColumn("created", "Created", "clock"),
] as const

export const TABLE_COLUMN_PREFS_KEY = "meitheal-column-preferences"

export function getDefaultVisibleTableColumns(): string[] {
  return TABLE_COLUMNS.filter(column => column.defaultVisible !== false).map(column => column.id)
}

export function loadTableColumnPreferences(): string[] {
  try {
    const raw = localStorage.getItem(TABLE_COLUMN_PREFS_KEY)
    if (!raw) return getDefaultVisibleTableColumns()
    const prefs = JSON.parse(raw) as Record<string, unknown> | null
    if (!prefs || typeof prefs !== "object") return getDefaultVisibleTableColumns()
    return TABLE_COLUMNS.filter(column => {
      if (column.id === "title") return true
      if (typeof prefs[column.id] === "boolean") return Boolean(prefs[column.id])
      return column.defaultVisible !== false
    }).map(column => column.id)
  } catch {
    return getDefaultVisibleTableColumns()
  }
}
