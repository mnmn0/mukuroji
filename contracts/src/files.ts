import type { AgentRunArtifactStatus } from './agent-run-artifact-statuses'
import type { FileScanStatus } from './request-intake'

/**
 * File を関連付ける resource 種別です。
 */
export type FileAttachmentTargetType = 'work-item' | 'comment' | 'project'

/**
 * Browser で位置付き preview を提供できる media 種別です。
 */
export type FilePreviewKind = 'image' | 'pdf' | 'video' | 'none'

/**
 * File version の API 表現です。
 */
export type FileVersion = {
  /**
   * File version ID です。
   */
  id: string
  /**
   * 同一 File 内で単調増加する version 番号です。
   */
  number: number
  /**
   * 利用者へ表示する file 名です。
   */
  fileName: string
  /**
   * Upload 時に検証した media type です。
   */
  contentType: string
  /**
   * Object の byte 数です。
   */
  sizeBytes: number
  /**
   * Object scan の現在状態です。
   */
  scanStatus: FileScanStatus
  /**
   * Browser preview の種別です。
   */
  previewKind: FilePreviewKind
  /**
   * Version を作成した Workspace member key です。
   */
  createdByMemberKey: string
  /**
   * Version 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * S3 upload を検証した日時です。
   */
  verifiedAt?: string
}

/**
 * File 単位で現在 user に許可された操作です。
 */
export type FileAttachmentCapabilities = {
  /**
   * Clean な version の download URL を発行できるかどうかです。
   */
  canDownload: boolean
  /**
   * 新しい version を upload できるかどうかです。
   */
  canUploadVersion: boolean
  /**
   * File を soft delete できるかどうかです。
   */
  canDelete: boolean
  /**
   * Version に位置付き annotation を追加できるかどうかです。
   */
  canAnnotate: boolean
  /**
   * Version の approval を依頼できるかどうかです。
   */
  canRequestApproval: boolean
}

/**
 * Work Item、comment、project に関連付けた File です。
 */
export type FileAttachment = {
  /**
   * File ID です。
   */
  id: string
  /**
   * File の表示名です。
   */
  name: string
  /**
   * File を関連付けた resource 種別です。
   */
  targetType: FileAttachmentTargetType
  /**
   * Work Item、comment、project の公開 ID です。
   */
  targetId: string
  /**
   * 保存済み version 数です。
   */
  versionCount: number
  /**
   * 新しい順に並べた version 一覧です。
   */
  versions: FileVersion[]
  /**
   * 現在の version です。
   */
  currentVersion: FileVersion
  /**
   * File 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * File 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
  /**
   * Soft delete された日時です。
   */
  deletedAt?: string
  /**
   * 認証済み Workspace guest への read が明示的に許可されているかどうかです。
   */
  guestAccess?: boolean
  /**
   * Retention 後に物理削除できる日時です。
   */
  retentionUntil?: string
  /**
   * 現在 version に残る未解決 annotation の件数です。一覧 API だけが返します。
   */
  unresolvedAnnotationCount?: number
  /**
   * 現在 user に許可された操作です。
   */
  capabilities: FileAttachmentCapabilities
}

/**
 * Preview 上の annotation 位置です。
 */
export type AnnotationAnchor = {
  /**
   * Anchor を解釈する preview 種別です。
   */
  kind: 'image' | 'pdf' | 'video'
  /**
   * Image/PDF 幅に対する 0..1 の X 座標です。
   */
  x?: number
  /**
   * Image/PDF 高さに対する 0..1 の Y 座標です。
   */
  y?: number
  /**
   * PDF の 1 始まり page 番号です。
   */
  pageNumber?: number
  /**
   * Video 内の millisecond 単位の位置です。
   */
  timecodeMs?: number
}

/**
 * Annotation 単位で現在 user に許可された操作です。
 */
export type FileAnnotationCapabilities = {
  /**
   * Annotation を resolve / reopen できるかどうかです。
   */
  canResolve: boolean
  /**
   * Annotation を削除できるかどうかです。作成者だけに許可します。
   */
  canDelete: boolean
}

/**
 * File version preview 上の位置付き review comment です。
 */
export type FileAnnotation = {
  /**
   * Annotation ID です。
   */
  id: string
  /**
   * 対象 File ID です。
   */
  fileId: string
  /**
   * 対象 version ID です。
   */
  versionId: string
  /**
   * Preview 上の位置です。
   */
  anchor: AnnotationAnchor
  /**
   * Markdown source の review comment です。
   */
  bodyMarkdown: string
  /**
   * 作成者の Workspace member key です。
   */
  authorMemberKey: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * Resolve された日時です。
   */
  resolvedAt?: string
  /**
   * Resolve した Workspace member key です。
   */
  resolvedByMemberKey?: string
  /**
   * 現在 user に許可された操作です。
   */
  capabilities: FileAnnotationCapabilities
}

/**
 * Reviewer 個人の判断状態です。
 */
export type ApprovalReviewerStatus = 'pending' | 'approved' | 'rejected' | 'changes-requested'

/**
 * Approval request 全体の状態です。
 */
export type ApprovalRequestStatus = ApprovalReviewerStatus | 'cancelled'

/**
 * Approval が判断対象にする resource の種別です。
 */
export type ApprovalSubjectType = 'file-version' | 'work-item' | 'document-version'

/**
 * Approval request を作成した主体の種別です。
 */
export type ApprovalRequesterKind = 'member' | 'service'

/**
 * Approval reviewer の現在状態です。
 */
export type ApprovalReviewer = {
  /**
   * Reviewer の Workspace member key です。
   */
  memberKey: string
  /**
   * Reviewer の判断状態です。
   */
  status: ApprovalReviewerStatus
  /**
   * 最後に判断した日時です。
   */
  decidedAt?: string
  /**
   * 判断時に添えた comment です。
   */
  comment?: string
}

/**
 * Approval 単位で現在 user に許可された操作です。
 */
export type ApprovalCapabilities = {
  /**
   * 現在 user が reviewer decision を保存できるかどうかです。
   */
  canDecide: boolean
  /**
   * Approval request を cancel できるかどうかです。
   */
  canCancel: boolean
}

/**
 * Approval request が判断対象にする resource です。
 */
type ApprovalSubject =
  | {
      /**
       * File version approval を示します。
       */
      subjectType: Extract<ApprovalSubjectType, 'file-version'>
      /**
       * 対象 File ID です。
       */
      fileId: string
      /**
       * 対象 version ID です。
       */
      versionId: string
      /**
       * File version subject では指定しません。
       */
      documentId?: never
    }
  | {
      /**
       * Work Item approval を示します。
       */
      subjectType: Extract<ApprovalSubjectType, 'work-item'>
      /**
       * Work Item subject では指定しません。
       */
      fileId?: never
      /**
       * Work Item subject では指定しません。
       */
      versionId?: never
      /**
       * Work Item subject では指定しません。
       */
      documentId?: never
    }
  | {
      /**
       * 名前を付けて固定した Document version の approval を示します。
       */
      subjectType: Extract<ApprovalSubjectType, 'document-version'>
      /**
       * Document version subject では指定しません。
       */
      fileId?: never
      /**
       * 対象 Document ID です。
       */
      documentId: string
      /**
       * 対象 Document version ID（`<documentId>:<revision>`）です。
       */
      versionId: string
    }

/**
 * Work Item 自体、特定 File version、または固定した Document version に対する approval request です。
 */
export type ApprovalRequest = ApprovalSubject & {
  /**
   * Approval ID です。
   */
  id: string
  /**
   * Reviewer Inbox から遷移する Team ID です。
   */
  teamId?: string
  /**
   * Reviewer Inbox から遷移する Work Item ID です。
   */
  issueId?: string
  /**
   * 現在の認可を再検証する assigned Project ID です。
   */
  projectId?: string
  /**
   * Optimistic concurrency に使う revision です。
   */
  revision: number
  /**
   * Approval 全体の状態です。
   */
  status: ApprovalRequestStatus
  /**
   * Reviewer と個別判断です。
   */
  reviewers: ApprovalReviewer[]
  /**
   * 判断期限の ISO 8601 timestamp です。
   */
  dueAt: string
  /**
   * Request 作成者の Workspace member key です。
   */
  requestedByMemberKey: string
  /**
   * Requester が Workspace member か automation などの service かを示します。
   */
  requestedByKind: ApprovalRequesterKind
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
  /**
   * Approval 完了日時です。
   */
  completedAt?: string
  /**
   * File version subject に残る未解決 annotation の件数です。scope の一覧 API だけが返します。
   */
  unresolvedAnnotationCount?: number
  /**
   * 現在 user に許可された操作です。
   */
  capabilities: ApprovalCapabilities
}

/**
 * Project の成果物一覧で表示する、現在 version の承認状態です。
 * `none` は現在 version に承認依頼がない（または取り消された）ことを表します。
 */
export type ProjectDeliverableApprovalState =
  | 'none'
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'changes-requested'

/**
 * Project の成果物一覧の承認状態による絞り込みです。`unapproved` は `approved` 以外を返します。
 *
 * 承認は file と固定した版にだけあるため、pull request の行は `all` と `unapproved` でだけ返り、
 * `pending` と `approved` では返りません。
 */
export type ProjectDeliverableApprovalFilter =
  | 'all'
  | 'unapproved'
  | 'pending'
  | 'approved'

/**
 * 成果物の種別です。
 *
 * - `file`: Project または Work Item に添付した file。
 * - `document-version`: Project の Document の、名前を付けて固定した version。
 * - `pull-request`: Work Item の Agent Run が報告した pull request。
 */
export type ProjectDeliverableKind = 'file' | 'document-version' | 'pull-request'

/**
 * Project の成果物一覧の種別による絞り込みです。`all` はすべての種別を返します。
 */
export type ProjectDeliverableKindFilter = 'all' | ProjectDeliverableKind

/**
 * 成果物一覧の 1 page で読む Work Item 数の既定値です。
 */
export const PROJECT_DELIVERABLE_PAGE_DEFAULT_LIMIT = 50

/**
 * 成果物一覧の 1 page で読む Work Item 数の上限です。
 */
export const PROJECT_DELIVERABLE_PAGE_MAX_LIMIT = 100

/**
 * 成果物一覧の 1 page 目で読む Project の Document 数の上限です。
 */
export const PROJECT_DELIVERABLE_DOCUMENT_LIMIT = 50

/**
 * Project の Document を集めるために読む Document 一覧の page 数の上限です。Document 一覧は
 * Workspace 全体の partition を読んでから Project で絞るため、Project の Document が
 * {@link PROJECT_DELIVERABLE_DOCUMENT_LIMIT} 件そろうまで cursor を追います。
 */
export const PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT = 10

/**
 * 1 つの Document から返す、固定した version の数の上限です。
 */
export const PROJECT_DELIVERABLE_PINNED_VERSION_LIMIT = 20

/**
 * 1 つの Work Item から返す pull request の数の上限です。
 */
export const PROJECT_DELIVERABLE_PULL_REQUEST_LIMIT = 5

/**
 * 成果物を所有する resource です。
 */
export type ProjectDeliverableOwner =
  | {
      /**
       * Project に直接添付した file を示します。
       */
      kind: 'project'
      /**
       * Project を所有する Team ID です。
       */
      teamId: string
      /**
       * Project ID です。
       */
      projectId: string
    }
  | {
      /**
       * Work Item（またはその comment）が持つ成果物を示します。
       */
      kind: 'work-item'
      /**
       * Work Item を所有する Team ID です。
       */
      teamId: string
      /**
       * Work Item ID です。
       */
      issueId: string
      /**
       * 表示用の Work Item key です。
       */
      key?: string
      /**
       * Work Item のタイトルです。
       */
      title: string
    }

/**
 * 成果物一覧の 1 行が種別によらず持つ項目です。
 */
export type ProjectDeliverableFields = {
  /**
   * 成果物を所有する Project または Work Item です。固定した版は Document の scope である
   * Project を持ち主にします。
   */
  owner: ProjectDeliverableOwner
  /**
   * 一覧の並び順に使う、成果物が今の状態になった日時です。File は更新日、固定した版は固定した
   * 日時、pull request は merge・作成・報告のうち分かる最新の日時です。
   */
  updatedAt: string
  /**
   * この成果物が寄与する Milestone ID です。File と pull request は添付先 Work Item の、固定した版は
   * 承認を依頼した Work Item の Milestone link から決めます。link がないときはありません。
   */
  milestoneId?: string
}

/**
 * Project または Work Item に添付した file の行です。
 */
export type ProjectFileDeliverable = ProjectDeliverableFields & {
  /**
   * File の行であることを示します。
   */
  kind: 'file'
  /**
   * 成果物の file です。`unresolvedAnnotationCount` を含みます。
   */
  file: FileAttachment
  /**
   * 現在 version の承認状態です。
   */
  approvalState: ProjectDeliverableApprovalState
  /**
   * 承認状態を決めた approval request の ID です。
   */
  approvalId?: string
  /**
   * 現在 version に残る未解決 annotation の件数です。
   */
  unresolvedAnnotationCount: number
}

/**
 * Project の Document の、名前を付けて固定した version の行です。
 */
export type ProjectDocumentVersionDeliverable = ProjectDeliverableFields & {
  /**
   * 固定した版の行であることを示します。
   */
  kind: 'document-version'
  /**
   * Version を所有する Document ID です。
   */
  documentId: string
  /**
   * Document のタイトルです。
   */
  title: string
  /**
   * Document 内で一意な version ID です。
   */
  versionId: string
  /**
   * Version を作成した Document revision です。
   */
  revision: number
  /**
   * 固定した版に付けた名前です。
   */
  name: string
  /**
   * 版を固定した日時です。
   */
  pinnedAt: string
  /**
   * この版の承認状態です。承認依頼がない（または取り消された）ときは `none` です。
   */
  approvalState: ProjectDeliverableApprovalState
  /**
   * 承認状態を決めた approval request の ID です。
   */
  approvalId?: string
}

/**
 * Work Item の Agent Run が報告した pull request の行です。merge は GitHub で行うため、承認状態は
 * 持たず、pull request の状態だけを返します。
 */
export type ProjectPullRequestDeliverable = ProjectDeliverableFields & {
  /**
   * Pull request の行であることを示します。
   */
  kind: 'pull-request'
  /**
   * 報告した pull request と、Mukuroji が確かめた状態です。
   */
  status: AgentRunArtifactStatus
  /**
   * 報告に付いていた表示用の label です。
   */
  title?: string
  /**
   * Pull request を報告した report の保存日時です。
   */
  reportedAt: string
}

/**
 * Project の成果物一覧の 1 行です。
 */
export type ProjectDeliverable =
  | ProjectFileDeliverable
  | ProjectDocumentVersionDeliverable
  | ProjectPullRequestDeliverable

/**
 * Project の成果物一覧の page です。
 */
export type ProjectDeliverablePage = {
  /**
   * この page の成果物です。`updatedAt` の新しい順に並びます。
   */
  deliverables: ProjectDeliverable[]
  /**
   * 続きの page を読む opaque cursor です。
   */
  nextCursor?: string
  /**
   * 固定した版を全部は返せなかったときだけ `true` です。Project の Document が
   * {@link PROJECT_DELIVERABLE_DOCUMENT_LIMIT} 件を超える、Document 一覧を
   * {@link PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT} page 読んでも終わらない、または 1 つの
   * Document の固定した版が読み取りの上限に達した場合に付きます。読み取りの上限に達したことを
   * 完了として隠さないための印で、一覧が不完全であることを画面に伝えます。固定した版は 1 page 目
   * だけで読むため、この項目も 1 page 目にだけ付きます。
   */
  pinnedVersionsTruncated?: true
  /**
   * 固定した版の承認が属する Work Item を読み取りの上限まで読んだため、承認の状態を確かめられ
   * なかった版があるときだけ `true` です。その版は「未依頼」と区別できないため、画面は承認の
   * 状態が一部不完全であることを伝えます。固定した版と同じく 1 page 目にだけ付きます。
   */
  pinnedVersionApprovalsTruncated?: true
  /**
   * この page のどれかの Work Item で、Run の報告を読み取りの上限まで読んでも PR が
   * {@link PROJECT_DELIVERABLE_PULL_REQUEST_LIMIT} 件に届かず、まだ読んでいない古い報告が
   * 残ったときだけ `true` です。その Work Item の PR が一覧から漏れている可能性を画面に伝えます。
   */
  pullRequestsTruncated?: true
}

/**
 * How many active Workspace members are checked for one page of a Project file approval reviewer
 * candidate list. Each member costs a membership and an access read, so one request is bounded
 * instead of fanning out over every member of a large Workspace. A Workspace with more active
 * members than this returns {@link ProjectFileApprovalReviewerCandidates.nextCursor} to read on.
 */
export const PROJECT_FILE_APPROVAL_REVIEWER_CANDIDATE_SCAN_LIMIT = 100

/**
 * One member who can be named as the reviewer of a Project file approval request: an active
 * Workspace member who can read and approve the Project's files.
 */
export type ProjectFileApprovalReviewerCandidate = {
  /** Stable member key the approval request names as a reviewer. */
  memberKey: string
  /** Member's email address, shown when they have no display name. */
  email: string
  /** Member's display name, when the membership carries one. */
  name?: string
}

/**
 * The reviewers a Project file approval request may name. The list holds no other Workspace
 * member, so requesting an approval needs no Workspace member-list permission.
 */
export type ProjectFileApprovalReviewerCandidates = {
  /** Members who can review the Project's files, ordered by member key. */
  reviewers: ProjectFileApprovalReviewerCandidate[]
  /**
   * Cursor of the next page, present only when active members remain unchecked past
   * {@link PROJECT_FILE_APPROVAL_REVIEWER_CANDIDATE_SCAN_LIMIT}. The request form reads every
   * page, so a reviewer late in member-key order is still offered.
   */
  nextCursor?: string
}
