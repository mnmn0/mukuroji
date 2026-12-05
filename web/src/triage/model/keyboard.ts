import type { TriageEntryCapabilities } from '@mukuroji/contracts'
import {
  isTriageDecisionAvailable,
  TRIAGE_DECISIONS,
  triageDecisionShortcuts,
  type TriageDecision,
} from './decisions'

/** Action form opened in the detail pane: one of the four decisions, or a routing change. */
export type TriageActionMode = TriageDecision | 'assign'

/**
 * Resolves the next queue row index for supported navigation keys.
 *
 * @param currentIndex - Index of the row currently receiving keyboard input.
 * @param key - Browser keyboard event key.
 * @param itemCount - Number of visible rows.
 * @returns The next index, or undefined for unsupported keys or an empty queue.
 */
export function resolveTriageNavigationIndex(
  currentIndex: number,
  key: string,
  itemCount: number,
) {
  if (itemCount <= 0) return undefined
  if (key === 'ArrowDown') return (currentIndex + 1) % itemCount
  if (key === 'ArrowUp') return (currentIndex - 1 + itemCount) % itemCount
  if (key === 'Home') return 0
  if (key === 'End') return itemCount - 1
  return undefined
}

/**
 * Resolves a decision-form shortcut allowed by server capabilities.
 *
 * @param key - Browser keyboard event key.
 * @param target - Event target used to suppress shortcuts while editing.
 * @param capabilities - Server-computed actions available to the principal.
 * @returns Action form to open, or undefined when the shortcut is unavailable.
 */
export function resolveTriageActionShortcut(
  key: string,
  target: EventTarget | null,
  capabilities: TriageEntryCapabilities,
): TriageDecision | undefined {
  if (isEditableKeyboardTarget(target)) return undefined
  const normalizedKey = key.toLocaleUpperCase()
  return TRIAGE_DECISIONS.find((decision) =>
    triageDecisionShortcuts[decision] === normalizedKey &&
    isTriageDecisionAvailable(decision, capabilities))
}

/**
 * Checks whether a shortcut target is an editable browser control.
 *
 * @param target - Keyboard event target.
 * @returns Whether single-key triage shortcuts must be suppressed.
 */
export function isEditableKeyboardTarget(target: EventTarget | null) {
  return typeof HTMLElement !== 'undefined' && target instanceof HTMLElement && (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'SELECT' ||
    target.tagName === 'TEXTAREA'
  )
}
