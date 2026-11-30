import {
  GITHUB_DEFAULT_DOCUMENT_PATHS,
  GITHUB_DOCUMENT_PATHS_MAX,
  isGitHubDocumentPathPattern,
  type GitHubRepositoryLink,
  type GitHubRepositoryLinkListResponse,
} from '@mukuroji/contracts'
import { useState } from 'react'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { SectionHeader } from '../../../shared/ui/WorkbenchPrimitives'
import type { GitHubRepositoryLinkInput, GitHubSettingsOperationError } from '../mutations/useGitHubSettings'
import { keepCurrentLinkDrafts, type LinkDraft } from '../model/linkDrafts'

/** Team an administrator can link a repository to. */
export type GitHubRepositoryTeamOption = {
  /** Team ID. */
  id: string
  /** Team name. */
  name: string
  /** Projects of the Team that can narrow who reads a repository's activity. */
  projects?: readonly GitHubRepositoryProjectOption[]
}

/** Project of a Team that a repository link can name. */
export type GitHubRepositoryProjectOption = {
  /** Project ID. */
  id: string
  /** Project name. */
  name: string
}

/** Inputs of the GitHub repository link settings. */
export type GitHubRepositoryLinksPanelProps = {
  /** Repositories and their links, or `undefined` while loading. */
  listing?: GitHubRepositoryLinkListResponse
  /** Whether the listing is loading for the first time. */
  isLoading: boolean
  /** Whether the listing failed to load. */
  hasLoadError: boolean
  /** Key of the running operation, such as `link:<repositoryId>`. */
  busyOperation?: string
  /** Failure of the last operation. */
  operationError?: GitHubSettingsOperationError
  /** Teams offered. */
  teams: readonly GitHubRepositoryTeamOption[]
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Links a repository to a Team, with its reader Project and document paths. */
  onLink: (repository: GitHubRepositoryLink, input: GitHubRepositoryLinkInput) => void
  /** Removes a repository's link. */
  onUnlink: (repository: GitHubRepositoryLink) => void
  /** Loads the listing again. */
  onReload: () => void
}

/** Message of each operation failure. */
const OPERATION_ERROR_KEYS = {
  'login-taken': 'githubReviews.operationError',
  conflict: 'githubReviews.conflictError',
  'not-configured': 'githubReviews.notConfiguredError',
  failed: 'githubReviews.operationError',
} as const satisfies Record<GitHubSettingsOperationError, MessageKey>

/**
 * Renders the Workspace GitHub settings: each repository the App can read, with the Team it is
 * linked to.
 *
 * @param props - Listing, state, Teams, and actions.
 * @returns The settings section.
 */
export function GitHubRepositoryLinksPanel({
  listing,
  isLoading,
  hasLoadError,
  busyOperation,
  operationError,
  teams,
  t,
  onLink,
  onUnlink,
  onReload,
}: GitHubRepositoryLinksPanelProps) {
  const [drafts, setDrafts] = useState<Readonly<Record<string, LinkDraft>>>({})
  const repositories = listing?.repositories
  const [prunedFor, setPrunedFor] = useState(repositories)
  if (repositories !== prunedFor) {
    // Each new listing forgets the drafts its rows' links outdate, so a later listing cannot revive them.
    setPrunedFor(repositories)
    if (repositories) setDrafts(keepCurrentLinkDrafts(drafts, repositories))
  }
  const busy = busyOperation !== undefined

  return (
    <section className="workbench-panel overflow-hidden" data-testid="github-repository-links-panel">
      <SectionHeader title={t('githubReviews.links.title')} />
      <p className="px-5 pb-4 text-sm font-medium leading-6 text-[var(--workbench-muted)]">
        {t('githubReviews.links.description')}
      </p>
      <div className="divide-y divide-[var(--workbench-border)] border-t border-[var(--workbench-border)]">
        {operationError ? (
          <p className="px-5 py-3 text-sm font-semibold text-[var(--workbench-danger)]" role="alert">
            {t(OPERATION_ERROR_KEYS[operationError])}
          </p>
        ) : null}
        {hasLoadError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" role="alert">
            <span className="text-sm font-semibold text-[var(--workbench-danger)]">{t('githubReviews.loadError')}</span>
            <button className="workbench-button-secondary min-h-10 px-4" onClick={onReload} type="button">
              {t('githubReviews.retry')}
            </button>
          </div>
        ) : isLoading || !listing ? (
          <p className="px-5 py-4 text-sm font-medium text-[var(--workbench-muted)]">{t('githubReviews.loading')}</p>
        ) : !listing.configured ? (
          <p className="px-5 py-4 text-sm font-medium text-[var(--workbench-muted)]">{t('githubReviews.links.notConfigured')}</p>
        ) : listing.repositories.length === 0 ? (
          <p className="px-5 py-4 text-sm font-medium text-[var(--workbench-muted)]">{t('githubReviews.links.empty')}</p>
        ) : (
          <>
            {listing.incomplete ? (
              <p className="px-5 py-3 text-sm font-medium text-[var(--workbench-warning)]" role="status">{t('githubReviews.links.incomplete')}</p>
            ) : null}
            <ul className="divide-y divide-[var(--workbench-border)]">
              {listing.repositories.map((repository) => {
                const saved = savedDraft(repository)
                const pending = drafts[repository.repositoryId]
                // A draft made from an older saved link is dropped, so another administrator's change is never overwritten unseen.
                const draft = pending !== undefined && pending.baseRevision === repository.revision ? pending : saved
                // Unchanged text keeps the saved patterns as stored, since a pattern may itself contain a comma.
                const documentPaths = draft.documentPaths === saved.documentPaths
                  ? [...(repository.documentPaths ?? GITHUB_DEFAULT_DOCUMENT_PATHS)]
                  : splitDocumentPaths(draft.documentPaths)
                const pathsValid = documentPaths.length <= GITHUB_DOCUMENT_PATHS_MAX && documentPaths.every(isGitHubDocumentPathPattern)
                const unchanged = draft.teamId === saved.teamId && draft.projectId === saved.projectId &&
                  draft.documentPaths === saved.documentPaths
                const projects = teams.find((team) => team.id === draft.teamId)?.projects ?? []
                /**
                 * Replaces part of this repository's unsaved choices.
                 *
                 * @param change - Fields to replace.
                 */
                const update = (change: Partial<LinkDraft>) =>
                  setDrafts((current) => ({ ...current, [repository.repositoryId]: { ...draft, ...change } }))
                const idPrefix = `github-repository-${repository.repositoryId}`
                return (
                  <li
                    className="flex min-w-0 flex-col gap-3 px-5 py-4"
                    data-testid="github-repository-link"
                    key={repository.repositoryId}
                  >
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="break-all font-mono text-sm font-semibold text-[var(--workbench-text)]">{repository.repository}</p>
                        <p className="text-xs font-medium text-[var(--workbench-muted)]">
                          {repository.private ? t('githubReviews.links.private') : null}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="sr-only" htmlFor={`${idPrefix}-team`}>
                          {`${t('githubReviews.links.team')}: ${repository.repository}`}
                        </label>
                        <select
                          className="workbench-input min-h-10 px-3"
                          disabled={busy}
                          id={`${idPrefix}-team`}
                          onChange={(event) => update({ teamId: event.currentTarget.value, projectId: '' })}
                          value={draft.teamId}
                        >
                          <option value="">{t('githubReviews.links.unlinked')}</option>
                          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                        </select>
                        <button
                          className="workbench-button-primary min-h-10 px-4"
                          disabled={busy || unchanged || draft.teamId === '' || !pathsValid}
                          onClick={() => onLink(repository, {
                            teamId: draft.teamId,
                            ...(draft.projectId === '' ? {} : { projectId: draft.projectId }),
                            documentPaths,
                          })}
                          type="button"
                        >
                          {t('githubReviews.links.save')}
                        </button>
                        {repository.teamId ? (
                          <button
                            className="workbench-button-secondary min-h-10 px-4"
                            disabled={busy}
                            onClick={() => {
                              // Forget the pending choices so the row shows the stored link until the unlink succeeds.
                              setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== repository.repositoryId)))
                              onUnlink(repository)
                            }}
                            type="button"
                          >
                            {t('githubReviews.links.unlink')}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {draft.teamId === '' ? null : (
                      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={`${idPrefix}-project`}>
                          {t('githubReviews.links.project')}
                          <select
                            className="workbench-input min-h-10 px-3"
                            disabled={busy}
                            id={`${idPrefix}-project`}
                            onChange={(event) => update({ projectId: event.currentTarget.value })}
                            value={draft.projectId}
                          >
                            <option value="">{t('githubReviews.links.wholeTeam')}</option>
                            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                            {draft.projectId !== '' && !projects.some((project) => project.id === draft.projectId) ? (
                              <option value={draft.projectId}>{draft.projectId}</option>
                            ) : null}
                          </select>
                        </label>
                        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={`${idPrefix}-paths`}>
                          {t('githubReviews.links.documentPaths')}
                          <input
                            aria-describedby={`${idPrefix}-paths-help`}
                            aria-invalid={!pathsValid}
                            className="workbench-input min-h-10 px-3 font-mono"
                            disabled={busy}
                            id={`${idPrefix}-paths`}
                            onChange={(event) => update({ documentPaths: event.currentTarget.value })}
                            value={draft.documentPaths}
                          />
                          <span
                            className={pathsValid ? 'font-medium' : 'font-semibold text-[var(--workbench-danger)]'}
                            id={`${idPrefix}-paths-help`}
                          >
                            {t(pathsValid ? 'githubReviews.links.documentPathsHelp' : 'githubReviews.links.documentPathsInvalid')}
                          </span>
                        </label>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </div>
    </section>
  )
}

/**
 * Builds the choices a repository's saved link stands for.
 *
 * @param repository - Repository and its link.
 * @returns The saved Team, Project, and document paths as the form shows them.
 */
function savedDraft(repository: GitHubRepositoryLink): LinkDraft {
  return {
    teamId: repository.teamId ?? '',
    projectId: repository.projectId ?? '',
    documentPaths: (repository.documentPaths ?? GITHUB_DEFAULT_DOCUMENT_PATHS).join(', '),
    ...(repository.revision === undefined ? {} : { baseRevision: repository.revision }),
  }
}

/**
 * Splits typed document path patterns, dropping blanks and repeats.
 *
 * @param value - Patterns separated by commas or line breaks.
 * @returns The patterns in typed order.
 */
function splitDocumentPaths(value: string): string[] {
  return [...new Set(value.split(/[,\n]/u).map((pattern) => pattern.trim()).filter((pattern) => pattern.length > 0))]
}
