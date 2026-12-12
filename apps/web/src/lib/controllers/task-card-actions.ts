import { confirmDialog } from "@lib/confirm-dialog"
import { currentTaskApiContext, taskApiHeaders } from "@lib/task-api"
import { showToast } from "@lib/toast"

type Duplicated = (id?: string) => void

async function askForTaskHelp(button: HTMLButtonElement, signal: AbortSignal) {
  const id = button.dataset.id ?? button.closest<HTMLElement>(".kanban-card")?.dataset.id
  if (!id || button.getAttribute("aria-busy") === "true" || signal.aborted) return
  button.setAttribute("aria-busy", "true")
  button.disabled = true
  try {
    const { askAIForTask } = await import("@domains/ai/ai-context-service")
    if (signal.aborted) return
    const result = await askAIForTask(id, signal)
    if (signal.aborted) return
    if (result.source === "ha-assist") {
      await confirmDialog({
        title: "AI Assistant",
        message: result.response,
        confirmText: "Done",
        cancelText: "Close",
        copyPrompt: {
          text: result.response,
          label: "Copy response",
          success: "Copied",
          failure: "Copy failed",
        },
        signal,
      })
    }
  } catch {
    if (!signal.aborted) showToast("settings.ai_handoff_context_failed", "error")
  } finally {
    button.removeAttribute("aria-busy")
    button.disabled = false
  }
}

async function duplicateTask(
  button: HTMLButtonElement,
  signal: AbortSignal,
  onDuplicated?: Duplicated,
  onError?: (error: unknown) => void,
) {
  const id = button.dataset.id
  if (!id || button.disabled || signal.aborted) return
  button.disabled = true
  button.classList.add("btn-loading")
  try {
    const ctx = currentTaskApiContext()
    const dupRes = await fetch(`/api/tasks/${encodeURIComponent(id)}/duplicate`, {
      method: "POST",
      ...(ctx ? { headers: taskApiHeaders(ctx) } : {}),
      signal,
    })
    if (signal.aborted) return
    if (!dupRes.ok) {
      showToast("Failed to duplicate", "error")
      return
    }
    const dupData = await dupRes.json().catch(() => null) as { id?: string; title?: string } | null
    if (signal.aborted) return
    showToast(dupData?.title ? `Duplicated → ${dupData.title}` : "Task duplicated", "success")
    onDuplicated?.(dupData?.id)
  } catch (error) {
    if (!signal.aborted) {
      onError?.(error)
      showToast("Failed to duplicate", "error")
    }
  } finally {
    button.disabled = false
    button.classList.remove("btn-loading")
  }
}

/** Handle shared card buttons before the parent view considers a card-body click. */
export function handleTaskCardAction(
  event: Event,
  target: Element,
  signal: AbortSignal,
  onDuplicated?: Duplicated,
  onError?: (error: unknown) => void,
): boolean {
  const button = target.closest<HTMLButtonElement>(".card-ai-btn, .card-dup-btn")
  if (!button) return false
  event.stopPropagation()
  if (button.classList.contains("card-ai-btn")) void askForTaskHelp(button, signal)
  else void duplicateTask(button, signal, onDuplicated, onError)
  return true
}
