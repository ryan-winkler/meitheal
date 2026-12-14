import type { EditableTaskType } from "./task-editor-fields"
import type { TaskDraftSnapshot } from "./task-draft-state"

export interface TaskParentContext {
  parentId: string
  parentTitle: string
  parentTicketKey?: string | null
  parentType: EditableTaskType
  areaId?: string | null
  projectId?: string | null
}

export interface OpenNewTaskOptions {
  parent?: TaskParentContext
  taskType?: EditableTaskType
  title?: string
  description?: string
  priority?: number
  status?: string
  dueDate?: string
  labels?: string[]
  assignedTo?: string
  checklistItems?: string[]
  shoppingItems?: { name: string, qty: number }[]
  customFields?: Record<string, string | number | boolean>
  resumeOriginTaskId?: string
  areaId?: string | null
  projectId?: string | null
}

export interface TaskEditorStackEntry {
  snapshot: TaskDraftSnapshot
  parentContext?: TaskParentContext
  resumeOriginTaskId?: string
  contextKind: string
  contextDue: string
}
