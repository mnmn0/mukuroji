import type {
  AgentRunArtifactStatus,
  FileScanStatus,
  ProjectDeliverable,
  ProjectDeliverableApprovalState,
  ProjectDeliverableKind,
} from '@mukuroji/contracts'
import { escapeSpreadsheetCell } from '../../shared/lib/spreadsheetCell'

/**
 * Column headers and value labels of the Project deliverables CSV.
 */
export type ProjectDeliverableCsvLabels = {
  /**
   * Column headers, in column order.
   */
  headers: {
    /** Deliverable kind column. */
    kind: string
    /** Deliverable name column. */
    name: string
    /** Owner column. */
    owner: string
    /** Version column. */
    version: string
    /** Scan state column. */
    scan: string
    /** Approval state column. */
    approval: string
    /** Pull request state column. */
    pullRequest: string
    /** Unresolved annotation count column. */
    annotations: string
    /** Update time column. */
    updatedAt: string
  }
  /**
   * Names a deliverable kind.
   *
   * @param kind - Deliverable kind.
   * @returns The kind label.
   */
  kind: (kind: ProjectDeliverableKind) => string
  /**
   * Names the owner of a deliverable.
   *
   * @param owner - Project or Work Item that holds the deliverable.
   * @returns The owner label.
   */
  owner: (owner: ProjectDeliverable['owner']) => string
  /**
   * Names a scan state.
   *
   * @param status - Scan state of the current version.
   * @returns The scan label.
   */
  scan: (status: FileScanStatus) => string
  /**
   * Names an approval state.
   *
   * @param state - Approval state of the file or pinned version.
   * @returns The approval label.
   */
  approval: (state: ProjectDeliverableApprovalState) => string
  /**
   * Names the state of a reported pull request.
   *
   * @param status - Verification of the reported pull request.
   * @returns The pull request state label.
   */
  pullRequest: (status: AgentRunArtifactStatus) => string
}

/**
 * Names the Work Item that holds a deliverable as `KEY title`, or the title alone without a key.
 *
 * @param owner - Work Item owner.
 * @returns The Work Item label.
 */
export function formatDeliverableWorkItemLabel(
  owner: Extract<ProjectDeliverable['owner'], { kind: 'work-item' }>,
) {
  return owner.key ? `${owner.key} ${owner.title}` : owner.title
}

/**
 * Builds the stable list key of one deliverable row.
 *
 * @param deliverable - Deliverable row.
 * @returns A key unique within the page.
 */
export function createProjectDeliverableKey(deliverable: ProjectDeliverable) {
  const owner = deliverable.owner.kind === 'project' ? 'project' : deliverable.owner.issueId
  switch (deliverable.kind) {
    case 'file':
      return `file:${owner}:${deliverable.file.id}`
    case 'document-version':
      return `document-version:${deliverable.documentId}:${deliverable.versionId}`
    case 'pull-request':
      return `pull-request:${owner}:${deliverable.status.url}`
  }
}

/**
 * Names a deliverable: the file name, the Document title, or the pull request's label.
 *
 * @param deliverable - Deliverable row.
 * @returns The name shown in the list and the CSV.
 */
export function describeProjectDeliverableName(deliverable: ProjectDeliverable) {
  switch (deliverable.kind) {
    case 'file':
      return deliverable.file.name
    case 'document-version':
      return deliverable.title
    case 'pull-request':
      return deliverable.title ?? `${deliverable.status.repository} #${deliverable.status.number}`
  }
}

/**
 * Names the version of a deliverable: the file's version number, the pinned version's name, or
 * the pull request's number.
 *
 * @param deliverable - Deliverable row.
 * @returns The version shown in the list and the CSV.
 */
export function describeProjectDeliverableVersion(deliverable: ProjectDeliverable) {
  switch (deliverable.kind) {
    case 'file':
      return `v${deliverable.file.currentVersion.number}`
    case 'document-version':
      return deliverable.name
    case 'pull-request':
      return `#${deliverable.status.number}`
  }
}

/**
 * Builds the link that opens a deliverable: the Document page at the pinned version, or the pull
 * request on its provider. A file is opened from the files list, so it has no link here.
 *
 * @param deliverable - Deliverable row.
 * @returns The link, or `undefined` when the row has none.
 */
export function createProjectDeliverableLink(deliverable: ProjectDeliverable): {
  /** Link target. */
  href: string
  /** Whether the link leaves Mukuroji. */
  external: boolean
} | undefined {
  if (deliverable.kind === 'document-version') {
    return {
      href: createDocumentVersionReviewPath(deliverable.documentId, deliverable.versionId),
      external: false,
    }
  }
  return deliverable.kind === 'pull-request'
    ? { href: deliverable.status.url, external: true }
    : undefined
}

/**
 * Builds the Document page path that opens a version's review.
 *
 * @param documentId - Document that owns the version.
 * @param versionId - Version to open.
 * @returns The Document path with the version review deep link.
 */
export function createDocumentVersionReviewPath(documentId: string, versionId: string) {
  const query = new URLSearchParams({ context: 'versions', versionId })
  return `/documents/${encodeURIComponent(documentId)}?${query.toString()}`
}

/**
 * Counts the deliverables whose receipt is a decision: files and pinned Document versions. Pull
 * requests are left out, because merging stays on the provider.
 *
 * @param deliverables - Rows of every loaded page.
 * @returns The number of approved rows and the number that can be approved.
 */
export function countApprovedProjectDeliverables(deliverables: readonly ProjectDeliverable[]) {
  const approvable = deliverables.filter((deliverable) => deliverable.kind !== 'pull-request')
  return {
    approved: approvable.filter((deliverable) => deliverable.approvalState === 'approved').length,
    approvable: approvable.length,
  }
}

/**
 * Builds the CSV export of Project deliverables, with a header row and CRLF line ends. A column
 * that does not apply to a row's kind is left empty.
 *
 * @param deliverables - Rows to export, in export order.
 * @param labels - Column headers and value labels.
 * @returns CSV text.
 */
export function createProjectDeliverablesCsv(
  deliverables: readonly ProjectDeliverable[],
  labels: ProjectDeliverableCsvLabels,
): string {
  const { headers } = labels
  const rows = [
    [
      headers.kind,
      headers.name,
      headers.owner,
      headers.version,
      headers.scan,
      headers.approval,
      headers.pullRequest,
      headers.annotations,
      headers.updatedAt,
    ],
    ...deliverables.map((deliverable) => [
      labels.kind(deliverable.kind),
      describeProjectDeliverableName(deliverable),
      labels.owner(deliverable.owner),
      describeProjectDeliverableVersion(deliverable),
      deliverable.kind === 'file' ? labels.scan(deliverable.file.currentVersion.scanStatus) : '',
      deliverable.kind === 'pull-request' ? '' : labels.approval(deliverable.approvalState),
      deliverable.kind === 'pull-request' ? labels.pullRequest(deliverable.status) : '',
      deliverable.kind === 'file' ? String(deliverable.unresolvedAnnotationCount) : '',
      deliverable.updatedAt,
    ]),
  ]
  return `${rows.map((row) => row.map(toCsvCell).join(',')).join('\r\n')}\r\n`
}

/**
 * Quotes one CSV cell after escaping a leading formula character for spreadsheets.
 *
 * @param value - Cell text.
 * @returns The quoted cell.
 */
function toCsvCell(value: string) {
  return `"${escapeSpreadsheetCell(value).replaceAll('"', '""')}"`
}
