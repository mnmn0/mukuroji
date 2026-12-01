import type { WorkspaceAskCandidatesResponse } from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'

/**
 * Chooses what a screen reader should hear when a source lookup finishes. The candidate list is
 * inserted together with its text, which screen readers may not announce, so the container sends
 * this through the app's persistent live region instead.
 *
 * @param candidates - Lookup result.
 * @param t - Translator.
 * @returns The stopped-search or nothing-found message, or undefined when sources were found and
 * the search finished.
 */
export function workspaceAskSearchAnnouncement(
  candidates: WorkspaceAskCandidatesResponse,
  t: (key: MessageKey) => string,
): string | undefined {
  if (candidates.incomplete) return t('workspaceAsk.candidates.incomplete')
  return candidates.candidates.length === 0 ? t('workspaceAsk.candidates.empty') : undefined
}
