import type { DocumentNode, ProjectDecisionEntry } from '@mukuroji/contracts'
import { Link } from 'react-router'
import type { ProjectActionItem } from '../../documents/model/projectActionItems'
import type { MessageKey } from '../../shared/i18n/i18n'
import { createDocumentPath } from '../../shared/routing/paths'

/** Load state of one part of the documents tab. */
export type ProjectDocumentsLoadState = 'loading' | 'error' | 'ready'

/** Props of a Project's documents tab. */
export type ProjectDocumentsViewProps = {
  /** Open checklist items in the Project's recent pages. */
  actionItems: readonly ProjectActionItem[]
  /** Load state of the action items. */
  actionItemsState: ProjectDocumentsLoadState
  /** Pages that could not be read or were left out, so some action items may be missing. */
  missingActionItemPages: number
  /** Pages whose read failed, which reading again may bring back. */
  failedActionItemPages: number
  /** Active decisions recorded from Documents of the Project, newest first. */
  decisions: readonly ProjectDecisionEntry[]
  /** Whether reading the decisions failed, so decisions from Documents may be missing. */
  decisionsFailed: boolean
  /** Whether the decisions are still being read for the first time. */
  decisionsLoading: boolean
  /** Documents of the Project the viewer can read. */
  documents: readonly DocumentNode[]
  /** Load state of the Documents. */
  documentsState: ProjectDocumentsLoadState
  /** Whether more Documents can be read. */
  hasMoreDocuments: boolean
  /** Whether more Documents are being read. */
  isLoadingMoreDocuments: boolean
  /** Today as `YYYY-MM-DD`, to mark overdue items. */
  today: string
  /** Returns the display name of a member key. */
  memberLabel: (memberKey: string) => string
  /** Formats an ISO time as a date. */
  formatDate: (value: string) => string
  /** Link to a Work Item, from its canonical ID. */
  workItemPath: (workItemId: string) => string
  /** Creates a page in the Project; absent when the viewer cannot. */
  onCreatePage?: () => void
  /** Whether a page is being created. */
  isCreatingPage: boolean
  /** Opens the Work Item dialog for an action item. */
  onMakeWorkItem: (item: ProjectActionItem) => void
  /** Reads more Documents. */
  onLoadMoreDocuments: () => void
  /** Reads everything again after a failure. */
  onRetry: () => void
  /** Reads the action items again after some pages failed. */
  onRetryActionItems: () => void
  /** Reads the decisions again after a failure. */
  onRetryDecisions: () => void
  /** Translator. */
  t: (key: MessageKey) => string
}

/** Kinds of Document listed on the tab, in the order the list names them. */
const kindLabels: Readonly<Record<DocumentNode['kind'], MessageKey>> = {
  folder: 'documents.kind.folder',
  page: 'documents.kind.page',
  template: 'documents.kind.template',
  whiteboard: 'documents.kind.whiteboard',
}

/**
 * Renders a Project's documents tab. What the Documents are waiting on comes first: open action
 * items, which can become Work Items in place, and the decisions recorded from them. The Project's
 * Documents follow, most recently updated first.
 *
 * @param props - Action items, decisions, Documents, and handlers.
 * @returns The documents tab content.
 */
export function ProjectDocumentsView({
  actionItems,
  actionItemsState,
  missingActionItemPages,
  failedActionItemPages,
  decisions,
  decisionsFailed,
  decisionsLoading,
  documents,
  documentsState,
  hasMoreDocuments,
  isLoadingMoreDocuments,
  today,
  memberLabel,
  formatDate,
  workItemPath,
  onCreatePage,
  isCreatingPage,
  onMakeWorkItem,
  onLoadMoreDocuments,
  onRetry,
  onRetryActionItems,
  onRetryDecisions,
  t,
}: ProjectDocumentsViewProps) {
  const sortedDocuments = [...documents]
    .filter((document) => !document.archivedAt)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const hasPending = actionItems.length > 0 || decisions.length > 0
  return (
    <div className="grid gap-4" data-testid="project-documents">
      {actionItemsState === 'error' || documentsState === 'error' ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.documentsTab.error')}</p>
          <button className="workbench-button-secondary min-h-11 px-4" type="button" onClick={onRetry}>
            {t('projects.decisionLog.reload')}
          </button>
        </div>
      ) : null}

      {actionItemsState === 'loading' && documentsState === 'ready' ? (
        <p className="text-sm text-fg-505967" data-testid="project-documents-action-items-loading" role="status">
          {t('projects.documentsTab.actionItemsLoading')}
        </p>
      ) : null}

      {hasPending ? (
        <section
          aria-labelledby="project-documents-pending-title"
          className="grid gap-3 rounded-md border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] p-4"
          data-testid="project-documents-pending"
        >
          <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-documents-pending-title">
            {t('projects.documentsTab.pending')}
          </h2>
          {actionItems.length > 0 ? (
            <div className="grid gap-2">
              <h3 className="text-sm font-semibold text-fg-505967">
                {t('projects.documentsTab.actionItems')} {actionItems.length}
              </h3>
              <ul className="grid gap-2">
                {actionItems.map((item) => {
                  const overdue = item.dueDate !== undefined && item.dueDate < today
                  return (
                    <li
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-tone-d3d8df bg-surface p-3"
                      data-testid="project-documents-action-item"
                      key={`${item.documentId}:${item.blockId}:${item.itemId}`}
                    >
                      <div className="grid min-w-0 gap-1">
                        <p className="text-sm font-semibold text-fg-1c1d1f [overflow-wrap:anywhere]">{item.text}</p>
                        <p className="flex flex-wrap gap-x-2 text-xs font-medium text-fg-505967">
                          <Link className="underline-offset-2 hover:underline" to={createDocumentPath(item.documentId)}>
                            {item.documentTitle}
                          </Link>
                          <span>{item.assigneeMemberKey ? memberLabel(item.assigneeMemberKey) : t('projects.documentsTab.noOwner')}</span>
                          {item.dueDate ? (
                            <span className={overdue ? 'font-semibold text-fg-red-700' : undefined}>
                              {overdue ? `${t('projects.documentsTab.overdue')} ` : ''}{item.dueDate}
                            </span>
                          ) : null}
                        </p>
                      </div>
                      {item.workItemId ? (
                        <Link
                          className="workbench-button-secondary inline-flex min-h-11 items-center px-4"
                          to={workItemPath(item.workItemId)}
                        >
                          {t('projects.documentsTab.openWorkItem')}
                        </Link>
                      ) : item.canEditDocument ? (
                        <button
                          className="workbench-button-secondary min-h-11 px-4"
                          data-testid="project-documents-make-work-item"
                          type="button"
                          onClick={() => onMakeWorkItem(item)}
                        >
                          {t('projects.documentsTab.makeWorkItem')}
                        </button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </div>
          ) : null}
          {decisions.length > 0 ? (
            <div className="grid gap-2">
              <h3 className="text-sm font-semibold text-fg-505967">{t('projects.documentsTab.decisions')}</h3>
              <ul className="grid gap-2">
                {decisions.map((decision) => {
                  const source = decision.sources?.[0]
                  return (
                    <li className="grid gap-1 rounded-md border border-tone-d3d8df bg-surface p-3" key={decision.id}>
                      <p className="text-sm font-semibold text-fg-1c1d1f [overflow-wrap:anywhere]">{decision.title}</p>
                      <p className="flex flex-wrap gap-x-2 text-xs font-medium text-fg-505967">
                        <time dateTime={decision.decidedAt}>{formatDate(decision.decidedAt)}</time>
                        {source ? (
                          <a className="underline-offset-2 hover:underline" href={source.url}>
                            {source.label ?? source.url}
                          </a>
                        ) : null}
                      </p>
                    </li>
                  )
                })}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      {decisionsLoading ? (
        <p className="text-sm text-fg-505967" data-testid="project-documents-decisions-loading" role="status">
          {t('projects.documentsTab.decisionsLoading')}
        </p>
      ) : null}

      {decisionsFailed ? (
        <div className="flex flex-wrap items-center gap-3" data-testid="project-documents-decisions-error">
          <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.documentsTab.decisionsError')}</p>
          <button className="workbench-button-secondary min-h-11 px-4" type="button" onClick={onRetryDecisions}>
            {t('projects.decisionLog.reload')}
          </button>
        </div>
      ) : null}

      {actionItemsState === 'ready' && hasMoreDocuments ? (
        // The tree is read in ID order, so pages not read yet may hold newer action items.
        <p className="text-xs font-medium text-fg-505967" data-testid="project-documents-action-items-unscanned">
          {t('projects.documentsTab.actionItemsUnscanned')}
        </p>
      ) : null}

      {actionItemsState === 'ready' && missingActionItemPages > 0 ? (
        <div className="flex flex-wrap items-center gap-3" data-testid="project-documents-action-items-partial">
          <p className="text-xs font-medium text-fg-505967">
            {t('projects.documentsTab.actionItemsPartial').replace('{count}', String(missingActionItemPages))}
          </p>
          {failedActionItemPages > 0 ? (
            <button className="workbench-button-secondary min-h-11 px-4" type="button" onClick={onRetryActionItems}>
              {t('projects.decisionLog.reload')}
            </button>
          ) : null}
        </div>
      ) : null}

      <section aria-labelledby="project-documents-list-title" className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-documents-list-title">
            {t('projects.documentsTab.list')}
          </h2>
          {onCreatePage ? (
            <button
              className="workbench-button-primary min-h-11 px-4"
              data-testid="project-documents-create-page"
              disabled={isCreatingPage}
              type="button"
              onClick={onCreatePage}
            >
              {t('projects.documentsTab.createPage')}
            </button>
          ) : null}
        </div>
        {documentsState === 'loading' && sortedDocuments.length === 0 ? (
          <p className="text-sm font-medium text-fg-505967" role="status">{t('projects.documentsTab.loading')}</p>
        ) : null}
        {documentsState === 'ready' && sortedDocuments.length === 0 ? (
          <p className="text-sm font-medium text-fg-505967">
            {t(hasMoreDocuments ? 'projects.documentsTab.noneReadYet' : 'projects.documentsTab.empty')}
          </p>
        ) : null}
        {sortedDocuments.length > 0 ? (
          <ul className="grid divide-y divide-tone-d3d8df rounded-md border border-tone-d3d8df bg-surface">
            {sortedDocuments.map((document) => (
              <li key={document.id}>
                <Link
                  className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 hover:bg-[var(--workbench-surface-muted)]"
                  data-testid="project-documents-row"
                  to={createDocumentPath(document.id)}
                >
                  <span className="min-w-0 text-sm font-semibold text-fg-1c1d1f [overflow-wrap:anywhere]">{document.title}</span>
                  <span className="flex gap-2 text-xs font-medium text-fg-505967">
                    <span>{t(kindLabels[document.kind])}</span>
                    <time dateTime={document.updatedAt}>{formatDate(document.updatedAt)}</time>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
        {hasMoreDocuments ? (
          <button
            className="workbench-button-secondary min-h-11 w-fit px-4"
            disabled={isLoadingMoreDocuments}
            type="button"
            onClick={onLoadMoreDocuments}
          >
            {t('projects.documentsTab.more')}
          </button>
        ) : null}
      </section>
    </div>
  )
}
