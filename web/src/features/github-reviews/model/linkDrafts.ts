import type { GitHubRepositoryLink } from '@mukuroji/contracts'

/** Unsaved choices for one repository. */
export type LinkDraft = {
  /** Chosen Team, or empty for none. */
  teamId: string
  /** Chosen Project, or empty for the whole Team. */
  projectId: string
  /** Document path patterns as typed, one per line, so a pattern may hold a comma. */
  documentPaths: string
  /** Revision of the saved link the draft started from, or `undefined` when the repository was unlinked. */
  baseRevision?: number
}

/**
 * Drops the drafts whose repository's saved link changed since the draft began, so another
 * administrator's change, an unlink included, is never overwritten by choices made before it.
 *
 * @param drafts - Unsaved choices by repository ID.
 * @param repositories - Repositories as the latest listing shows them.
 * @returns The same object when nothing is dropped, otherwise the drafts that still stand.
 */
export function keepCurrentLinkDrafts(
  drafts: Readonly<Record<string, LinkDraft>>,
  repositories: readonly GitHubRepositoryLink[],
): Readonly<Record<string, LinkDraft>> {
  const revisions = new Map(repositories.map((repository) => [repository.repositoryId, repository.revision]))
  const kept = Object.entries(drafts).filter(([repositoryId, draft]) =>
    revisions.has(repositoryId) && revisions.get(repositoryId) === draft.baseRevision)
  return kept.length === Object.keys(drafts).length ? drafts : Object.fromEntries(kept)
}

/**
 * Shows saved document path patterns for editing, one per line.
 *
 * @param patterns - Saved patterns.
 * @returns The text the form edits.
 */
export function formatDocumentPaths(patterns: readonly string[]): string {
  return patterns.join('\n')
}

/**
 * Splits typed document path patterns, one per line, dropping blanks and repeats. Commas are part
 * of a pattern, so a saved pattern with a comma reads back as itself.
 *
 * @param value - Patterns, one per line.
 * @returns The patterns in typed order.
 */
export function splitDocumentPaths(value: string): string[] {
  return [...new Set(value.split(/\r?\n/u).map((pattern) => pattern.trim()).filter((pattern) => pattern.length > 0))]
}
