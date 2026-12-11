import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import type {
  AgentRunArtifactStatus,
  FileScanStatus,
  ProjectDeliverable,
  ProjectDeliverableApprovalFilter,
  ProjectDeliverableApprovalState,
  ProjectDeliverableKindFilter,
} from '@mukuroji/contracts'
import { createTranslator, type Locale } from '../../shared/i18n/i18n'
import {
  countApprovedProjectDeliverables,
  createProjectDeliverableKey,
  createProjectDeliverableLink,
  createProjectDeliverablesCsv,
  describeProjectDeliverableName,
  describeProjectDeliverableVersion,
  formatDeliverableWorkItemLabel,
} from '../model/projectDeliverables'
import type { ProjectDeliverablesController } from '../queries/useProjectDeliverables'

const approvalFilters: readonly ProjectDeliverableApprovalFilter[] = ['all', 'unapproved', 'pending', 'approved']

const kindFilters: readonly ProjectDeliverableKindFilter[] = ['all', 'file', 'document-version', 'pull-request']

/**
 * Props of {@link ProjectDeliverablesPanel}.
 */
export type ProjectDeliverablesPanelProps = {
  /**
   * Deliverables list state and actions.
   */
  controller: ProjectDeliverablesController
  /**
   * Display locale.
   */
  locale: Locale
  /**
   * Base name of the exported CSV file, without the extension.
   */
  exportFileName: string
  /**
   * Offers CSV text as a file download.
   *
   * @param csv - CSV text.
   * @param fileName - Offered file name.
   */
  onDownloadCsv: (csv: string, fileName: string) => void
  /**
   * Receives the error a CSV export failed with, or `undefined` when an export starts, so the
   * page can send an expired session to sign-in.
   */
  onExportErrorChange?: (error: unknown) => void
}

/**
 * Lists a Project's deliverables in one list: its files and its readable Work Items' attachments,
 * the pinned versions of its Documents, and the pull requests its Agent Runs reported. Receiving a
 * deliverable is the approval shown here; merging a pull request stays on the provider.
 *
 * @param props - List controller, locale, CSV export, and export error handler.
 * @returns The deliverables section.
 */
export function ProjectDeliverablesPanel({
  controller,
  exportFileName,
  locale,
  onDownloadCsv,
  onExportErrorChange,
}: ProjectDeliverablesPanelProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [isExporting, setIsExporting] = useState(false)
  const [exportFailed, setExportFailed] = useState(false)
  const [exportIncomplete, setExportIncomplete] = useState(false)
  const { filters } = controller

  /** Reads every page with the current filters and offers them as CSV. */
  const exportCsv = async () => {
    setIsExporting(true)
    setExportFailed(false)
    setExportIncomplete(false)
    onExportErrorChange?.(undefined)
    try {
      const { deliverables, isIncomplete } = await controller.loadAll()
      onDownloadCsv(createProjectDeliverablesCsv(deliverables, {
        headers: {
          kind: t('files.deliverables.column.kind'),
          name: t('files.deliverables.column.name'),
          owner: t('files.deliverables.column.owner'),
          version: t('files.deliverables.column.version'),
          scan: t('files.deliverables.column.scan'),
          approval: t('files.deliverables.column.approval'),
          pullRequest: t('files.deliverables.column.pullRequest'),
          annotations: t('files.deliverables.column.annotations'),
          updatedAt: t('files.deliverables.column.updated'),
        },
        kind: (kind) => t(`files.deliverables.kind.${kind}`),
        owner: (owner) => owner.kind === 'project'
          ? t('files.deliverables.owner.project')
          : formatDeliverableWorkItemLabel(owner),
        scan: (status) => t(`files.scan.${status}`),
        approval: (state) => t(`files.deliverables.approval.${state}`),
        pullRequest: (status) => t(resolvePullRequestStateKey(status)),
      }), `${exportFileName}.csv`)
      setExportIncomplete(isIncomplete)
    } catch (error) {
      console.error('Project deliverables export failed:', error)
      setExportFailed(true)
      onExportErrorChange?.(error)
    } finally {
      setIsExporting(false)
    }
  }

  return (
    <section
      aria-labelledby="project-deliverables-title"
      className="mt-3 rounded-xl border border-[var(--workbench-border)] bg-surface"
      data-testid="project-deliverables"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--workbench-border)] px-5 py-4">
        <h2 className="workbench-eyebrow min-w-0 text-[var(--workbench-muted)]" id="project-deliverables-title">
          {t('files.deliverables.title')}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs font-semibold text-[var(--workbench-text)]">
            {t('files.deliverables.kindFilter.label')}
            <select
              className="workbench-input h-8 px-2 text-xs"
              onChange={(event) => {
                const next = kindFilters.find((filter) => filter === event.target.value)
                if (next) controller.setFilters({ ...filters, kind: next })
              }}
              value={filters.kind}
            >
              {kindFilters.map((filter) => (
                <option key={filter} value={filter}>
                  {t(filter === 'all' ? 'files.deliverables.kindFilter.all' : `files.deliverables.kind.${filter}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-xs font-semibold text-[var(--workbench-text)]">
            {t('files.deliverables.filter.label')}
            <select
              className="workbench-input h-8 px-2 text-xs"
              onChange={(event) => {
                const next = approvalFilters.find((filter) => filter === event.target.value)
                if (next) controller.setFilters({ ...filters, approval: next })
              }}
              value={filters.approval}
            >
              {approvalFilters.map((filter) => (
                <option key={filter} value={filter}>{t(`files.deliverables.filter.${filter}`)}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-[var(--workbench-text)]">
            <input
              checked={filters.unresolvedOnly}
              onChange={(event) => controller.setFilters({ ...filters, unresolvedOnly: event.target.checked })}
              type="checkbox"
            />
            {t('files.deliverables.unresolvedOnly')}
          </label>
          <button
            className="workbench-button-secondary h-8 px-3 text-xs disabled:opacity-50"
            disabled={isExporting || controller.isLoading || !controller.isScoped}
            onClick={() => void exportCsv()}
            type="button"
          >
            {t(isExporting ? 'files.deliverables.exporting' : 'files.deliverables.exportCsv')}
          </button>
        </div>
      </div>
      {exportFailed ? (
        <p className="px-5 pt-3 text-sm font-semibold text-fg-red-700" role="alert">
          {t('files.deliverables.exportError')}
        </p>
      ) : null}
      {exportIncomplete ? (
        <p
          className="px-5 pt-3 text-sm font-semibold text-[var(--workbench-text)]"
          data-testid="deliverables-export-incomplete"
          role="status"
        >
          {t('files.deliverables.exportIncomplete')}
        </p>
      ) : null}
      <ProjectDeliverablesBody controller={controller} locale={locale} t={t} />
    </section>
  )
}

/**
 * Renders the loading, error, empty, or table state of the deliverables list, with a note when a
 * read bound left pinned Document versions out of the page.
 *
 * @param props - List controller, locale, and translator.
 * @returns The list body.
 */
function ProjectDeliverablesBody({
  controller,
  locale,
  t,
}: {
  /** Deliverables list state and actions. */
  controller: ProjectDeliverablesController
  /** Display locale. */
  locale: Locale
  /** Translator of the display locale. */
  t: ReturnType<typeof createTranslator>
}) {
  if (!controller.isScoped) {
    return <p className="px-5 py-4 text-sm font-medium text-[var(--workbench-muted)]">{t('files.deliverables.selectTeam')}</p>
  }
  if (controller.isLoading) {
    return <p className="px-5 py-4 text-sm font-medium text-[var(--workbench-muted)]">{t('files.deliverables.loading')}</p>
  }
  if (controller.hasError && controller.deliverables.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-3 px-5 py-4" role="alert">
        <p className="text-sm font-semibold text-fg-red-700">{t('files.deliverables.error')}</p>
        <button
          className="workbench-button-secondary h-8 px-3 text-xs"
          onClick={() => void controller.refresh()}
          type="button"
        >
          {t('files.deliverables.retry')}
        </button>
      </div>
    )
  }
  const { approvable, approved } = countApprovedProjectDeliverables(controller.deliverables)

  return (
    <div className="px-5 py-4">
      {controller.hasTruncatedPinnedVersions ? (
        <p
          className="mb-3 text-sm font-medium text-[var(--workbench-muted)]"
          data-testid="deliverables-pinned-versions-truncated"
        >
          {t('files.deliverables.pinnedVersionsTruncated')}
        </p>
      ) : null}
      {controller.hasTruncatedPinnedVersionApprovals ? (
        <p
          className="mb-3 text-sm font-medium text-[var(--workbench-muted)]"
          data-testid="deliverables-pinned-version-approvals-truncated"
        >
          {t('files.deliverables.pinnedVersionApprovalsTruncated')}
        </p>
      ) : null}
      {controller.hasTruncatedPullRequests ? (
        <p
          className="mb-3 text-sm font-medium text-[var(--workbench-muted)]"
          data-testid="deliverables-pull-requests-truncated"
        >
          {t('files.deliverables.pullRequestsTruncated')}
        </p>
      ) : null}
      {controller.deliverables.length === 0 ? (
        // A page can match nothing while later pages still hold matching rows (the server filters
        // within each page), so "none" is said only once every page has been read.
        <p className="text-sm font-medium text-[var(--workbench-muted)]" data-testid="deliverables-empty">
          {t(controller.hasMore ? 'files.deliverables.emptySoFar' : 'files.deliverables.empty')}
        </p>
      ) : (
        <>
          <p className="mb-3 text-sm font-semibold text-[var(--workbench-text)]" data-testid="deliverables-approved-count">
            {t('files.deliverables.approvedCount')}
            {' '}
            <span className="tabular-nums">{approved}</span>
            {' / '}
            <span className="tabular-nums">{approvable}</span>
          </p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--workbench-border)] text-xs font-semibold text-[var(--workbench-muted)]">
                  <th className="py-2 pr-3" scope="col">{t('files.deliverables.column.kind')}</th>
                  <th className="py-2 pr-3" scope="col">{t('files.deliverables.column.name')}</th>
                  <th className="py-2 pr-3" scope="col">{t('files.deliverables.column.owner')}</th>
                  <th className="py-2 pr-3" scope="col">{t('files.deliverables.column.state')}</th>
                  <th className="py-2" scope="col">{t('files.deliverables.column.updated')}</th>
                </tr>
              </thead>
              <tbody>
                {controller.deliverables.map((deliverable) => (
                  <ProjectDeliverableRow
                    deliverable={deliverable}
                    key={createProjectDeliverableKey(deliverable)}
                    locale={locale}
                    t={t}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {controller.hasError && controller.deliverables.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-3" role="alert">
          <p className="text-sm font-semibold text-fg-red-700">{t('files.deliverables.error')}</p>
          {/* The loaded rows stay; the retry re-reads every loaded page. */}
          <button
            className="workbench-button-secondary h-8 px-3 text-xs"
            onClick={() => void controller.refresh()}
            type="button"
          >
            {t('files.deliverables.retry')}
          </button>
        </div>
      ) : null}
      {controller.hasMore ? (
        <div className="mt-3 flex items-center gap-3">
          <button
            className="workbench-button-secondary h-8 px-3 text-xs disabled:opacity-50"
            disabled={controller.isLoadingMore}
            onClick={controller.loadMore}
            type="button"
          >
            {t(controller.isLoadingMore ? 'files.deliverables.loadingMore' : 'files.deliverables.loadMore')}
          </button>
          <p className="text-xs font-medium text-[var(--workbench-muted)]">{t('files.deliverables.moreHint')}</p>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Renders one deliverable row: its kind, its name with the version it names, its owner, the
 * states that apply to its kind, and when it reached that state.
 *
 * @param props - Deliverable, locale, and translator.
 * @returns The table row.
 */
function ProjectDeliverableRow({
  deliverable,
  locale,
  t,
}: {
  /** Deliverable shown by the row. */
  deliverable: ProjectDeliverable
  /** Display locale. */
  locale: Locale
  /** Translator of the display locale. */
  t: ReturnType<typeof createTranslator>
}) {
  const { owner } = deliverable
  const name = describeProjectDeliverableName(deliverable)
  const link = createProjectDeliverableLink(deliverable)
  return (
    <tr
      className="border-b border-[var(--workbench-border)] last:border-b-0"
      data-testid={`deliverable-${createProjectDeliverableKey(deliverable)}`}
    >
      <td className="py-2 pr-3">
        <span className="workbench-badge whitespace-nowrap">{t(`files.deliverables.kind.${deliverable.kind}`)}</span>
      </td>
      <td className="max-w-[18rem] py-2 pr-3">
        <span className="block truncate font-semibold text-[var(--workbench-text)]" title={name}>
          {link === undefined ? name : <DeliverableLink href={link.href} external={link.external} label={name} />}
        </span>
        <span className="block truncate text-xs text-[var(--workbench-muted)]">
          {describeProjectDeliverableVersion(deliverable)}
        </span>
      </td>
      <td className="max-w-[16rem] py-2 pr-3 text-[var(--workbench-text)]">
        <span className="block truncate">
          {owner.kind === 'project' ? t('files.deliverables.owner.project') : formatDeliverableWorkItemLabel(owner)}
        </span>
      </td>
      <td className="py-2 pr-3">
        <span className="flex flex-wrap items-center gap-1.5">
          {deliverable.kind === 'pull-request' ? (
            <span className={resolvePullRequestBadgeClassName(deliverable.status)}>
              {t(resolvePullRequestStateKey(deliverable.status))}
            </span>
          ) : (
            <span className={resolveApprovalStateBadgeClassName(deliverable.approvalState)}>
              {t(`files.deliverables.approval.${deliverable.approvalState}`)}
            </span>
          )}
          {deliverable.kind === 'file' ? (
            <>
              <span className={resolveScanBadgeClassName(deliverable.file.currentVersion.scanStatus)}>
                {t(`files.scan.${deliverable.file.currentVersion.scanStatus}`)}
              </span>
              {deliverable.unresolvedAnnotationCount > 0 ? (
                <span className="workbench-badge-warning">
                  {t('files.deliverables.openComments')}
                  {' '}
                  <span className="tabular-nums">{deliverable.unresolvedAnnotationCount}</span>
                </span>
              ) : null}
            </>
          ) : null}
        </span>
      </td>
      <td className="py-2 tabular-nums text-[var(--workbench-muted)]">{formatDeliverableDate(deliverable.updatedAt, locale)}</td>
    </tr>
  )
}

/**
 * Renders the link of a deliverable: a Document version inside Mukuroji, or a pull request on its
 * provider in a new tab.
 *
 * @param props - Link target, whether it leaves Mukuroji, and the link text.
 * @returns The link.
 */
function DeliverableLink({
  external,
  href,
  label,
}: {
  /** Whether the link leaves Mukuroji. */
  external: boolean
  /** Link target. */
  href: string
  /** Link text. */
  label: string
}) {
  if (external) {
    return (
      <a className="underline" href={href} rel="noreferrer noopener" target="_blank">{label}</a>
    )
  }
  return <Link className="underline" to={href}>{label}</Link>
}

/**
 * Picks the badge style of a scan state.
 *
 * @param status - Scan state.
 * @returns The badge class name.
 */
function resolveScanBadgeClassName(status: FileScanStatus) {
  if (status === 'available') return 'workbench-badge-success'
  if (status === 'blocked' || status === 'failed') return 'workbench-badge-danger'
  return 'workbench-badge-warning'
}

/**
 * Picks the badge style of an approval state.
 *
 * @param state - Approval state.
 * @returns The badge class name.
 */
function resolveApprovalStateBadgeClassName(state: ProjectDeliverableApprovalState) {
  if (state === 'approved') return 'workbench-badge-success'
  if (state === 'rejected' || state === 'changes-requested') return 'workbench-badge-danger'
  return state === 'pending' ? 'workbench-badge-warning' : 'workbench-badge'
}

/**
 * Picks the message of a reported pull request's state. An unverified artifact stays the agent's
 * own claim, so it is shown as unconfirmed instead of a provider state.
 *
 * @param status - Verification of the reported pull request.
 * @returns The message key of the state.
 */
function resolvePullRequestStateKey(status: AgentRunArtifactStatus) {
  const state = status.verification === 'verified' ? status.pullRequest?.state : undefined
  if (state === undefined) return 'files.deliverables.pullRequest.unverified' as const
  return `files.deliverables.pullRequest.${state}` as const
}

/**
 * Picks the badge style of a reported pull request's state.
 *
 * @param status - Verification of the reported pull request.
 * @returns The badge class name.
 */
function resolvePullRequestBadgeClassName(status: AgentRunArtifactStatus) {
  const state = status.verification === 'verified' ? status.pullRequest?.state : undefined
  if (state === 'merged') return 'workbench-badge-success'
  if (state === 'closed') return 'workbench-badge-danger'
  return state === 'open' ? 'workbench-badge-warning' : 'workbench-badge'
}

/**
 * Formats an update time as a local date.
 *
 * @param value - ISO 8601 timestamp.
 * @param locale - Display locale.
 * @returns The formatted date, or the raw value when it is not a date.
 */
function formatDeliverableDate(value: string, locale: Locale) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(locale)
}
