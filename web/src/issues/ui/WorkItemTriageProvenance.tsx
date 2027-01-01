import type { TriageEntry, TriageSourceKind, WorkItemTriageContextSnapshot } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import { createTeamTriagePath } from '../../shared/routing/paths'
import { useTriageWorkItemSources } from '../../triage/queries/useTriageQueries'

/** Props for the Triage provenance of one Work Item. */
type WorkItemTriageProvenanceProps = {
  /** Team that owns the Work Item and its Triage entries. */
  teamId: string
  /** Triage entry the Work Item was created from, if any. */
  sourceTriageEntryId?: string
  /** Triage entries linked to the Work Item after it was created, read so far. */
  reverseSources: readonly TriageEntry[]
  /** Whether the linked entries could not be read. */
  sourcesFailed: boolean
  /** Reads the linked entries again after a failed read; without it no retry is offered. */
  onRetrySources?: () => void
  /** Whether more linked entries remain to be read. */
  hasMoreSources: boolean
  /** Whether the next page of linked entries is being read. */
  isLoadingMoreSources: boolean
  /** Reads the next page of linked entries. */
  onLoadMoreSources: () => void
  /** Context retained from Triage entries merged into the Work Item. */
  triageContextSnapshots: readonly WorkItemTriageContextSnapshot[]
  /** Translates one message key. */
  t: (key: MessageKey) => string
}

/** Props for the Triage provenance that reads the linked entries itself. */
type WorkItemTriageProvenanceContainerProps = Pick<
  WorkItemTriageProvenanceProps,
  'sourceTriageEntryId' | 'teamId' | 'triageContextSnapshots' | 't'
> & {
  /** Access token the linked entries are read with. */
  accessToken?: string
  /** Work Item whose linked entries are read. */
  workItemId: string
}

/**
 * Reads the Triage entries linked to a Work Item and shows its Triage provenance. Render it only
 * for members who may open Team Triage.
 *
 * @param props - Work Item, its Triage context, and the translator.
 * @returns The provenance sections.
 */
export function WorkItemTriageProvenanceContainer({
  accessToken,
  workItemId,
  ...props
}: WorkItemTriageProvenanceContainerProps) {
  const { data: pages, error, isValidating, mutate, setSize, size } = useTriageWorkItemSources(
    accessToken,
    props.teamId,
    workItemId,
  )
  return (
    <WorkItemTriageProvenance
      {...props}
      hasMoreSources={Boolean(pages?.at(-1)?.nextCursor)}
      isLoadingMoreSources={Boolean(pages && size > pages.length && isValidating)}
      onLoadMoreSources={() => void setSize(size + 1)}
      onRetrySources={() => void mutate()}
      reverseSources={pages
        ?.flatMap((page) => page.entries)
        .filter((entry) => entry.id !== props.sourceTriageEntryId) ?? []}
      sourcesFailed={Boolean(error)}
    />
  )
}

/**
 * Shows where a Work Item came from in Team Triage: the entry it was created from, the entries
 * linked to it later, and the context kept from merged entries.
 *
 * @param props - Triage sources of the Work Item and the translator.
 * @returns The provenance sections, empty when the Work Item has no Triage source.
 */
export function WorkItemTriageProvenance({
  teamId,
  sourceTriageEntryId,
  reverseSources,
  sourcesFailed,
  onRetrySources,
  hasMoreSources,
  isLoadingMoreSources,
  onLoadMoreSources,
  triageContextSnapshots,
  t,
}: WorkItemTriageProvenanceProps) {
  return (
    <>
      {sourceTriageEntryId ? (
        <a
          className="inline-flex text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline"
          data-testid="work-item-triage-source"
          href={createTeamTriagePath(teamId, sourceTriageEntryId)}
        >
          {t('tasks.detail.openTriageSource')}
        </a>
      ) : null}
      {reverseSources.length > 0 || sourcesFailed ? (
        <section
          className="rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] px-3 py-2.5"
          data-testid="work-item-triage-sources"
        >
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--workbench-muted)]">
            {t('tasks.detail.triageSources.title')}
          </p>
          <ul className="mt-2 grid gap-2">
            {reverseSources.map((entry) => (
              <li key={entry.id}>
                <a
                  className="text-xs font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline"
                  href={createTeamTriagePath(teamId, entry.id)}
                >
                  {entry.sourcePreview.title || t(resolveTriageSourceMessageKey(entry.source.kind))}
                </a>
              </li>
            ))}
          </ul>
          {sourcesFailed ? (
            // A first read that failed leaves no page to load more from, so the retry lives here.
            <div className="mt-2 flex flex-wrap items-center gap-2" role="alert">
              <p className="text-xs text-fg-red-700">{t('tasks.detail.triageSources.error')}</p>
              {onRetrySources ? (
                <button
                  className="workbench-button-secondary min-h-9 px-3 text-xs"
                  data-testid="work-item-triage-sources-retry"
                  onClick={onRetrySources}
                  type="button"
                >
                  {t('tasks.detail.triageSources.retry')}
                </button>
              ) : null}
            </div>
          ) : null}
          {hasMoreSources ? (
            <button
              className="workbench-button-secondary mt-3 min-h-9 px-3 text-xs"
              disabled={isLoadingMoreSources}
              onClick={onLoadMoreSources}
              type="button"
            >
              {isLoadingMoreSources ? t('tasks.detail.triageSources.loadingMore') : t('tasks.detail.triageSources.loadMore')}
            </button>
          ) : null}
        </section>
      ) : null}
      {triageContextSnapshots.length > 0 ? (
        <section
          className="rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] px-3 py-2.5"
          data-testid="work-item-triage-context"
        >
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--workbench-muted)]">
            {t('tasks.detail.triageContext.title')}
          </p>
          <ul className="mt-2 grid gap-2">
            {triageContextSnapshots.map((snapshot) => (
              <li className="text-xs leading-5 text-[var(--workbench-muted)]" key={snapshot.triageEntryId}>
                <a
                  className="font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline"
                  href={createTeamTriagePath(teamId, snapshot.triageEntryId)}
                >
                  {t(resolveTriageSourceMessageKey(snapshot.sourceKind))}
                </a>
                <span>
                  {' · '}
                  {t('tasks.detail.triageContext.counts')
                    .replace('{comments}', String(snapshot.commentMetadataCount))
                    .replace('{attachments}', String(snapshot.attachmentMetadataCount))
                    .replace('{watchers}', String(snapshot.watcherMetadataCount))}
                </span>
                <span className="block">
                  {t(resolveTriageContextAvailabilityMessageKey(snapshot.availability))}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}

/**
 * Resolves one provider-neutral Triage source kind to an existing localized label.
 *
 * @param sourceKind - Source channel retained by the Triage entry.
 * @returns The message key for the source label.
 */
function resolveTriageSourceMessageKey(sourceKind: TriageSourceKind): MessageKey {
  if (sourceKind === 'manual-handoff') return 'triage.source.manualHandoff'
  if (sourceKind === 'agent-run') return 'triage.source.agentRun'
  return `triage.source.${sourceKind}`
}

/**
 * Resolves a retained-context disclosure level to a concise localized explanation.
 *
 * @param availability - Permission-safe context level committed during the merge.
 * @returns The matching message key.
 */
function resolveTriageContextAvailabilityMessageKey(
  availability: WorkItemTriageContextSnapshot['availability'],
): MessageKey {
  if (availability === 'summary-metadata') return 'tasks.detail.triageContext.availability.summaryMetadata'
  if (availability === 'counts-only') return 'tasks.detail.triageContext.availability.countsOnly'
  if (availability === 'restricted') return 'tasks.detail.triageContext.availability.restricted'
  return 'tasks.detail.triageContext.availability.redacted'
}
