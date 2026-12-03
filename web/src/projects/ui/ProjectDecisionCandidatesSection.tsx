import type { ProjectDecisionCandidate } from '@mukuroji/contracts'
import { useState } from 'react'
import type { MessageKey } from '../../shared/i18n/i18n'
import { dismissProjectDecisionCandidate } from '../api/decisionLog'
import { useProjectDecisionCandidates } from '../queries/useProjectDecisionLog'
import { RecordDecisionButton } from './RecordDecisionButton'
import type { RecordDecisionProjectOption } from './RecordDecisionDialog'

/** Props of the decision candidates list. */
export type ProjectDecisionCandidatesPanelProps = {
  /** Cognito access token, used by the record dialog. */
  accessToken?: string
  /** The Project the candidates belong to. */
  project: RecordDecisionProjectOption
  /** Candidates, or undefined while loading. */
  candidates?: readonly ProjectDecisionCandidate[]
  /** Whether more candidates exist than shown. */
  truncated?: boolean
  /** Whether the viewer may record and dismiss. */
  canEdit: boolean
  /** Whether loading failed. */
  hasLoadError: boolean
  /** Formats an ISO time for display. */
  formatDateTime: (value: string) => string
  /** Translator. */
  t: (key: MessageKey) => string
  /** Reloads the candidates. */
  onReload: () => void
  /** Dismisses one candidate. */
  onDismiss: (candidate: ProjectDecisionCandidate) => Promise<void>
}

/** Message key of each candidate source. */
const kindLabels: Readonly<Record<ProjectDecisionCandidate['kind'], MessageKey>> = {
  'slack-message': 'projects.decisionLog.candidates.kind.slack',
  'github-document': 'projects.decisionLog.candidates.kind.github',
}

/**
 * Lists the decision candidates found in Slack and GitHub, each with record and dismiss actions.
 * Nothing is shown while there are no candidates, so the records tab stays quiet.
 *
 * @param props - Candidates, permission, and handlers.
 * @returns The candidates section, or nothing when there is nothing to check.
 */
export function ProjectDecisionCandidatesPanel({
  accessToken,
  project,
  candidates,
  truncated = false,
  canEdit,
  hasLoadError,
  formatDateTime,
  t,
  onReload,
  onDismiss,
}: ProjectDecisionCandidatesPanelProps) {
  const [pendingId, setPendingId] = useState<string>()
  const [dismissError, setDismissError] = useState(false)
  if (!hasLoadError && (!candidates || candidates.length === 0)) return null
  return (
    <section
      aria-labelledby="project-decision-candidates-title"
      className="grid content-start gap-3 rounded-md border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] p-4"
      data-testid="project-decision-candidates"
    >
      <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-decision-candidates-title">
        {t('projects.decisionLog.candidates.title')}
        {candidates ? <span className="ml-2 text-sm font-medium text-fg-505967">{candidates.length}{truncated ? '+' : ''}</span> : null}
      </h2>
      {hasLoadError ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.decisionLog.candidates.error.loading')}</p>
          <button className="workbench-button-secondary min-h-11 px-4" type="button" onClick={onReload}>
            {t('projects.decisionLog.reload')}
          </button>
        </div>
      ) : null}
      {dismissError ? (
        <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.decisionLog.candidates.error.dismissing')}</p>
      ) : null}
      {candidates && candidates.length > 0 ? (
        <ul aria-label={t('projects.decisionLog.candidates.title')} className="grid gap-2">
          {candidates.map((candidate) => (
            <li
              className="grid gap-2 rounded-md border border-tone-d3d8df bg-surface p-3"
              data-testid="project-decision-candidate"
              key={candidate.id}
            >
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-fg-505967">
                <span className="rounded bg-[var(--workbench-surface-muted)] px-1.5 py-0.5">{t(kindLabels[candidate.kind])}</span>
                {candidate.place ? <span>{candidate.place}</span> : null}
                {candidate.authorName ? <span>{candidate.authorName}</span> : null}
                <time dateTime={candidate.occurredAt}>{formatDateTime(candidate.occurredAt)}</time>
              </p>
              <p className="text-sm font-semibold text-fg-1c1d1f [overflow-wrap:anywhere]">{candidate.title}</p>
              {candidate.text !== candidate.title ? (
                <p className="line-clamp-3 whitespace-pre-line text-sm text-fg-505967 [overflow-wrap:anywhere]">{candidate.text}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                {canEdit ? (
                  <RecordDecisionButton
                    accessToken={accessToken}
                    className="workbench-button-secondary min-h-11 px-4"
                    createPrefill={() => ({
                      title: candidate.title,
                      content: candidate.text,
                      decidedAt: candidate.occurredAt,
                      sources: [{ url: candidate.url, label: candidate.place ?? t(kindLabels[candidate.kind]) }],
                    })}
                    defaultProject={project}
                    draftKey={`decision-candidate:${candidate.id}`}
                    label={t('projects.decisionLog.candidates.record')}
                    lockProject
                    origin="project"
                    projects={[project]}
                    t={t}
                    onRecorded={onReload}
                  />
                ) : null}
                {canEdit ? (
                  <button
                    className="workbench-button-secondary min-h-11 px-4"
                    disabled={pendingId === candidate.id}
                    type="button"
                    onClick={() => {
                      setPendingId(candidate.id)
                      setDismissError(false)
                      onDismiss(candidate)
                        .catch(() => setDismissError(true))
                        .finally(() => setPendingId(undefined))
                    }}
                  >
                    {t('projects.decisionLog.candidates.dismiss')}
                  </button>
                ) : null}
                <a
                  className="inline-flex min-h-11 items-center px-2 text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
                  href={candidate.url}
                  rel="noreferrer noopener"
                  target="_blank"
                >
                  {t('projects.decisionLog.candidates.open')}
                </a>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

/** Props of the self-loading decision candidates section. */
export type ProjectDecisionCandidatesSectionProps = Omit<
  ProjectDecisionCandidatesPanelProps,
  'candidates' | 'truncated' | 'canEdit' | 'hasLoadError' | 'onReload' | 'onDismiss'
> & {
  /** Whether loading is allowed for the current session. */
  enabled: boolean
  /** Whether this session may change content at all, for example while online. */
  canMutate: boolean
}

/**
 * Connects the decision candidates list to its query and dismiss request.
 *
 * @param props - Session, Project, and formatting.
 * @returns The candidates section.
 */
export function ProjectDecisionCandidatesSection({ enabled, canMutate, ...props }: ProjectDecisionCandidatesSectionProps) {
  const { accessToken, project } = props
  const query = useProjectDecisionCandidates(accessToken, project.teamId, project.id, enabled)
  return (
    <ProjectDecisionCandidatesPanel
      {...props}
      canEdit={canMutate && query.data?.canEdit === true}
      hasLoadError={Boolean(query.error)}
      onReload={() => void query.mutate()}
      onDismiss={async (candidate) => {
        if (!accessToken) throw new Error('Signed out.')
        await dismissProjectDecisionCandidate(accessToken, project.teamId, project.id, candidate.id)
        await query.mutate((current) => current
          ? { ...current, candidates: current.candidates.filter((item) => item.id !== candidate.id) }
          // More candidates than were shown are read again, so they replace the dismissed ones.
          : current, { revalidate: query.data?.truncated === true })
      }}
      {...(query.data ? { candidates: query.data.candidates, truncated: query.data.truncated } : {})}
    />
  )
}
