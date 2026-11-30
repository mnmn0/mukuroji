import type { GitHubRepositoryLink } from '@mukuroji/contracts'

/** Unsaved choices for one repository. */
export type LinkDraft = {
  /** Chosen Team, or empty for none. */
  teamId: string
  /** Chosen Project, or empty for the whole Team. */
  projectId: string
  /** Document path patterns as typed, separated by commas or line breaks. */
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
