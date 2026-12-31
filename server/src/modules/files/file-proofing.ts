import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectAttributesCommand,
  GetObjectTaggingCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  type Tag,
} from '@aws-sdk/client-s3'
import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type QueryCommandInput,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createHash } from 'node:crypto'
import {
  APPROVAL_MAX_REVIEWERS,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  type AnnotationAnchor,
  type ApprovalRequest,
  type ApprovalRequestStatus,
  type ApprovalReviewer,
  type ApprovalReviewerStatus,
  type ApprovalSummary,
  type FileAnnotation,
  type FileAttachment,
  type FileAttachmentCapabilities,
  type FileAttachmentTargetType,
  type FilePreviewKind,
  type FileScanStatus,
  type FileTypeRejection,
  type FileTypeRejectionReason,
  type FileVersion,
  type ProjectDeliverableApprovalState,
  type WorkflowStatusCategory,
  type WorkspaceFileTypeSettings,
  DEFAULT_WORKSPACE_FILE_TYPE_SETTINGS,
  isFileTypeAllowed,
  listAllowedFileTypes,
  resolveFileType,
} from '@mukuroji/contracts'
import {
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
  type MutationAuditContext,
} from '../audit'
import {
  createDynamoDbClient as createConfiguredDynamoDbClient,
  createPlanningRevisionFenceWriterDynamoDbDocumentClient,
  shouldBootstrapLocalDynamoDb,
} from '../../infrastructure/aws/dynamodb-client'
import { FILE_UPLOAD_MAX_SIZE_BYTES } from '../file-upload-policy'
import { PLANNING_STORAGE_SCHEMA_VERSION } from '../planning'
import type { ScannedFileVersionOutcome } from './application/file-scan-results'
import { isMissingFileObjectVersionError } from './file-object-errors'
import {
  isInlineImageFileContentType,
  isInlineSafeFileContentType,
  isInlineVideoFileContentType,
  normalizeFileContentType,
} from './file-content-type'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { createAwsSdkClient } from '../../infrastructure/aws/aws-sdk-client'

/** Re-exports the production File upload ceiling for existing Files consumers. */
export { FILE_UPLOAD_MAX_SIZE_BYTES } from '../file-upload-policy'

/** 一つの approval request に指定できる reviewer 上限です。 */
export const FILE_APPROVAL_MAX_REVIEWERS = APPROVAL_MAX_REVIEWERS

/** Approval decision comment 一件の最大文字数です。 */
export const FILE_APPROVAL_COMMENT_MAX_LENGTH = 2_000

/** GuardDuty が object tag に保存する malware scan status key です。 */
export const GUARDDUTY_SCAN_STATUS_TAG = 'GuardDutyMalwareScanStatus'

/** Physical Planning META key that serializes canonical Work Item projections. */
const PLANNING_META_RECORD_KEY = 'META'
/** Most keys DynamoDB BatchGetItem accepts in one request. */
const BATCH_GET_MAX_KEYS = 100

/** DynamoDB reverse index used for direct File ID evidence resolution. */
const FILE_ID_INDEX_NAME = 'FileIdIndex'

/**
 * Creates the Planning META update for a canonical Work Item transition.
 *
 * Like every canonical Work Item write, it also counts the advance in `sourceRevisionCount`.
 *
 * @param planningTableName - Optional Planning table configured for the runtime.
 * @param workspaceId - Workspace whose canonical Work Item projection changes.
 * @param updatedAt - Mutation timestamp written to Planning META.
 * @returns A transaction update, or undefined when Planning storage is not configured.
 */
function createPlanningRevisionIncrementTransactionItem(
  planningTableName: string | undefined,
  workspaceId: string,
  updatedAt: string,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined {
  if (!planningTableName) return undefined
  return {
    Update: {
      TableName: planningTableName,
      Key: { workspaceId: `FENCE#${workspaceId}`, recordKey: PLANNING_META_RECORD_KEY },
      UpdateExpression:
        'SET #entryType = if_not_exists(#entryType, :entryType), ' +
        '#schemaVersion = if_not_exists(#schemaVersion, :schemaVersion), ' +
        '#updatedAt = :updatedAt ADD #revision :increment, #sourceRevisionCount :increment',
      ConditionExpression:
        '(attribute_not_exists(#entryType) AND ' +
        'attribute_not_exists(#schemaVersion) AND attribute_not_exists(#revision)) OR (' +
        '#entryType = :entryType AND #schemaVersion = :schemaVersion AND ' +
        'attribute_exists(#revision))',
      ExpressionAttributeNames: {
        '#entryType': 'entryType',
        '#schemaVersion': 'schemaVersion',
        '#updatedAt': 'updatedAt',
        '#revision': 'revision',
        '#sourceRevisionCount': 'sourceRevisionCount',
      },
      ExpressionAttributeValues: {
        ':entryType': 'planning-meta',
        ':schemaVersion': PLANNING_STORAGE_SCHEMA_VERSION,
        ':updatedAt': updatedAt,
        ':increment': 1,
      },
    },
  }
}

/** File proofing API が扱う安定 error です。 */
/** Options of a file access request. */
export type FileAccessOptions = {
  /** Refuses the access with `409 FileVersionConflict` unless the version is the file's current version. */
  requireCurrentVersion?: boolean
}

export class FileProofingError extends Error {
  /** HTTP response に対応する status code です。 */
  readonly status: number

  /** Client が分岐できる安定 error code です。 */
  readonly code: string

  /** `415 FileTypeNotAllowed` で返す拒否理由と Workspace が受け付ける種別です。 */
  readonly fileTypeRejection?: FileTypeRejection

  /** File proofing error を作成します。 */
  constructor(
    status: number,
    code: string,
    message: string,
    options?: ErrorOptions & {
      /** `415 FileTypeNotAllowed` の拒否理由と受け付ける種別です。 */
      fileTypeRejection?: FileTypeRejection
    },
  ) {
    super(message, options)
    this.name = 'FileProofingError'
    this.status = status
    this.code = code
    if (options?.fileTypeRejection) {
      this.fileTypeRejection = options.fileTypeRejection
    }
  }
}

/** Workspace が受け付ける File 種別を読む port です。 */
export type FileTypeSettingsSource = {
  /**
   * Workspace の File 種別設定を読みます。
   *
   * @param workspaceId - Canonical Workspace ID.
   * @returns 設定。保存していない Workspace は既定値。
   */
  readFileTypeSettings(workspaceId: string): Promise<WorkspaceFileTypeSettings>
}

/** File attachment を保存する Team scoped resource です。 */
export type FileProofingScope = {
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** Resource を所有する Team ID です。 */
  teamId: string
  /** Scope 種別です。 */
  kind: 'work-item' | 'project'
  /** Work Item scope の ID です。 */
  issueId?: string
  /** Project scope の ID です。 */
  projectId?: string
  /** 保存済み comment へ直接添付する場合の comment ID です。 */
  commentId?: string
}

/** File API で認可済みの actor context です。 */
export type FileProofingActor = {
  /** Workspace member key または service identity です。 */
  memberKey: string
  /** Human member と service actor を区別します。 */
  kind?: 'member' | 'service'
  /** Guest role かどうかです。 */
  guest: boolean
  /** Scope へ content を追加・review できるかどうかです。 */
  canWrite: boolean
  /** Scope の file を削除・外部共有できるかどうかです。 */
  canManage: boolean
}

/** 新規 file または version upload session の入力です。 */
export type CreateFileUploadInput = {
  /** Browser が送信する file 名です。 */
  fileName: string
  /** Browser が送信する MIME type です。 */
  contentType: string
  /** Browser が送信する byte 数です。 */
  sizeBytes: number
  /** 認証済み guest にも read を許可するかどうかです。 */
  guestAccess?: boolean
}

/** Object storage へ直接 PUT するための短命接続情報です。 */
export type PresignedPutUpload = {
  /** 署名付き upload URL です。 */
  url: string
  /** Upload に使う HTTP method です。 */
  method: 'PUT'
  /** 署名対象になった allowlist header です。 */
  headers: Record<string, string>
  /** URL 有効期限の ISO 8601 timestamp です。 */
  expiresAt: string
  /** Session が許可する最大 byte 数です。 */
  maxSizeBytes: number
}

/** File metadata と direct upload URL をまとめた session です。 */
export type FileUploadSession = {
  /** 作成または更新対象の file です。 */
  file: FileAttachment
  /** 今回 upload する version です。 */
  version: FileVersion
  /** Object storage の direct upload 情報です。 */
  upload: PresignedPutUpload
}

/** Preview/download 用の短命 URL です。 */
export type FileVersionAccess = {
  /** 署名付き object URL です。 */
  url: string
  /** URL 有効期限の ISO 8601 timestamp です。 */
  expiresAt: string
}

/** File/approval 一覧と scope capability です。 */
export type FileProofingCollection = {
  /** Scope に添付された file 一覧です。 */
  files: FileAttachment[]
  /** Scope に作成された approval request 一覧です。 */
  approvals: ApprovalRequest[]
  /** Scope 全体の現在 actor capability です。 */
  capabilities: {
    /** 新規 file を upload できるかどうかです。 */
    canUpload: boolean
    /** Approval request を作成できるかどうかです。 */
    canRequestApproval: boolean
    /** 新規 file を Workspace guest と共有できるかどうかです。 */
    canGrantGuestAccess: boolean
  }
}

/** One visible file of a scope with its current-version review state, for the Project deliverables list. */
export type FileDeliverableSummary = {
  /** File metadata projected for the current actor, with the current-version unresolved annotation count. */
  file: FileAttachment
  /** Approval state of the current version. */
  approvalState: ProjectDeliverableApprovalState
  /** Approval request that decided the state, absent when the state is `none`. */
  approvalId?: string
  /** Unresolved annotations left on the current version. */
  unresolvedAnnotationCount: number
}

/** One file resolved through the canonical File ID reverse index. */
export type FileProofingFileLookup = {
  /** File metadata projected for the current actor. */
  file: FileAttachment
  /** Scope that owns the file metadata row. */
  scope: FileProofingScope
}

/** Annotation 作成入力です。 */
export type CreateFileAnnotationInput = {
  /** Preview 内の位置です。 */
  anchor: AnnotationAnchor
  /** Markdown review comment です。 */
  bodyMarkdown: string
}

/** Approval request 作成入力です。 */
export type CreateFileApprovalInput = {
  /** Approval 対象 file ID です。 */
  fileId: string
  /** Approval 対象 version ID です。 */
  versionId: string
  /** Reviewer の Workspace member key 一覧です。 */
  reviewerMemberKeys: string[]
  /** 判断期限の ISO 8601 timestamp です。 */
  dueAt: string
  /** 全員承認後に適用する workflow status ID です。 */
  completionTransition?: string
}

/** Work Item 自体に対する approval request 作成入力です。 */
export type CreateWorkItemApprovalInput = {
  /** Reviewer の Workspace member key 一覧です。 */
  reviewerMemberKeys: string[]
  /** 判断期限の ISO 8601 timestamp です。 */
  dueAt: string
  /** 全員承認後に適用する workflow status ID です。 */
  completionTransition?: string
}

/** 固定した Document version に対する approval request 作成入力です。 */
export type CreateDocumentVersionApprovalInput = {
  /** 対象 Document ID です。 */
  documentId: string
  /** 名前を付けて固定した canonical version ID です。 */
  versionId: string
  /** Reviewer の Workspace member key 一覧です。 */
  reviewerMemberKeys: string[]
  /** 判断期限の ISO 8601 timestamp です。 */
  dueAt: string
}

/** Reviewer decision の入力です。 */
export type CreateFileApprovalDecisionInput = {
  /** Reviewer の判断です。 */
  decision: 'approve' | 'reject' | 'request-changes'
  /** 判断理由として保存する comment です。 */
  comment?: string
  /** Optimistic concurrency に使う approval revision です。 */
  expectedRevision: number
}

/**
 * Update clauses that keep a Work Item's notification schedule index attributes current. The
 * work-items module builds them; this module only appends them to the approval transition.
 */
export type FileApprovalWorkItemIndexUpdate = {
  /** `SET` clauses to append to the Work Item update. */
  setExpressions: readonly string[]
  /** `REMOVE` clauses to append to the Work Item update. */
  removeExpressions: readonly string[]
  /** Expression attribute names used by the clauses. */
  expressionAttributeNames: Readonly<Record<string, string>>
  /** Expression attribute values used by the clauses. */
  expressionAttributeValues: Readonly<Record<string, string>>
}

/** Approval 完了時に適用する検証済み workflow transition です。 */
export type FileApprovalCompletionTransition = {
  /** Configuration workflow 内の遷移先 status ID です。 */
  workflowStatusId: string
  /** List/report の横断集計に利用する標準 status category です。 */
  statusCategory: WorkflowStatusCategory
  /** 遷移先を検証した workflow configuration schema version です。 */
  workflowSchemaVersion: typeof WORK_ITEM_CONFIGURATION_SCHEMA_VERSION
  /** Work Item 更新の optimistic concurrency に使う revision です。 */
  expectedRevision: number
  /**
   * Actual dates the Work Item holds after the transition; absent fields are removed.
   * Omitted when the caller does not track actual dates.
   */
  actualDates?: {
    /** Local date when the Work Item first entered the started or completed category. */
    actualStartDate?: string
    /** Local date of the latest effective completion. */
    actualEndDate?: string
  }
  /**
   * Clauses that move the Work Item to its notification schedule index position after the
   * transition. Omitted when the caller does not maintain the index.
   */
  notificationSchedule?: FileApprovalWorkItemIndexUpdate
  /** Definition の同時変更を検出する DynamoDB ConditionCheck 一覧です。 */
  configurationConditionChecks: NonNullable<TransactWriteCommandInput['TransactItems']>
  /**
   * Approval counts a completion Gate judged before the decision; the decision's summary update
   * commits only while the stored counts still match. Absent when no Gate read approvals.
   */
  expectedApprovalSummary?: ApprovalSummaryCounts
  /**
   * Unconditional items, such as the source requester's completion notification, written last
   * in the same transaction so they commit only with the completion. Absent when there are none.
   */
  completionSideEffectItems?: NonNullable<TransactWriteCommandInput['TransactItems']>
}

/** Approval counts of one Work Item that a completion Gate judges and fences. */
export type ApprovalSummaryCounts = {
  /** Approvals waiting for a decision. */
  pendingCount: number
  /** Approvals that have been approved. */
  approvedCount: number
  /** Approvals whose reviewers requested changes. */
  changesRequestedCount: number
}

/** Approval counts read together with a condition that keeps them unchanged until a commit. */
export type ApprovalSummaryFence = {
  /** Approval counts as read. */
  summary: ApprovalSummary
  /** Condition check that fails when the stored counts change before the transaction commits. */
  conditionCheck: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
}

/** Pending Work Item approval transition reference used by type-change fences. */
export type PendingWorkItemApprovalCompletionTransition = {
  /** Approval identifier. */
  approvalId: string
  /** Approval revision read with the saved transition. */
  revision: number
  /** Workflow status identifier saved for completion. */
  completionTransition: string
  /** Condition check that keeps the approval row unchanged through the type change. */
  conditionCheck: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
}

/** 保存済み遷移先を現在の workflow configuration に対して解決します。 */
export type FileApprovalCompletionTransitionResolver = (
  /** Approval request に保存された workflow status ID です。 */
  completionTransition: string,
) => Promise<FileApprovalCompletionTransition | undefined>

/** Approval request cancel の入力です。 */
export type CancelFileApprovalInput = {
  /** Optimistic concurrency に使う approval revision です。 */
  expectedRevision: number
}

/** Object storage に保存した version の内部参照です。 */
type StoredFileVersion = FileVersion & {
  /** Object storage key です。 */
  objectKey: string
  /** Versioned object storage が返した immutable version ID です。 */
  objectVersionId?: string
  /** Version 作成 request の idempotency fingerprint です。 */
  requestFingerprint?: string
}

/** DynamoDB に保存する file metadata row です。 */
type StoredFileItem = {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'file'
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** Team ID です。 */
  teamId: string
  /** Work Item ID です。 */
  issueId?: string
  /** Project ID です。 */
  projectId?: string
  /** File ID です。 */
  fileId: string
  /** File 作成 request の idempotency fingerprint です。 */
  creationRequestFingerprint?: string
  /** File metadata mutation の optimistic revision です。 */
  revision: number
  /** 現在判断待ちの approval request 数です。 */
  pendingApprovalCount: number
  /** 表示名です。 */
  name: string
  /** Attachment target 種別です。 */
  targetType: FileAttachmentTargetType
  /** Attachment target ID です。 */
  targetId: string
  /** Version 一覧です。 */
  versions: StoredFileVersion[]
  /** Current version ID です。 */
  currentVersionId: string
  /** File 作成者です。 */
  createdByMemberKey: string
  /** Guest read を許可するかどうかです。 */
  guestAccess: boolean
  /** 作成日時です。 */
  createdAt: string
  /** 更新日時です。 */
  updatedAt: string
  /** Soft delete timestamp です。 */
  deletedAt?: string
  /** Retention 終了 timestamp です。 */
  retentionUntil?: string
  /** DynamoDB TTL epoch seconds です。 */
  expiresAt?: number
}

/** DynamoDB に保存する annotation row です。 */
type StoredAnnotationItem = FileAnnotation & {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'annotation'
  /** Annotation 作成 request の idempotency fingerprint です。 */
  requestFingerprint?: string
}

/** DynamoDB に保存する approval row です。 */
type StoredApprovalItem = ApprovalRequest & {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'approval'
  /** Approval が属する Workspace ID です。 */
  workspaceId: string
  /** Approval が属する Team ID です。 */
  teamId: string
  /** Approval が属する Work Item ID です。Project file の approval では持ちません。 */
  issueId?: string
  /** Approval が属する assigned Project ID、または Project file の approval では所有 Project ID です。 */
  projectId?: string
  /** 全員承認後に適用する workflow status ID です。 */
  completionTransition?: string
  /** Approval 作成 request の idempotency fingerprint です。 */
  requestFingerprint?: string
}

/** File ID から approval metadata を直接列挙する逆引き projection row です。 */
type StoredFileApprovalIndexItem = {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'file-approval-index'
  /** 対象 file ID です。 */
  fileId: string
  /** Main approval row の ID です。 */
  approvalId: string
  /** Reviewer projection の sort key に使う期限です。 */
  dueAt: string
  /** Reviewer projection の partition keys に使う member keys です。 */
  reviewerMemberKeys: string[]
  /** Soft delete retention 終了 timestamp です。 */
  retentionUntil?: string
  /** DynamoDB TTL epoch seconds です。 */
  expiresAt?: number
}

/** Pointer rows read per Query when the newest Document approvals are looked up. */
const DOCUMENT_APPROVAL_POINTER_PAGE_SIZE = 100

/** Queries made at most when the newest Document approvals are looked up. */
const DOCUMENT_APPROVAL_POINTER_PAGE_LIMIT = 3

/** Limits a Document approval read to the newest approvals of some versions. */
export type DocumentApprovalReadBounds = {
  /** Versions whose approvals are wanted. */
  versionIds: readonly string[]
  /** Approvals kept at most. */
  limit: number
}

/** The newest approvals of some Document versions, read within fixed bounds. */
export type BoundedDocumentApprovals = {
  /** Matching approvals, newest first, at most the requested limit. */
  approvals: ApprovalRequest[]
  /** False when older matching approvals or unread pointer pages may remain. */
  complete: boolean
}

/** Document ID から approval を列挙する逆引き pointer row です。 */
type StoredDocumentApprovalIndexItem = {
  /** `WORKSPACE#<workspaceId>#DOCUMENT#<documentId>` 形式の partition key です。 */
  scopeKey: string
  /** `APPROVAL#<createdAt>#<approvalId>` 形式の sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'document-approval-index'
  /** 対象 Document ID です。 */
  documentId: string
  /** 対象 Document version ID です。 */
  versionId: string
  /** Main approval row の ID です。 */
  approvalId: string
  /** Main approval row を持つ Work Item scope key です。 */
  sourceScopeKey: string
}

/** How approval rows read through pointers treat a malformed row. */
type ApprovalRowReadOptions = {
  /** Whether a malformed row fails the read with `InvalidApprovalState` instead of being skipped. */
  rejectMalformed?: boolean
}

/** Main approval row を指す pointer です。 */
type ApprovalRowPointer = {
  /** Main approval row を持つ Work Item scope key です。 */
  sourceScopeKey: string
  /** Main approval row の ID です。 */
  approvalId: string
}

/** Reviewer 別 Inbox query 用の approval projection row です。 */
type StoredReviewerApprovalItem = {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'reviewer-approval'
  /** Main approval row の ID です。 */
  approvalId: string
  /** Reviewer Inbox の sort に使う期限です。 */
  dueAt: string
  /** Projection 所有 reviewer です。 */
  reviewerMemberKey: string
  /** Reviewer 自身の判断状態です。 */
  reviewerStatus: ApprovalReviewerStatus
  /** Approval 全体の状態です。 */
  approvalStatus: ApprovalRequestStatus
  /** 元の Work Item scope key です。 */
  sourceScopeKey: string
  /** Projection の TTL です。 */
  expiresAt?: number
}

/** Work Item 一覧向け approval 集計 projection row です。 */
type StoredApprovalSummaryItem = {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: 'APPROVAL_SUMMARY'
  /** Row discriminator です。 */
  entryType: 'approval-summary'
  /** Pending approval 数です。 */
  pendingCount: number
  /** Approved approval 数です。 */
  approvedCount: number
  /** Rejected approval 数です。 */
  rejectedCount: number
  /** Changes requested approval 数です。 */
  changesRequestedCount: number
  /** Pending approval の dueAt set です。 */
  pendingDueAt?: Set<string>
  /** 最終集計日時です。 */
  updatedAt: string
}

/** Approval summary projection の増減値です。 */
type ApprovalSummaryDelta = {
  /** 増減対象 approval ID です。 */
  approvalId: string
  /** Pending count の増減です。 */
  pending: 1 | -1
  /** Approved count の増分です。 */
  approved?: 1
  /** Rejected count の増分です。 */
  rejected?: 1
  /** Changes requested count の増分です。 */
  changesRequested?: 1
  /** 増減対象 approval の期限です。 */
  dueAt: string
}

/** Reviewer Inbox の bounded page です。 */
export type ReviewerApprovalPage = {
  /** 現在 page の未判断 approval です。 */
  approvals: ApprovalRequest[]
  /** 次 page がある場合の scope-bound opaque cursor です。 */
  nextCursor?: string
}

/** Reviewer Inbox page query です。 */
export type ListReviewerApprovalsOptions = {
  /** 1 page の最大件数です。 */
  limit?: number
  /** 前 page が返した opaque cursor です。 */
  cursor?: string
}

/** Download URL 発行履歴 row です。 */
type StoredDownloadItem = {
  /** DynamoDB partition key です。 */
  scopeKey: string
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Row discriminator です。 */
  entryType: 'download'
  /** File ID です。 */
  fileId: string
  /** Version ID です。 */
  versionId: string
  /** URL を発行した member key です。 */
  memberKey: string
  /** URL を発行した日時です。 */
  createdAt: string
  /** DynamoDB TTL です。 */
  expiresAt: number
  /** Access request の idempotency fingerprint です。 */
  requestFingerprint?: string
}

/**
 * Receipt of a committed annotation delete, written in the delete transaction so that a retry of
 * the same request (same actor, target, and `Idempotency-Key`) after a lost response succeeds
 * instead of answering `404 AnnotationNotFound`.
 */
type StoredAnnotationDeleteReceiptItem = {
  /** DynamoDB partition key of the file scope. */
  scopeKey: string
  /** DynamoDB sort key, derived from the scope and the idempotency key hash. */
  recordKey: string
  /** Row discriminator. */
  entryType: 'annotation-delete-receipt'
  /** File of the deleted annotation. */
  fileId: string
  /** Version of the deleted annotation. */
  versionId: string
  /** Deleted annotation ID. */
  annotationId: string
  /** Normalized member key of the author who deleted the annotation. */
  actorMemberKey: string
  /** Idempotency fingerprint of the delete request. */
  requestFingerprint: string
  /** Time of the delete. */
  deletedAt: string
  /** DynamoDB TTL, in epoch seconds. */
  expiresAt: number
}

/** Object storage adapter が返す verified object metadata です。 */
export type VerifiedFileObject = {
  /** Object の byte 数です。 */
  sizeBytes: number
  /** Object の MIME type です。 */
  contentType: string
  /** GuardDuty scan 状態です。 */
  scanStatus: FileScanStatus
  /** Versioned object storage が返した immutable version ID です。 */
  objectVersionId: string
}

/** File body を扱う object storage adapter です。 */
export interface FileObjectClient {
  /** Direct PUT 用の短命 URL を作成します。 */
  createUpload(input: {
    /** Object key です。 */
    objectKey: string
    /** MIME type です。 */
    contentType: string
    /** Byte 数です。 */
    sizeBytes: number
  }): Promise<PresignedPutUpload>
  /** Upload 済み object の metadata と scan tag を検証します。 */
  verifyUpload(
    objectKey: string,
    expected: { contentType: string; sizeBytes: number },
  ): Promise<VerifiedFileObject>
  /** Object の最新 scan status を取得します。 */
  getScanStatus(objectKey: string, objectVersionId?: string): Promise<FileScanStatus>
  /** GuardDuty clean tag を保持したまま abandoned-upload lifecycle 対象から外します。 */
  markCompleted(objectKey: string, objectVersionId?: string): Promise<void>
  /** Clean object の preview/download URL を発行します。 */
  createAccess(input: {
    /** Object key です。 */
    objectKey: string
    /** Immutable object version ID です。 */
    objectVersionId?: string
    /** Download 時の file 名です。 */
    fileName: string
    /** 検証済み version の canonical media type です。 */
    contentType: string
    /** Inline または attachment です。 */
    disposition: 'inline' | 'attachment'
  }): Promise<FileVersionAccess>
  /** Immutable object version を deleted quarantine tag で即時無効化します。 */
  quarantineDeletedVersion(objectKey: string, objectVersionId: string): Promise<void>
  /** Versioned object へ delete marker を作成して retention lifecycle を開始します。 */
  softDelete(objectKey: string): Promise<void>
}

/** File metadata、annotation、approval を保存する公開 contract です。 */
export interface FileProofingClient {
  /** Scope の file と approval を取得します。 */
  list(scope: FileProofingScope, actor: FileProofingActor): Promise<FileProofingCollection>
  /** Resolves one visible file by its canonical File ID reverse index. */
  findFileById(
    workspaceId: string,
    actor: FileProofingActor,
    fileId: string,
  ): Promise<FileProofingFileLookup | undefined>
  /**
   * Takes one clean object version out of the abandoned-upload lifecycle, when a completed upload
   * references it.
   *
   * @param objectKey - Object key named by the scan verdict.
   * @param objectVersionId - Immutable object version named by the scan verdict.
   * @returns `settled` when a completed upload references the version and it was marked,
   * `unreferenced` when the File exists without such a reference, `file-not-found` when no File
   * was found for a File body key, and `verdict-not-visible` when the object version does not
   * carry the clean verdict tag yet.
   */
  settleScannedVersion(objectKey: string, objectVersionId: string): Promise<ScannedFileVersionOutcome>
  /** 新規 file upload session を作成します。 */
  createUpload(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateFileUploadInput,
    auditContext?: MutationAuditContext,
  ): Promise<FileUploadSession>
  /** 既存 file の新 version upload session を作成します。 */
  createVersionUpload(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    input: CreateFileUploadInput,
    auditContext?: MutationAuditContext,
  ): Promise<FileUploadSession>
  /** Object upload 完了後に size/type/scan status を検証します。 */
  completeUpload(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    auditContext?: MutationAuditContext,
  ): Promise<{ file: FileAttachment; version: FileVersion }>
  /** Clean version の download/preview URL を発行し履歴を残します。 */
  createAccess(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    disposition: 'inline' | 'attachment',
    auditContext?: MutationAuditContext,
    options?: FileAccessOptions,
  ): Promise<FileVersionAccess>
  /** Version の annotation 一覧を取得します。 */
  listAnnotations(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
  ): Promise<FileAnnotation[]>
  /** Version に位置 annotation を作成します。 */
  createAnnotation(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    input: CreateFileAnnotationInput,
    auditContext?: MutationAuditContext,
  ): Promise<FileAnnotation>
  /**
   * Resolves or reopens one annotation. Repeating the current state returns it unchanged.
   *
   * @param scope - Scope that owns the file.
   * @param actor - Authorized actor; scope write access is required.
   * @param fileId - Annotated file.
   * @param versionId - Annotated version.
   * @param annotationId - Annotation to change.
   * @param resolved - `true` to resolve, `false` to reopen.
   * @param auditContext - Mutation audit context.
   * @returns The annotation after the change.
   */
  setAnnotationResolution(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    annotationId: string,
    resolved: boolean,
    auditContext?: MutationAuditContext,
  ): Promise<FileAnnotation>
  /**
   * Deletes one annotation written by the actor.
   *
   * @param scope - Scope that owns the file.
   * @param actor - Authorized actor; only the annotation author may delete it.
   * @param fileId - Annotated file.
   * @param versionId - Annotated version.
   * @param annotationId - Annotation to delete.
   * @param auditContext - Mutation audit context.
   */
  deleteAnnotation(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    annotationId: string,
    auditContext?: MutationAuditContext,
  ): Promise<void>
  /**
   * Lists the visible files of one scope with their current-version approval state and unresolved
   * annotation count. A scope without visible files costs one Query.
   *
   * @param scope - Work Item or Project scope.
   * @param actor - Authorized actor of the scope.
   * @returns Visible files of the scope, newest update first.
   */
  listDeliverables(scope: FileProofingScope, actor: FileProofingActor): Promise<FileDeliverableSummary[]>
  /** File を retention 付きで soft delete します。 */
  deleteFile(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    auditContext?: MutationAuditContext,
  ): Promise<void>
  /** File version に approval request を作成します。 */
  createApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateFileApprovalInput,
    auditContext?: MutationAuditContext,
  ): Promise<ApprovalRequest>
  /** Work Item 自体に approval request を作成します。 */
  createWorkItemApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateWorkItemApprovalInput,
    auditContext?: MutationAuditContext,
  ): Promise<ApprovalRequest>
  /**
   * Creates an approval request for a pinned Document version on the Work Item that links it
   * as a deliverable.
   *
   * @param scope - Work Item scope that owns the approval.
   * @param actor - Requesting actor; Document read access is verified by the caller.
   * @param input - Document version subject, reviewers, and due date.
   * @param auditContext - Mutation audit and idempotency context.
   * @param subjectConditionChecks - Condition checks from the Document owner that keep the
   *   requester's Document edit permission and the pinned version unchanged until the save.
   * @param verifyNewRequest - Checks that only a new request must pass, run after a retry with the
   *   same idempotency key has been answered with the saved approval.
   * @returns The created approval request.
   */
  createDocumentVersionApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateDocumentVersionApprovalInput,
    auditContext?: MutationAuditContext,
    subjectConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>,
    verifyNewRequest?: () => Promise<void>,
  ): Promise<ApprovalRequest>
  /**
   * Lists approval requests created for versions of one Document, newest first.
   *
   * Work Item access is not checked here; the caller filters the result by the
   * Work Item each approval belongs to.
   *
   * @param workspaceId - Workspace that owns the Document.
   * @param documentId - Document whose version approvals are listed.
   * @param actor - Viewer used for capabilities and guest filtering.
   * @returns Approval requests for the Document's versions.
   */
  listDocumentApprovals(
    workspaceId: string,
    documentId: string,
    actor: FileProofingActor,
  ): Promise<ApprovalRequest[]>
  /**
   * Reads the newest approvals of some versions of one Document with a fixed number of Queries.
   *
   * @param workspaceId - Workspace that owns the Document.
   * @param documentId - Document whose version approvals are read.
   * @param actor - Viewer used for capabilities and guest filtering.
   * @param bounds - Versions whose approvals are wanted and how many of them to keep.
   * @returns The newest matching approvals and whether nothing older may remain unread.
   */
  listNewestDocumentApprovals(
    workspaceId: string,
    documentId: string,
    actor: FileProofingActor,
    bounds: DocumentApprovalReadBounds,
  ): Promise<BoundedDocumentApprovals>
  /**
   * Reads pending Work Item approvals that carry a completion transition.
   *
   * @param scope - Work Item scope whose approval rows are checked.
   * @returns Pending transitions and commit-time approval row conditions.
   */
  listPendingWorkItemApprovalCompletionTransitions(
    scope: FileProofingScope,
  ): Promise<PendingWorkItemApprovalCompletionTransition[]>
  /** Reviewer decision を revision 条件付きで保存します。 */
  decideApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    approvalId: string,
    input: CreateFileApprovalDecisionInput,
    auditContext?: MutationAuditContext,
    resolveCompletionTransition?: FileApprovalCompletionTransitionResolver,
  ): Promise<ApprovalRequest>
  /** Requester または manager が pending approval を取り消します。 */
  cancelApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    approvalId: string,
    input: CancelFileApprovalInput,
    auditContext?: MutationAuditContext,
  ): Promise<ApprovalRequest>
  /** Work Item の approval summary を返します。 */
  getApprovalSummary(scope: FileProofingScope): Promise<ApprovalSummary>
  /**
   * Reads a Work Item's approval counts with a condition check that keeps them unchanged until a
   * transaction commits, so a completion Gate fences the counts it judged.
   *
   * @param scope - Work Item scope.
   * @returns The counts and their commit-time condition check.
   */
  readApprovalSummaryFence(scope: FileProofingScope): Promise<ApprovalSummaryFence>
  /** 複数 Work Item の approval summary projection を batch read します。 */
  getApprovalSummaries(
    scopes: readonly FileProofingScope[],
  ): Promise<ReadonlyMap<string, ApprovalSummary>>
  /** Reviewer の未完了 approval を Workspace 横断で返します。 */
  listReviewerApprovals(
    workspaceId: string,
    actor: FileProofingActor,
    options?: ListReviewerApprovalsOptions,
  ): Promise<ReviewerApprovalPage>
}

/** S3 の署名付き URL と GuardDuty tag を扱う adapter です。 */
export class S3FileObjectClient implements FileObjectClient {
  /** AWS SDK S3 client です。 */
  private readonly client: S3Client

  /** File bucket 名です。 */
  private readonly bucketName: string

  /** Upload URL の有効秒数です。 */
  private readonly uploadTtlSeconds: number

  /** Download URL の有効秒数です。 */
  private readonly downloadTtlSeconds: number

  /** S3 adapter を作成します。 */
  constructor(
    client: S3Client,
    bucketName: string,
    uploadTtlSeconds = 600,
    downloadTtlSeconds = 300,
  ) {
    this.client = client
    this.bucketName = requireText(bucketName, 'File bucket name')
    this.uploadTtlSeconds = requirePositiveInteger(uploadTtlSeconds, 'Upload URL TTL')
    this.downloadTtlSeconds = requirePositiveInteger(downloadTtlSeconds, 'Download URL TTL')
  }

  /** Direct PUT 用の短命 URL を作成します。 */
  async createUpload(input: {
    /** Object key です。 */
    objectKey: string
    /** MIME type です。 */
    contentType: string
    /** Byte 数です。 */
    sizeBytes: number
  }): Promise<PresignedPutUpload> {
    const tagging = 'mukuroji-upload=pending'
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: input.objectKey,
      ContentLength: input.sizeBytes,
      ContentType: input.contentType,
      IfNoneMatch: '*',
      ServerSideEncryption: 'AES256',
      Tagging: tagging,
    })
    const url = await getSignedUrl(this.client, command, {
      expiresIn: this.uploadTtlSeconds,
      signableHeaders: new Set(['content-type']),
      unhoistableHeaders: new Set(['x-amz-tagging']),
    })

    return {
      url,
      method: 'PUT',
      headers: {
        'content-type': input.contentType,
        'if-none-match': '*',
        'x-amz-server-side-encryption': 'AES256',
        'x-amz-tagging': tagging,
      },
      expiresAt: new Date(Date.now() + this.uploadTtlSeconds * 1_000).toISOString(),
      maxSizeBytes: FILE_UPLOAD_MAX_SIZE_BYTES,
    }
  }

  /** Upload 済み object の metadata と scan tag を検証します。 */
  async verifyUpload(
    objectKey: string,
    expected: { contentType: string; sizeBytes: number },
  ): Promise<VerifiedFileObject> {
    const metadata = await this.client.send(new GetObjectAttributesCommand({
      Bucket: this.bucketName,
      Key: objectKey,
      ObjectAttributes: ['ObjectSize'],
    }))

    if (!Number.isSafeInteger(metadata.ObjectSize) || (metadata.ObjectSize ?? 0) <= 0) {
      throw new FileProofingError(422, 'FileUploadIncomplete', 'Uploaded file is empty or unavailable.')
    }
    if (!metadata.VersionId) {
      throw new FileProofingError(
        503,
        'FileObjectVersionUnavailable',
        'Uploaded file storage did not return an immutable object version.',
      )
    }

    return {
      sizeBytes: metadata.ObjectSize!,
      contentType: expected.contentType,
      scanStatus: await this.getScanStatus(objectKey, metadata.VersionId),
      objectVersionId: metadata.VersionId,
    }
  }

  /** GuardDuty object tag を canonical scan status へ変換します。 */
  async getScanStatus(objectKey: string, objectVersionId?: string): Promise<FileScanStatus> {
    const response = await this.client.send(new GetObjectTaggingCommand({
      Bucket: this.bucketName,
      Key: objectKey,
      ...(objectVersionId ? { VersionId: objectVersionId } : {}),
    }))

    return mapGuardDutyScanStatus(response.TagSet)
  }

  /** Scan 済み object を abandoned-upload lifecycle 対象から外します。 */
  async markCompleted(objectKey: string, objectVersionId?: string): Promise<void> {
    const response = await this.client.send(new GetObjectTaggingCommand({
      Bucket: this.bucketName,
      Key: objectKey,
      ...(objectVersionId ? { VersionId: objectVersionId } : {}),
    }))
    requireAvailableScanStatus(mapGuardDutyScanStatus(response.TagSet))
    const tagSet = (response.TagSet ?? [])
      .filter((tag): tag is Required<Pick<Tag, 'Key' | 'Value'>> =>
        typeof tag.Key === 'string' && typeof tag.Value === 'string' && tag.Key !== 'mukuroji-upload'
      )
    tagSet.push({ Key: 'mukuroji-upload', Value: 'completed' })
    await this.client.send(new PutObjectTaggingCommand({
      Bucket: this.bucketName,
      Key: objectKey,
      ...(objectVersionId ? { VersionId: objectVersionId } : {}),
      Tagging: { TagSet: tagSet },
    }))
  }

  /** Clean object の preview/download URL を発行します。 */
  async createAccess(input: {
    /** Object key です。 */
    objectKey: string
    /** Immutable object version ID です。 */
    objectVersionId?: string
    /** Download 時の file 名です。 */
    fileName: string
    /** 検証済み version の canonical media type です。 */
    contentType: string
    /** Inline または attachment です。 */
    disposition: 'inline' | 'attachment'
  }): Promise<FileVersionAccess> {
    const status = await this.getScanStatus(input.objectKey, input.objectVersionId)
    requireAvailableScanStatus(status)
    const dispositionType = resolveAccessDisposition(input.contentType, input.disposition)
    const disposition = `${dispositionType}; filename*=UTF-8''${encodeURIComponent(input.fileName)}`
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: input.objectKey,
      ...(input.objectVersionId ? { VersionId: input.objectVersionId } : {}),
      ResponseContentDisposition: disposition,
      ResponseContentType: input.contentType,
    })

    return {
      url: await getSignedUrl(this.client, command, { expiresIn: this.downloadTtlSeconds }),
      expiresAt: new Date(Date.now() + this.downloadTtlSeconds * 1_000).toISOString(),
    }
  }

  /** Immutable object version を deleted quarantine tag で即時無効化します。 */
  async quarantineDeletedVersion(objectKey: string, objectVersionId: string): Promise<void> {
    try {
      const response = await this.client.send(new GetObjectTaggingCommand({
        Bucket: this.bucketName,
        Key: objectKey,
        VersionId: objectVersionId,
      }))
      if (response.TagSet?.some((tag) => tag.Key === 'mukuroji-deleted' && tag.Value === 'true')) {
        return
      }
      const tagSet = (response.TagSet ?? [])
        .filter((tag): tag is Required<Pick<Tag, 'Key' | 'Value'>> =>
          typeof tag.Key === 'string' && typeof tag.Value === 'string' && tag.Key !== 'mukuroji-deleted'
        )
      tagSet.push({ Key: 'mukuroji-deleted', Value: 'true' })
      await this.client.send(new PutObjectTaggingCommand({
        Bucket: this.bucketName,
        Key: objectKey,
        VersionId: objectVersionId,
        Tagging: { TagSet: tagSet },
      }))
    } catch (error) {
      if (!isMissingFileObjectVersionError(error)) {
        throw error
      }
    }
  }

  /** Versioned object へ delete marker を作成して retention lifecycle を開始します。 */
  async softDelete(objectKey: string) {
    await this.client.send(new DeleteObjectCommand({
      Bucket: this.bucketName,
      Key: objectKey,
    }))
  }
}

/** DynamoDB と object storage を組み合わせた file proofing client です。 */
export class DynamoDbFileProofingClient implements FileProofingClient {
  /** File metadata table を操作する DocumentClient です。 */
  private readonly documentClient: DynamoDBDocumentClient

  /** File metadata table 名です。 */
  private readonly tableName: string

  /** File body を扱う object storage client です。 */
  private readonly objectClient: FileObjectClient

  /** Immutable audit event table 名です。 */
  private readonly auditTableName?: string

  /** Approval 完了時に transition する canonical Work Item table 名です。 */
  private readonly workItemsTableName?: string

  /** Approval 完了時に canonical Work Item と同時更新する Planning table 名です。 */
  private readonly planningTableName?: string

  /** Soft delete 後の保持日数です。 */
  private readonly retentionDays: number

  /** Local table bootstrap 用の low-level client です。 */
  private readonly dynamoDbClient?: DynamoDBClient

  /** Local table を必要時に作成するかどうかです。 */
  private readonly bootstrapLocalTable: boolean

  /** 同時 bootstrap を一つにまとめる promise です。 */
  private tableReady?: Promise<void>

  /** Workspace が受け付ける File 種別の読み取り port です。未設定なら既定の種別です。 */
  private readonly fileTypeSettings?: FileTypeSettingsSource

  /** DynamoDB file proofing client を作成します。 */
  constructor(
    documentClient: DynamoDBDocumentClient,
    tableName: string,
    objectClient: FileObjectClient,
    options: {
      /** Immutable audit event table 名です。 */
      auditTableName?: string
      /** Soft delete 後の保持日数です。 */
      retentionDays?: number
      /** Canonical Work Item table 名です。 */
      workItemsTableName?: string
      /** Canonical Work Item transition と同時更新する Planning table 名です。 */
      planningTableName?: string
      /** Local bootstrap 用の DynamoDB client です。 */
      dynamoDbClient?: DynamoDBClient
      /** Local table を自動作成するかどうかです。 */
      bootstrapLocalTable?: boolean
      /** Workspace が受け付ける File 種別の読み取り port です。 */
      fileTypeSettings?: FileTypeSettingsSource
    } = {},
  ) {
    this.documentClient = documentClient
    this.tableName = requireText(tableName, 'File proofing table name')
    this.objectClient = objectClient
    this.auditTableName = options.auditTableName?.trim() || undefined
    this.workItemsTableName = options.workItemsTableName?.trim() || undefined
    this.planningTableName = options.planningTableName?.trim() || undefined
    this.retentionDays = requirePositiveInteger(options.retentionDays ?? 30, 'File retention days')
    this.dynamoDbClient = options.dynamoDbClient
    this.bootstrapLocalTable = options.bootstrapLocalTable === true
    this.fileTypeSettings = options.fileTypeSettings
  }

  /**
   * Reads the File types the Workspace accepts for new uploads.
   *
   * @param workspaceId - Canonical Workspace ID.
   * @returns The Workspace settings, or the defaults when no reader is configured.
   */
  private async readFileTypeSettings(workspaceId: string): Promise<WorkspaceFileTypeSettings> {
    return this.fileTypeSettings
      ? await this.fileTypeSettings.readFileTypeSettings(workspaceId)
      : DEFAULT_WORKSPACE_FILE_TYPE_SETTINGS
  }

  /** Scope の file と approval を取得します。 */
  async list(scope: FileProofingScope, actor: FileProofingActor): Promise<FileProofingCollection> {
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const [fileItems, approvalItems, annotationItems] = await Promise.all([
      this.queryScope(scopeKey, 'FILE#'),
      this.queryScope(scopeKey, 'APPROVAL#'),
      this.queryScope(scopeKey, 'ANNOTATION#'),
    ])
    const unresolvedCounts = countUnresolvedAnnotations(annotationItems)
    const files = (await this.readVisibleFiles(fileItems, actor))
      .map((file) => withUnresolvedAnnotationCount(toFileAttachment(file, actor), unresolvedCounts))
    const visibleFileIds = new Set(files.map((file) => file.id))
    const approvals = approvalItems.filter(isStoredApprovalItem)
      .filter((approval) => {
        const fileSubject = readFileApprovalSubject(approval)
        return fileSubject
          ? visibleFileIds.has(fileSubject.fileId)
          : !actor.guest
      })
      .map((approval) => {
        const request = toApprovalRequest(approval, actor)
        return request.subjectType === 'file-version'
          ? {
              ...request,
              unresolvedAnnotationCount:
                unresolvedCounts.get(createAnnotationCountKey(request.fileId, request.versionId)) ?? 0,
            }
          : request
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))

    return {
      files,
      approvals,
      capabilities: {
        canUpload: actor.canWrite,
        canRequestApproval: !scope.commentId && actor.canWrite && !actor.guest,
        canGrantGuestAccess: actor.canManage,
      },
    }
  }

  /** Lists visible files of one scope with their current-version review state. */
  async listDeliverables(
    scope: FileProofingScope,
    actor: FileProofingActor,
  ): Promise<FileDeliverableSummary[]> {
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const files = await this.readVisibleFiles(await this.queryScope(scopeKey, 'FILE#'), actor)
    if (files.length === 0) {
      return []
    }
    const [approvalItems, annotationItems] = await Promise.all([
      this.queryScope(scopeKey, 'APPROVAL#'),
      this.queryScope(scopeKey, 'ANNOTATION#'),
    ])
    const unresolvedCounts = countUnresolvedAnnotations(annotationItems)
    const approvals = approvalItems.filter(isStoredApprovalItem)
    return files.map((stored) => {
      const file = withUnresolvedAnnotationCount(toFileAttachment(stored, actor), unresolvedCounts)
      const approval = findCurrentVersionApproval(approvals, file)
      return {
        file,
        approvalState: approval ? toDeliverableApprovalState(approval.status) : 'none',
        ...(approval ? { approvalId: approval.id } : {}),
        unresolvedAnnotationCount: file.unresolvedAnnotationCount ?? 0,
      }
    })
  }

  /**
   * Refreshes scan state and keeps the files the actor may see, newest update first.
   *
   * @param items - Raw `FILE#` rows of one scope.
   * @param actor - Actor whose guest access filters the rows.
   * @returns Visible, not deleted file rows.
   */
  private async readVisibleFiles(items: readonly unknown[], actor: FileProofingActor) {
    const refreshedFiles = await Promise.all(
      items.filter(isStoredFileItem).map((file) => this.refreshScanStatuses(file)),
    )
    return refreshedFiles
      .filter((file) => !file.deletedAt)
      .filter((file) => !actor.guest || file.guestAccess)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  /** Resolves one visible file without scanning every file scope in the workspace. */
  async findFileById(
    workspaceId: string,
    actor: FileProofingActor,
    fileId: string,
  ): Promise<FileProofingFileLookup | undefined> {
    await this.ensureReady()
    const normalizedWorkspaceId = requireText(workspaceId, 'Workspace ID')
    const normalizedFileId = requireText(fileId, 'File ID')
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.tableName,
      IndexName: FILE_ID_INDEX_NAME,
      KeyConditionExpression: '#fileId = :fileId',
      ExpressionAttributeNames: { '#fileId': 'fileId' },
      ExpressionAttributeValues: { ':fileId': normalizedFileId },
    }))
    const matches = (response.Items ?? [])
      .filter(isStoredFileItem)
      .filter((item) => item.workspaceId === normalizedWorkspaceId)
    if (matches.length > 1) {
      throw new FileProofingError(
        503,
        'FileLookupUnavailable',
        'The canonical File ID lookup returned duplicate file records.',
      )
    }
    const stored = matches[0]
    if (!stored || stored.deletedAt || (actor.guest && !stored.guestAccess)) {
      return undefined
    }
    const refreshed = await this.refreshScanStatuses(stored)
    if (refreshed.deletedAt || (actor.guest && !refreshed.guestAccess)) {
      return undefined
    }
    return {
      file: toFileAttachment(refreshed, actor),
      scope: createFileScopeFromStoredItem(refreshed),
    }
  }

  /**
   * Takes one clean object version out of the abandoned-upload lifecycle, when a completed upload
   * references it.
   *
   * An upload that was never completed has no pinned object version, so its object keeps the
   * pending tag and expires. The File is located through an eventually consistent index, so a
   * File that is not found is reported apart from one that does not reference the version; the
   * caller tries that verdict again. It also tries again a verdict whose tag is not on the object
   * yet.
   *
   * @param objectKey - Object key named by the scan verdict.
   * @param objectVersionId - Immutable object version named by the scan verdict.
   * @returns `settled` when a completed upload references the version and it was marked,
   * `unreferenced` when the File exists without such a reference, `file-not-found` when no File
   * was found for a File body key, and `verdict-not-visible` when the object version does not
   * carry the clean verdict tag yet.
   */
  async settleScannedVersion(objectKey: string, objectVersionId: string): Promise<ScannedFileVersionOutcome> {
    await this.ensureReady()
    const fileId = readFileIdFromObjectKey(objectKey)
    if (!fileId) {
      return 'unreferenced'
    }
    // Read before the File row. Upload completion reads the tag after it pins the version, so a
    // version found unpinned below, with its tag already visible here, is marked by that read.
    if (await this.objectClient.getScanStatus(objectKey, objectVersionId) !== 'available') {
      return 'verdict-not-visible'
    }
    let found = false
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      // Annotations and approvals of the File share this index partition, so the File row can sit
      // on a later page.
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: FILE_ID_INDEX_NAME,
        KeyConditionExpression: '#fileId = :fileId',
        ExpressionAttributeNames: { '#fileId': 'fileId' },
        ExpressionAttributeValues: { ':fileId': fileId },
        ExclusiveStartKey: exclusiveStartKey,
      }))
      for (const located of (response.Items ?? []).filter(isStoredFileItem)) {
        // The index lags the table, and upload completion may have pinned this version a moment ago.
        const file = await this.getFile(located.scopeKey, located.fileId, false)
        if (!file) {
          continue
        }
        found = true
        const referenced = file.versions.some((version) =>
          version.objectKey === objectKey && version.objectVersionId === objectVersionId
        )
        if (referenced) {
          await this.objectClient.markCompleted(objectKey, objectVersionId)
          return 'settled'
        }
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)
    return found ? 'unreferenced' : 'file-not-found'
  }

  /** 新規 file upload session を作成します。 */
  async createUpload(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateFileUploadInput,
    auditContext?: MutationAuditContext,
  ): Promise<FileUploadSession> {
    requireFileWrite(actor)
    await this.ensureReady()
    const normalized = normalizeUploadInput(input, await this.readFileTypeSettings(scope.workspaceId))
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const scopeKey = createFileProofingScopeKey(scope)
    const fileId = createMutationResourceId('file', auditContext, scopeKey)
    const versionId = createMutationResourceId('version', auditContext, scopeKey)
    const target = resolveAttachmentTarget(scope)
    const objectKey = createFileObjectKey(scope.workspaceId, fileId, versionId)
    const version = createStoredVersion(
      versionId,
      1,
      normalized,
      actor.memberKey,
      now,
      objectKey,
      auditContext?.requestFingerprint,
    )
    const item: StoredFileItem = {
      scopeKey,
      recordKey: createFileRecordKey(fileId),
      entryType: 'file',
      workspaceId: scope.workspaceId,
      teamId: scope.teamId,
      ...(scope.issueId ? { issueId: scope.issueId } : {}),
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      fileId,
      ...(auditContext ? { creationRequestFingerprint: auditContext.requestFingerprint } : {}),
      revision: 1,
      pendingApprovalCount: 0,
      name: normalized.fileName,
      targetType: target.type,
      targetId: target.id,
      versions: [version],
      currentVersionId: versionId,
      createdByMemberKey: actor.memberKey,
      guestAccess: input.guestAccess === true && actor.canManage,
      createdAt: now,
      updatedAt: now,
    }
    const existing = await this.getFile(scopeKey, fileId, false)
    if (existing) {
      requireFileNotDeleted(existing)
      requireMatchingIdempotencyFingerprint(existing.creationRequestFingerprint, auditContext)
    }
    const stored = existing ?? await this.putNewFile(item, auditContext)
    const storedVersion = requireStoredVersion(stored, versionId)

    return {
      file: toFileAttachment(stored, actor),
      version: toFileVersion(storedVersion),
      upload: await this.objectClient.createUpload({
        objectKey: storedVersion.objectKey,
        contentType: storedVersion.contentType,
        sizeBytes: storedVersion.sizeBytes,
      }),
    }
  }

  /** 既存 file の新 version upload session を作成します。 */
  async createVersionUpload(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    input: CreateFileUploadInput,
    auditContext?: MutationAuditContext,
  ): Promise<FileUploadSession> {
    requireFileWrite(actor)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const current = await this.getFile(scopeKey, fileId)
    requireFileNotDeleted(current)
    if (current.pendingApprovalCount > 0) {
      throw new FileProofingError(
        409,
        'FileApprovalPending',
        'A new version cannot replace a file while approval is pending.',
      )
    }
    const normalized = normalizeUploadInput(input, await this.readFileTypeSettings(scope.workspaceId))
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const versionId = createMutationResourceId(
      'version',
      auditContext,
      `${scopeKey}#FILE#${fileId}`,
    )
    const existingVersion = current.versions.find((version) => version.id === versionId)

    if (existingVersion) {
      requireMatchingIdempotencyFingerprint(existingVersion.requestFingerprint, auditContext)
      return {
        file: toFileAttachment(current, actor),
        version: toFileVersion(existingVersion),
        upload: await this.objectClient.createUpload({
          objectKey: existingVersion.objectKey,
          contentType: existingVersion.contentType,
          sizeBytes: existingVersion.sizeBytes,
        }),
      }
    }

    const version = createStoredVersion(
      versionId,
      current.versions.length + 1,
      normalized,
      actor.memberKey,
      now,
      createFileObjectKey(scope.workspaceId, current.fileId, versionId),
      auditContext?.requestFingerprint,
    )
    const next: StoredFileItem = {
      ...current,
      revision: current.revision + 1,
      versions: [...current.versions, version],
      updatedAt: now,
    }
    await this.putFileWithAudit(next, current.revision, auditContext, {
      eventType: 'file.version-created',
      action: 'version-created',
      metadata: createFileAuditMetadata(scope, actor, current.fileId, versionId),
    })

    return {
      file: toFileAttachment(next, actor),
      version: toFileVersion(version),
      upload: await this.objectClient.createUpload({
        objectKey: version.objectKey,
        contentType: version.contentType,
        sizeBytes: version.sizeBytes,
      }),
    }
  }

  /** Object upload 完了後に size/type/scan status を検証します。 */
  async completeUpload(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    auditContext?: MutationAuditContext,
  ): Promise<{ file: FileAttachment; version: FileVersion }> {
    requireFileWrite(actor)
    await this.ensureReady()
    const current = await this.getFile(createFileProofingScopeKey(scope), fileId)
    requireFileNotDeleted(current)
    const version = requireStoredVersion(current, versionId)
    if (version.objectVersionId && version.verifiedAt) {
      return { file: toFileAttachment(current, actor), version: toFileVersion(version) }
    }
    const promotesReplacement = current.currentVersionId !== versionId &&
      version.number > requireStoredVersion(current, current.currentVersionId).number
    if (promotesReplacement && current.pendingApprovalCount !== 0) {
      throw new FileProofingError(
        409,
        'FileApprovalPending',
        'A new version cannot replace a file while approval is pending.',
      )
    }
    const verified = await this.objectClient.verifyUpload(version.objectKey, {
      contentType: version.contentType,
      sizeBytes: version.sizeBytes,
    })

    if (verified.sizeBytes !== version.sizeBytes || verified.contentType !== version.contentType) {
      throw new FileProofingError(
        422,
        'FileUploadMismatch',
        'Uploaded file size or media type does not match the signed upload session.',
      )
    }

    const stagedVersion: StoredFileVersion = {
      ...version,
      objectVersionId: verified.objectVersionId,
      scanStatus: verified.scanStatus === 'available' || verified.scanStatus === 'pending'
        ? 'scanning'
        : verified.scanStatus,
      verifiedAt: auditContext?.occurredAt ?? new Date().toISOString(),
    }
    // 先に採番された version の upload が後から完了しても、新しい番号の current は戻しません。
    const staged = {
      ...replaceStoredVersion(current, stagedVersion),
      ...(promotesReplacement ? { currentVersionId: versionId } : {}),
    }
    await this.putFileWithAudit(staged, current.revision, auditContext, {
      eventType: 'file.upload-completed',
      action: 'upload-completed',
      metadata: createFileAuditMetadata(scope, actor, fileId, versionId),
    }, promotesReplacement ? 0 : undefined)
    // The scan-result job settles only a version this write has pinned, so a verdict that landed
    // between the read above and this write is read here instead.
    const scanStatus = verified.scanStatus === 'available'
      ? verified.scanStatus
      : await this.objectClient.getScanStatus(version.objectKey, verified.objectVersionId)
    if (scanStatus !== 'available') {
      return { file: toFileAttachment(staged, actor), version: toFileVersion(stagedVersion) }
    }

    await this.objectClient.markCompleted(version.objectKey, verified.objectVersionId)
    const available = await this.persistVerifiedScanStatus(staged, versionId, 'available')
    const availableVersion = requireStoredVersion(available, versionId)

    return {
      file: toFileAttachment(available, actor),
      version: toFileVersion(availableVersion),
    }
  }

  /** Clean version の download/preview URL を発行し履歴を残します。 */
  async createAccess(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    requestedDisposition: 'inline' | 'attachment',
    auditContext?: MutationAuditContext,
    options?: FileAccessOptions,
  ): Promise<FileVersionAccess> {
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const file = await this.getFile(scopeKey, fileId)
    requireFileNotDeleted(file)
    requireFileRead(file, actor)
    const version = requireStoredVersion(file, versionId)
    // The revision condition below keeps the current version unchanged until the access is recorded.
    if (options?.requireCurrentVersion && file.currentVersionId !== versionId) {
      throw new FileProofingError(409, 'FileVersionConflict', 'File access state changed. Reload and try again.')
    }
    const objectVersionId = requireStoredObjectVersionId(version)
    requireAvailableScanStatus(version.scanStatus)
    const scanStatus = await this.objectClient.getScanStatus(
      version.objectKey,
      objectVersionId,
    )
    requireAvailableScanStatus(scanStatus)
    const disposition = resolveAccessDisposition(version.contentType, requestedDisposition)
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const historyId = createMutationResourceId(
      'download',
      auditContext,
      `${scopeKey}#FILE#${fileId}#VERSION#${versionId}#${disposition}`,
    )
    const expiresAt = epochSecondsAfterDays(now, this.retentionDays)
    const history: StoredDownloadItem = {
      scopeKey,
      recordKey: `DOWNLOAD#${historyId}`,
      entryType: 'download',
      fileId,
      versionId,
      memberKey: actor.memberKey,
      createdAt: now,
      expiresAt,
      ...(auditContext ? { requestFingerprint: auditContext.requestFingerprint } : {}),
    }
    const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      createFileRevisionConditionCheck(this.tableName, file),
      {
        Put: {
          TableName: this.tableName,
          Item: history,
          ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
        },
      },
    ]
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: disposition === 'attachment' ? 'file.download-accessed' : 'file.preview-accessed',
      ...resolveFileAuditEntity(scope),
      target: { type: 'file', id: fileId },
      action: disposition === 'attachment' ? 'download-accessed' : 'preview-accessed',
      metadata: {
        ...createFileAuditMetadata(scope, actor, fileId, versionId),
        disposition,
      },
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const existing = await this.getItem<StoredDownloadItem>(scopeKey, history.recordKey)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.requestFingerprint, auditContext)
        // A replay must not hand out an older version once a caller asked for the current one only.
        if (options?.requireCurrentVersion) {
          const latest = await this.getFile(scopeKey, fileId)
          if (latest.currentVersionId !== versionId) {
            throw new FileProofingError(409, 'FileVersionConflict', 'File access state changed. Reload and try again.', { cause: error })
          }
        }
      } else {
        throw new FileProofingError(
          409,
          auditContext ? 'IdempotencyKeyReused' : 'FileVersionConflict',
          'File access state changed. Reload and try again.',
          { cause: error },
        )
      }
    }

    return this.objectClient.createAccess({
      objectKey: version.objectKey,
      objectVersionId,
      fileName: version.fileName,
      contentType: version.contentType,
      disposition,
    })
  }

  /** Version の annotation 一覧を取得します。 */
  async listAnnotations(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
  ): Promise<FileAnnotation[]> {
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const file = await this.getFile(scopeKey, fileId)
    requireFileNotDeleted(file)
    requireFileRead(file, actor)
    requireStoredVersion(file, versionId)
    const items = await this.queryScope(scopeKey, createAnnotationRecordPrefix(fileId, versionId))

    return items.filter(isStoredAnnotationItem)
      .map((item) => toFileAnnotation(item, actor))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  /** Version に位置 annotation を作成します。 */
  async createAnnotation(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    input: CreateFileAnnotationInput,
    auditContext?: MutationAuditContext,
  ): Promise<FileAnnotation> {
    requireFileWrite(actor)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const file = await this.getFile(scopeKey, fileId)
    requireFileNotDeleted(file)
    const version = requireStoredVersion(file, versionId)
    const objectVersionId = requireStoredObjectVersionId(version)
    requireAvailableScanStatus(version.scanStatus)
    const scanStatus = await this.objectClient.getScanStatus(
      version.objectKey,
      objectVersionId,
    )
    requireAvailableScanStatus(scanStatus)
    if (version.previewKind === 'none') {
      throw new FileProofingError(415, 'FilePreviewUnsupported', 'This media type cannot be annotated.')
    }
    const anchor = normalizeAnnotationAnchor(input.anchor, version.previewKind)
    const bodyMarkdown = requireLimitedText(input.bodyMarkdown, 'Annotation body', 10_000)
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const annotationId = createMutationResourceId(
      'annotation',
      auditContext,
      `${scopeKey}#FILE#${fileId}#VERSION#${versionId}`,
    )
    const item: StoredAnnotationItem = {
      scopeKey,
      recordKey: `${createAnnotationRecordPrefix(fileId, versionId)}${annotationId}`,
      entryType: 'annotation',
      id: annotationId,
      fileId,
      versionId,
      anchor,
      bodyMarkdown,
      authorMemberKey: actor.memberKey,
      createdAt: now,
      capabilities: { canResolve: false, canDelete: false },
      ...(auditContext ? { requestFingerprint: auditContext.requestFingerprint } : {}),
    }
    const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      createFileRevisionConditionCheck(this.tableName, file),
      {
        Put: {
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
        },
      },
    ]
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: 'annotation.created',
      ...resolveFileAuditEntity(scope),
      target: { type: 'comment', id: annotationId },
      action: 'annotation-created',
      metadata: createFileAuditMetadata(scope, actor, fileId, versionId),
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const existing = await this.getItem<StoredAnnotationItem>(scopeKey, item.recordKey)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.requestFingerprint, auditContext)
        return toFileAnnotation(existing, actor)
      }
      throw new FileProofingError(
        409,
        auditContext ? 'IdempotencyKeyReused' : 'FileVersionConflict',
        'File annotation state changed. Reload and try again.',
        { cause: error },
      )
    }

    return toFileAnnotation(item, actor)
  }

  /** Resolves or reopens one annotation; repeating the current state returns it unchanged. */
  async setAnnotationResolution(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    annotationId: string,
    resolved: boolean,
    auditContext?: MutationAuditContext,
  ): Promise<FileAnnotation> {
    requireFileWrite(actor)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const current = await this.readAnnotationForMutation(scopeKey, fileId, versionId, annotationId)
    if ((current.resolvedAt !== undefined) === resolved) {
      return toFileAnnotation(current, actor)
    }
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const { resolvedAt: _resolvedAt, resolvedByMemberKey: _resolvedBy, ...unresolved } = current
    const next: StoredAnnotationItem = resolved
      ? { ...unresolved, resolvedAt: now, resolvedByMemberKey: actor.memberKey }
      : unresolved
    const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      createFileNotDeletedConditionCheck(this.tableName, scopeKey, fileId),
      {
        Put: {
          TableName: this.tableName,
          Item: next,
          ConditionExpression: resolved
            ? 'attribute_exists(recordKey) AND attribute_not_exists(#resolvedAt)'
            : 'attribute_exists(recordKey) AND attribute_exists(#resolvedAt)',
          ExpressionAttributeNames: { '#resolvedAt': 'resolvedAt' },
        },
      },
    ]
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: resolved ? 'annotation.resolved' : 'annotation.reopened',
      ...resolveFileAuditEntity(scope),
      target: { type: 'annotation', id: current.id },
      action: resolved ? 'annotation-resolved' : 'annotation-reopened',
      metadata: createFileAuditMetadata(scope, actor, fileId, versionId),
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const latest = await this.getItem<StoredAnnotationItem>(scopeKey, current.recordKey)
      if (latest && isStoredAnnotationItem(latest) && (latest.resolvedAt !== undefined) === resolved) {
        return toFileAnnotation(latest, actor)
      }
      throw new FileProofingError(
        409,
        'AnnotationConflict',
        'Annotation state changed. Reload and try again.',
        { cause: error },
      )
    }
    return toFileAnnotation(next, actor)
  }

  /** Deletes one annotation written by the actor. */
  async deleteAnnotation(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    annotationId: string,
    auditContext?: MutationAuditContext,
  ): Promise<void> {
    requireFileWrite(actor)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    let current: StoredAnnotationItem
    try {
      current = await this.readAnnotationForMutation(scopeKey, fileId, versionId, annotationId)
    } catch (error) {
      if (
        error instanceof FileProofingError &&
        error.code === 'AnnotationNotFound' &&
        await this.hasAnnotationDeleteReceipt(scopeKey, actor, fileId, versionId, annotationId, auditContext)
      ) {
        // The same request already deleted the annotation and only its response was lost.
        return
      }
      throw error
    }
    if (normalizeMemberKey(current.authorMemberKey) !== normalizeMemberKey(actor.memberKey)) {
      throw new FileProofingError(
        403,
        'AnnotationDeleteDenied',
        'Only the annotation author can delete it.',
      )
    }
    const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      createFileNotDeletedConditionCheck(this.tableName, scopeKey, fileId),
      {
        Delete: {
          TableName: this.tableName,
          Key: { scopeKey, recordKey: current.recordKey },
          ConditionExpression: 'attribute_exists(recordKey) AND #author = :author',
          ExpressionAttributeNames: { '#author': 'authorMemberKey' },
          ExpressionAttributeValues: { ':author': current.authorMemberKey },
        },
      },
    ]
    if (auditContext) {
      const deletedAt = auditContext.occurredAt
      const receipt: StoredAnnotationDeleteReceiptItem = {
        scopeKey,
        recordKey: createAnnotationDeleteReceiptRecordKey(scopeKey, auditContext),
        entryType: 'annotation-delete-receipt',
        fileId,
        versionId,
        annotationId: current.id,
        actorMemberKey: normalizeMemberKey(actor.memberKey),
        requestFingerprint: auditContext.requestFingerprint,
        deletedAt,
        expiresAt: epochSecondsAfterDays(deletedAt, this.retentionDays),
      }
      transactionItems.push({
        Put: {
          TableName: this.tableName,
          Item: receipt,
          ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
        },
      })
    }
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: 'annotation.deleted',
      ...resolveFileAuditEntity(scope),
      target: { type: 'annotation', id: current.id },
      action: 'annotation-deleted',
      metadata: createFileAuditMetadata(scope, actor, fileId, versionId),
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      // Only this same request's receipt proves the delete succeeded. A receipt of another
      // request under this key means the key was reused (409), and an annotation that another
      // request deleted first is not found, as when this request had read it already gone.
      const isSameRequestCommitted = await this.hasAnnotationDeleteReceipt(
        scopeKey,
        actor,
        fileId,
        versionId,
        annotationId,
        auditContext,
      )
      if (!await this.getItem<StoredAnnotationItem>(scopeKey, current.recordKey)) {
        if (isSameRequestCommitted) return
        throw new FileProofingError(404, 'AnnotationNotFound', 'Annotation was not found.', { cause: error })
      }
      throw new FileProofingError(
        409,
        'AnnotationConflict',
        'Annotation state changed. Reload and try again.',
        { cause: error },
      )
    }
  }

  /**
   * Tells whether the same delete request already deleted the annotation: a receipt exists for
   * the request's idempotency key, and its actor, target, and request fingerprint match.
   *
   * @param scopeKey - Partition key of the scope.
   * @param actor - Member retrying the delete.
   * @param fileId - Annotated file.
   * @param versionId - Annotated version.
   * @param annotationId - Annotation the retry targets.
   * @param auditContext - Mutation context of the retry; without it there is no receipt to find.
   * @returns Whether the retry should succeed without deleting anything.
   * @throws FileProofingError `409 IdempotencyKeyReused` when the key was used for another request.
   */
  private async hasAnnotationDeleteReceipt(
    scopeKey: string,
    actor: FileProofingActor,
    fileId: string,
    versionId: string,
    annotationId: string,
    auditContext: MutationAuditContext | undefined,
  ): Promise<boolean> {
    if (!auditContext) return false
    const receipt = await this.getItem<unknown>(
      scopeKey,
      createAnnotationDeleteReceiptRecordKey(scopeKey, auditContext),
    )
    if (!isStoredAnnotationDeleteReceiptItem(receipt)) return false
    requireMatchingIdempotencyFingerprint(receipt.requestFingerprint, auditContext)
    return receipt.actorMemberKey === normalizeMemberKey(actor.memberKey) &&
      receipt.fileId === fileId &&
      receipt.versionId === versionId &&
      receipt.annotationId === annotationId
  }

  /**
   * Reads one annotation of a live file version before an annotation mutation.
   *
   * @param scopeKey - Partition key of the scope.
   * @param fileId - Annotated file.
   * @param versionId - Annotated version.
   * @param annotationId - Annotation to change.
   * @returns The stored annotation.
   */
  private async readAnnotationForMutation(
    scopeKey: string,
    fileId: string,
    versionId: string,
    annotationId: string,
  ): Promise<StoredAnnotationItem> {
    const file = await this.getFile(scopeKey, requireText(fileId, 'File ID'))
    requireFileNotDeleted(file)
    requireStoredVersion(file, requireText(versionId, 'Version ID'))
    const recordKey =
      `${createAnnotationRecordPrefix(fileId, versionId)}${requireText(annotationId, 'Annotation ID')}`
    const current = await this.getItem<unknown>(scopeKey, recordKey)
    if (
      !isStoredAnnotationItem(current) ||
      current.fileId !== fileId ||
      current.versionId !== versionId
    ) {
      throw new FileProofingError(404, 'AnnotationNotFound', 'Annotation was not found.')
    }
    return current
  }

  /** File を retention 付きで soft delete します。 */
  async deleteFile(
    scope: FileProofingScope,
    actor: FileProofingActor,
    fileId: string,
    auditContext?: MutationAuditContext,
  ): Promise<void> {
    if (actor.guest) {
      throw new FileProofingError(403, 'FileDeleteDenied', 'File manager or uploader access is required.')
    }
    await this.ensureReady()
    const current = await this.getFile(createFileProofingScopeKey(scope), fileId)
    if (!actor.canManage && current.createdByMemberKey !== actor.memberKey) {
      throw new FileProofingError(403, 'FileDeleteDenied', 'File manager or uploader access is required.')
    }
    if (current.deletedAt) {
      await this.quarantineDeletedVersions(current)
      await Promise.all(current.versions.map((version) => this.objectClient.softDelete(version.objectKey)))
      if (current.expiresAt && current.retentionUntil) {
        await this.scheduleRelatedMetadataExpiry(
          current,
          current.expiresAt,
          current.retentionUntil,
        )
      }
      return
    }
    if (current.pendingApprovalCount > 0) {
      throw new FileProofingError(
        409,
        'FileApprovalPending',
        'A file cannot be deleted while approval is pending.',
      )
    }
    const deletedAt = auditContext?.occurredAt ?? new Date().toISOString()
    const retentionUntil = new Date(
      Date.parse(deletedAt) + this.retentionDays * 86_400_000,
    ).toISOString()
    const next: StoredFileItem = {
      ...current,
      revision: current.revision + 1,
      deletedAt,
      retentionUntil,
      expiresAt: Math.floor(Date.parse(retentionUntil) / 1_000),
      updatedAt: deletedAt,
    }
    await this.putFileWithAudit(next, current.revision, auditContext, {
      eventType: 'file.deleted',
      action: 'deleted',
      metadata: createFileAuditMetadata(scope, actor, fileId, current.currentVersionId),
    })
    await this.quarantineDeletedVersions(next)
    await Promise.all(current.versions.map((version) => this.objectClient.softDelete(version.objectKey)))
    await this.scheduleRelatedMetadataExpiry(next, next.expiresAt!, next.retentionUntil!)
  }

  /** File version に approval request を作成します。 */
  async createApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateFileApprovalInput,
    auditContext?: MutationAuditContext,
  ): Promise<ApprovalRequest> {
    requireFileWrite(actor)
    requireFileApprovalScope(scope)
    if (scope.kind === 'project' && input.completionTransition !== undefined) {
      throw new FileProofingError(
        400,
        'ApprovalCompletionTransitionUnsupported',
        'A Project file approval cannot move a Work Item when it completes.',
      )
    }
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const file = await this.getFile(scopeKey, input.fileId)
    requireFileNotDeleted(file)
    const version = requireStoredVersion(file, input.versionId)
    if (file.currentVersionId !== version.id) {
      throw new FileProofingError(
        409,
        'ApprovalVersionStale',
        'Approval must target the current file version.',
      )
    }
    requireAvailableScanStatus(version.scanStatus)
    const reviewers = normalizeApprovalReviewers(input.reviewerMemberKeys)
    const dueAt = normalizeFutureTimestamp(input.dueAt, 'Approval due date')
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const approvalId = createMutationResourceId('approval', auditContext, scopeKey)
    const completionTransition = input.completionTransition === undefined
      ? undefined
      : normalizeWorkflowStatusId(input.completionTransition)
    const item: StoredApprovalItem = {
      scopeKey,
      recordKey: createApprovalRecordKey(approvalId),
      entryType: 'approval',
      workspaceId: scope.workspaceId,
      teamId: scope.teamId,
      ...(scope.issueId ? { issueId: scope.issueId } : {}),
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      id: approvalId,
      subjectType: 'file-version',
      revision: 1,
      fileId: file.fileId,
      versionId: version.id,
      status: 'pending',
      reviewers,
      dueAt,
      requestedByMemberKey: actor.memberKey,
      requestedByKind: actor.kind ?? 'member',
      createdAt: now,
      updatedAt: now,
      capabilities: { canCancel: false, canDecide: false },
      ...(completionTransition ? { completionTransition } : {}),
      ...(auditContext ? { requestFingerprint: auditContext.requestFingerprint } : {}),
    }
    const transactionItems = createApprovalProjectionPutItems(this.tableName, item)
    transactionItems.push(createFilePendingApprovalUpdate(
      this.tableName,
      file,
      version.id,
      now,
      'increment',
    ))
    transactionItems.push(createApprovalSummaryUpdate(
      this.tableName,
      scopeKey,
      now,
      { approvalId, dueAt, pending: 1 },
    ))
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: 'approval.requested',
      ...resolveFileAuditEntity(scope),
      target: { type: 'approval', id: approvalId },
      action: 'requested',
      metadata: {
        ...createApprovalAuditMetadata(scope, actor, item),
        approvalId,
        dueAt,
        completionTransition,
        notificationCandidates: reviewers.map((reviewer) => ({
          memberKey: reviewer.memberKey,
          reason: 'approval-requested',
        })),
      },
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const existing = await this.getApproval(scopeKey, approvalId, false)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.requestFingerprint, auditContext)
        return toApprovalRequest(existing, actor)
      }
      throw new FileProofingError(
        409,
        auditContext ? 'IdempotencyKeyReused' : 'ApprovalRevisionConflict',
        'Approval state changed. Reload and try again.',
        { cause: error },
      )
    }

    return toApprovalRequest(item, actor)
  }

  /** Work Item 自体に approval request を作成します。 */
  async createWorkItemApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateWorkItemApprovalInput,
    auditContext?: MutationAuditContext,
  ): Promise<ApprovalRequest> {
    requireApprovalWrite(actor)
    requireWorkItemScope(scope)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const reviewers = normalizeApprovalReviewers(input.reviewerMemberKeys)
    const dueAt = normalizeApprovalTimestamp(input.dueAt, 'Approval due date')
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const approvalId = createMutationResourceId('approval', auditContext, scopeKey)
    const completionTransition = input.completionTransition === undefined
      ? undefined
      : normalizeWorkflowStatusId(input.completionTransition)
    const item: StoredApprovalItem = {
      scopeKey,
      recordKey: createApprovalRecordKey(approvalId),
      entryType: 'approval',
      workspaceId: scope.workspaceId,
      teamId: scope.teamId,
      issueId: scope.issueId!,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      id: approvalId,
      subjectType: 'work-item',
      revision: 1,
      status: 'pending',
      reviewers,
      dueAt,
      requestedByMemberKey: actor.memberKey,
      requestedByKind: actor.kind ?? 'member',
      createdAt: now,
      updatedAt: now,
      capabilities: { canCancel: false, canDecide: false },
      ...(completionTransition ? { completionTransition } : {}),
      ...(auditContext ? { requestFingerprint: auditContext.requestFingerprint } : {}),
    }
    const transactionItems = createApprovalProjectionPutItems(this.tableName, item)
    transactionItems.push(createApprovalSummaryUpdate(
      this.tableName,
      scopeKey,
      now,
      { approvalId, dueAt, pending: 1 },
    ))
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: 'approval.requested',
      ...resolveFileAuditEntity(scope),
      target: { type: 'approval', id: approvalId },
      action: 'requested',
      metadata: {
        ...createApprovalAuditMetadata(scope, actor, item),
        approvalId,
        dueAt,
        completionTransition,
        notificationCandidates: reviewers.map((reviewer) => ({
          memberKey: reviewer.memberKey,
          reason: 'approval-requested',
        })),
      },
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const existing = await this.getApproval(scopeKey, approvalId, false)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.requestFingerprint, auditContext)
        return toApprovalRequest(existing, actor)
      }
      throw new FileProofingError(
        409,
        auditContext ? 'IdempotencyKeyReused' : 'ApprovalRevisionConflict',
        'Approval state changed. Reload and try again.',
        { cause: error },
      )
    }

    return toApprovalRequest(item, actor)
  }

  /**
   * Creates an approval request for a pinned Document version on the Work Item that links it
   * as a deliverable.
   *
   * @param scope - Work Item scope that owns the approval.
   * @param actor - Requesting actor; Document read access is verified by the caller.
   * The transaction also checks that the Work Item still belongs to the Project the request was
   * authorized for, and carries the Document owner's checks for the requester's edit permission,
   * so a concurrent Work Item move or permission change rejects the whole request.
   *
   * @param input - Document version subject, reviewers, and due date.
   * @param auditContext - Mutation audit and idempotency context.
   * @param subjectConditionChecks - Condition checks from the Document owner that keep the
   *   requester's Document edit permission and the pinned version unchanged until the save.
   * @param verifyNewRequest - Checks that only a new request must pass, run after a retry with the
   *   same idempotency key has been answered with the saved approval.
   * @returns The created approval request.
   */
  async createDocumentVersionApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    input: CreateDocumentVersionApprovalInput,
    auditContext?: MutationAuditContext,
    subjectConditionChecks: NonNullable<TransactWriteCommandInput['TransactItems']> = [],
    verifyNewRequest?: () => Promise<void>,
  ): Promise<ApprovalRequest> {
    requireApprovalWrite(actor)
    requireWorkItemScope(scope)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const documentId = requireLimitedText(input.documentId, 'Document ID', 320)
    const versionId = requireLimitedText(input.versionId, 'Document version ID', 400)
    if (!versionId.startsWith(`${documentId}:`)) {
      throw new FileProofingError(400, 'InvalidApprovalSubject', 'Document version does not belong to the Document.')
    }
    const reviewers = normalizeApprovalReviewers(input.reviewerMemberKeys)
    const approvalId = createMutationResourceId('approval', auditContext, scopeKey)
    if (auditContext) {
      // A retry after a lost response returns the saved approval even when its due date has
      // passed since, so the future-date rule only applies to a new request.
      const existing = await this.getApproval(scopeKey, approvalId, false)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.requestFingerprint, auditContext)
        return toApprovalRequest(existing, actor)
      }
    }
    const dueAt = normalizeFutureTimestamp(input.dueAt, 'Approval due date')
    await verifyNewRequest?.()
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const item: StoredApprovalItem = {
      scopeKey,
      recordKey: createApprovalRecordKey(approvalId),
      entryType: 'approval',
      workspaceId: scope.workspaceId,
      teamId: scope.teamId,
      issueId: scope.issueId!,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      id: approvalId,
      subjectType: 'document-version',
      documentId,
      versionId,
      revision: 1,
      status: 'pending',
      reviewers,
      dueAt,
      requestedByMemberKey: actor.memberKey,
      requestedByKind: actor.kind ?? 'member',
      createdAt: now,
      updatedAt: now,
      capabilities: { canCancel: false, canDecide: false },
      ...(auditContext ? { requestFingerprint: auditContext.requestFingerprint } : {}),
    }
    const transactionItems = createApprovalProjectionPutItems(this.tableName, item)
    transactionItems.push(createApprovalSummaryUpdate(
      this.tableName,
      scopeKey,
      now,
      { approvalId, dueAt, pending: 1 },
    ))
    const guardStart = transactionItems.length
    if (this.workItemsTableName) {
      transactionItems.push(createWorkItemProjectConditionCheck(this.workItemsTableName, scope))
    }
    transactionItems.push(...subjectConditionChecks)
    const guardEnd = transactionItems.length
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: 'approval.requested',
      entityType: 'work-item',
      entityId: createWorkItemAuditEntityId(scope),
      target: { type: 'approval', id: approvalId },
      action: 'requested',
      metadata: {
        ...createApprovalAuditMetadata(scope, actor, item),
        approvalId,
        dueAt,
        notificationCandidates: reviewers.map((reviewer) => ({
          memberKey: reviewer.memberKey,
          reason: 'approval-requested',
        })),
      },
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const existing = await this.getApproval(scopeKey, approvalId, false)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.requestFingerprint, auditContext)
        return toApprovalRequest(existing, actor)
      }
      if (readConditionalFailureIndexes(error).some((index) => index >= guardStart && index < guardEnd)) {
        throw new FileProofingError(
          409,
          'ApprovalAuthorizationChanged',
          'The Work Item or Document access changed. Reload and try again.',
          { cause: error },
        )
      }
      throw new FileProofingError(
        409,
        auditContext ? 'IdempotencyKeyReused' : 'ApprovalRevisionConflict',
        'Approval state changed. Reload and try again.',
        { cause: error },
      )
    }

    return toApprovalRequest(item, actor)
  }

  /**
   * Lists approval requests created for versions of one Document, newest first.
   *
   * @param workspaceId - Workspace that owns the Document.
   * @param documentId - Document whose version approvals are listed.
   * @param actor - Viewer used for capabilities and guest filtering.
   * @returns Approval requests for the Document's versions, newest first.
   */
  async listDocumentApprovals(
    workspaceId: string,
    documentId: string,
    actor: FileProofingActor,
  ): Promise<ApprovalRequest[]> {
    if (actor.guest) return []
    await this.ensureReady()
    const scopeKey = createDocumentApprovalScopeKey(workspaceId, documentId)
    const pointers = (await this.queryScope(scopeKey, 'APPROVAL#'))
      .filter(isStoredDocumentApprovalIndexItem)
      .filter((pointer) => pointer.documentId === documentId)
    return this.readDocumentApprovalsThroughPointers(pointers, documentId, actor)
  }

  /**
   * Reads the newest approvals of some versions of one Document with a fixed number of Queries.
   *
   * @param workspaceId - Workspace that owns the Document.
   * @param documentId - Document whose version approvals are read.
   * @param actor - Viewer used for capabilities and guest filtering.
   * @param bounds - Versions whose approvals are wanted and how many of them to keep.
   * @returns The newest matching approvals and whether nothing older may remain unread.
   */
  async listNewestDocumentApprovals(
    workspaceId: string,
    documentId: string,
    actor: FileProofingActor,
    bounds: DocumentApprovalReadBounds,
  ): Promise<BoundedDocumentApprovals> {
    if (actor.guest) return { approvals: [], complete: true }
    await this.ensureReady()
    const scopeKey = createDocumentApprovalScopeKey(workspaceId, documentId)
    const pointers = await this.queryNewestDocumentApprovalPointers(scopeKey, documentId, bounds)
    const rows = await this.batchGetApprovalItems(pointers.items, { rejectMalformed: true })
      .catch((error: unknown) => {
        throw toDocumentApprovalsReadError(error)
      })
    const approvals = [...rows.values()]
    // Approval rows are never deleted and are written with their pointer, so a pointer whose row is
    // missing, or whose row names another Document or version, is inconsistent storage that could
    // hide an approval.
    if (pointers.items.some((pointer) => !approvalRowMatchesPointer(
      rows.get(`${pointer.sourceScopeKey}\0${pointer.approvalId}`),
      pointer,
      workspaceId,
    ))) {
      throw new FileProofingError(
        503,
        'InvalidApprovalState',
        'A stored Document approval does not match its pointer.',
      )
    }
    return {
      approvals: approvals
        .map((approval) => toApprovalRequest(approval, actor))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, bounds.limit),
      complete: pointers.complete,
    }
  }

  /**
   * Reads main approval rows through Document approval pointers.
   *
   * @param pointers - Pointers whose approval rows are read.
   * @param documentId - Document the approvals must belong to.
   * @param actor - Viewer used for capabilities.
   * @returns Approval requests of the Document, newest first.
   */
  private async readDocumentApprovalsThroughPointers(
    pointers: readonly StoredDocumentApprovalIndexItem[],
    documentId: string,
    actor: FileProofingActor,
  ): Promise<ApprovalRequest[]> {
    const approvals = await this.batchGetApprovalItems(pointers)
    return [...approvals.values()]
      .filter((approval) => readDocumentApprovalSubject(approval)?.documentId === documentId)
      .map((approval) => toApprovalRequest(approval, actor))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Reads pending Work Item approval transitions and fences their approval rows.
   *
   * @param scope - Work Item scope whose approval rows are checked.
   * @returns Pending transitions and commit-time approval row conditions.
   */
  async listPendingWorkItemApprovalCompletionTransitions(
    scope: FileProofingScope,
  ): Promise<PendingWorkItemApprovalCompletionTransition[]> {
    requireWorkItemScope(scope)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const items = await this.queryScope(scopeKey, 'APPROVAL#')
    const references: PendingWorkItemApprovalCompletionTransition[] = []
    for (const item of items) {
      if (!isStoredApprovalItem(item) || item.status !== 'pending' || item.subjectType !== 'work-item') {
        continue
      }
      if (item.workspaceId !== scope.workspaceId || item.teamId !== scope.teamId || item.issueId !== scope.issueId) {
        throw new FileProofingError(
          503,
          'InvalidApprovalState',
          'Stored Work Item approval scope metadata is inconsistent.',
        )
      }
      if (item.completionTransition === undefined) continue
      let completionTransition: string
      let approvalRecordKey: string
      try {
        completionTransition = normalizeWorkflowStatusId(item.completionTransition)
        if (!Number.isSafeInteger(item.revision) || item.revision <= 0) {
          throw new Error('Approval revision is invalid.')
        }
        approvalRecordKey = createApprovalRecordKey(item.id)
      } catch (error) {
        throw new FileProofingError(
          503,
          'InvalidApprovalState',
          'Stored Work Item approval completion transition is invalid.',
          { cause: error },
        )
      }
      if (item.recordKey !== approvalRecordKey) {
        throw new FileProofingError(
          503,
          'InvalidApprovalState',
          'Stored Work Item approval record key is inconsistent.',
        )
      }
      references.push({
        approvalId: item.id,
        revision: item.revision,
        completionTransition,
        conditionCheck: createPendingApprovalCompletionTransitionConditionCheck(
          this.tableName,
          item,
          completionTransition,
        ),
      })
    }
    return references
  }

  /** Reviewer decision を revision 条件付きで保存します。 */
  async decideApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    approvalId: string,
    input: CreateFileApprovalDecisionInput,
    auditContext?: MutationAuditContext,
    resolveCompletionTransition?: FileApprovalCompletionTransitionResolver,
  ): Promise<ApprovalRequest> {
    requireFileApprovalScope(scope)
    const expectedRevision = requireApprovalRevision(input.expectedRevision)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const current = await this.getApproval(scopeKey, approvalId)
    const fileSubject = readFileApprovalSubject(current)
    const file = fileSubject ? await this.getFile(scopeKey, fileSubject.fileId) : undefined
    if (file && fileSubject) {
      requireFileNotDeleted(file)
      requireFileRead(file, actor)
      if (file.currentVersionId !== fileSubject.versionId) {
        throw new FileProofingError(
          409,
          'ApprovalVersionStale',
          'The approved file version is no longer current.',
        )
      }
    }
    if (current.revision !== expectedRevision) {
      throw new FileProofingError(409, 'ApprovalRevisionConflict', 'Approval changed. Reload and try again.')
    }
    if (current.status !== 'pending') {
      throw new FileProofingError(409, 'ApprovalAlreadyCompleted', 'Approval is no longer pending.')
    }
    const reviewerIndex = current.reviewers.findIndex(
      (reviewer) => normalizeMemberKey(reviewer.memberKey) === normalizeMemberKey(actor.memberKey),
    )
    const reviewer = current.reviewers[reviewerIndex]
    if (!reviewer || reviewer.status !== 'pending') {
      throw new FileProofingError(403, 'ApprovalReviewerDenied', 'A pending reviewer decision is required.')
    }
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const reviewerStatus = mapApprovalDecision(input.decision)
    const comment = input.comment === undefined ||
        (typeof input.comment === 'string' && !input.comment.trim())
      ? undefined
      : requireLimitedText(
          input.comment,
          'Approval comment',
          FILE_APPROVAL_COMMENT_MAX_LENGTH,
        )
    const reviewers = current.reviewers.map((candidate, index) => index === reviewerIndex
      ? {
          ...candidate,
          status: reviewerStatus,
          decidedAt: now,
          ...(comment ? { comment } : {}),
        }
      : candidate)
    const status = aggregateApprovalStatus(reviewers)
    const isCompleted = status !== 'pending'
    const completionTransition = status === 'approved' && current.completionTransition &&
        scope.kind === 'work-item'
      ? await this.resolveCompletionTransition(
          current.completionTransition,
          resolveCompletionTransition,
        )
      : undefined
    const next: StoredApprovalItem = {
      ...current,
      revision: current.revision + 1,
      status,
      reviewers,
      updatedAt: now,
      ...(isCompleted ? { completedAt: now } : {}),
    }
    const transactionItems = createApprovalProjectionPutItems(
      this.tableName,
      next,
      current.revision,
    )
    if (file && fileSubject) {
      transactionItems.push(isCompleted
        ? createFilePendingApprovalUpdate(
            this.tableName,
            file,
            fileSubject.versionId,
            now,
            'decrement',
          )
        : createFileRevisionConditionCheck(this.tableName, file, fileSubject.versionId))
    }
    if (isCompleted) {
      transactionItems.push(createApprovalSummaryUpdate(
        this.tableName,
        scopeKey,
        now,
        {
          approvalId: current.id,
          dueAt: current.dueAt,
          pending: -1,
          ...(status === 'approved' ? { approved: 1 } : {}),
          ...(status === 'rejected' ? { rejected: 1 } : {}),
          ...(status === 'changes-requested' ? { changesRequested: 1 } : {}),
        },
        completionTransition?.expectedApprovalSummary,
      ))
    } else {
      transactionItems.push(createApprovalSummaryTouch(
        this.tableName,
        scopeKey,
        now,
      ))
    }
    if (completionTransition && this.workItemsTableName) {
      transactionItems.push(...completionTransition.configurationConditionChecks)
      const actualDateUpdate = createCompletionActualDateUpdate(
        completionTransition.actualDates,
        completionTransition.notificationSchedule,
      )
      transactionItems.push({
        Update: {
          TableName: this.workItemsTableName,
          Key: {
            directoryTeamId: `${scope.workspaceId}#team#${scope.teamId}`,
            issueId: scope.issueId,
          },
          UpdateExpression:
            'SET #workflowStatusId = :workflowStatusId, #statusCategory = :statusCategory, ' +
            '#workflowSchemaVersion = :workflowSchemaVersion, updatedAt = :updatedAt, ' +
            'revision = revision + :one' + actualDateUpdate.expression,
          ConditionExpression:
            'attribute_exists(issueId) AND revision = :expectedRevision',
          ExpressionAttributeNames: {
            '#statusCategory': 'statusCategory',
            '#workflowSchemaVersion': 'workflowSchemaVersion',
            '#workflowStatusId': 'workflowStatusId',
            ...actualDateUpdate.names,
          },
          ExpressionAttributeValues: {
            ':statusCategory': completionTransition.statusCategory,
            ':workflowSchemaVersion': completionTransition.workflowSchemaVersion,
            ':workflowStatusId': completionTransition.workflowStatusId,
            ':updatedAt': now,
            ':one': 1,
            ':expectedRevision': requirePositiveInteger(
              completionTransition.expectedRevision,
              'Work Item revision',
            ),
            ...actualDateUpdate.values,
          },
        },
      })
      const planningRevisionMutation = createPlanningRevisionIncrementTransactionItem(
        this.planningTableName,
        scope.workspaceId,
        now,
      )
      if (planningRevisionMutation) {
        transactionItems.push(planningRevisionMutation)
      }
    }
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: resolveApprovalDecisionEventType(status, reviewerStatus),
      ...resolveFileAuditEntity(scope),
      target: { type: 'approval', id: approvalId },
      action: status === 'approved' ? 'completed' : 'decision-recorded',
      metadata: {
        ...createApprovalAuditMetadata(scope, actor, current),
        approvalId,
        reviewerStatus,
        approvalStatus: status,
        completionTransition: status === 'approved' ? current.completionTransition : undefined,
        automation: completionTransition
          ? {
              action: 'work-item.transition',
              workflowStatusId: completionTransition.workflowStatusId,
            }
          : undefined,
        notificationCandidates: readApprovalRequesterKind(current) === 'member'
          ? [{
              memberKey: current.requestedByMemberKey,
              reason: status === 'approved' ? 'approval-completed' : 'approval-decision',
            }]
          : [],
      },
    })

    // Last, so these unconditional items never shift the cancellation indexes above.
    if (completionTransition?.completionSideEffectItems) {
      transactionItems.push(...completionTransition.completionSideEffectItems)
    }

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (isConditionalTransactionError(error)) {
        if (completionTransition) {
          throw new FileProofingError(
            409,
            'ApprovalCompletionTransitionConflict',
            'Workflow configuration or Work Item changed. Reload and try again.',
            { cause: error },
          )
        }
        throw new FileProofingError(
          409,
          'ApprovalRevisionConflict',
          'Approval changed. Reload and try again.',
          { cause: error },
        )
      }
      throw error
    }

    return toApprovalRequest(next, actor)
  }

  /** Approval request の保存済み遷移先を現在の workflow に対して解決します。 */
  private async resolveCompletionTransition(
    completionTransition: string,
    resolver: FileApprovalCompletionTransitionResolver | undefined,
  ) {
    if (!this.workItemsTableName || !resolver) {
      throw new FileProofingError(
        503,
        'ApprovalCompletionTransitionUnavailable',
        'Approval completion workflow transition is unavailable.',
      )
    }
    const resolved = await resolver(completionTransition)
    if (!resolved) {
      throw new FileProofingError(
        409,
        'ApprovalCompletionTransitionConflict',
        'Approval completion workflow transition is no longer available.',
      )
    }
    const workflowStatusId = normalizeWorkflowStatusId(resolved.workflowStatusId)
    if (
      workflowStatusId !== completionTransition ||
      resolved.workflowSchemaVersion !== WORK_ITEM_CONFIGURATION_SCHEMA_VERSION
    ) {
      throw new FileProofingError(
        409,
        'ApprovalCompletionTransitionConflict',
        'Approval completion workflow transition no longer matches the stored request.',
      )
    }
    return {
      ...resolved,
      workflowStatusId,
    }
  }

  /** Requester または manager が pending approval を revision 条件付きで取り消します。 */
  async cancelApproval(
    scope: FileProofingScope,
    actor: FileProofingActor,
    approvalId: string,
    input: CancelFileApprovalInput,
    auditContext?: MutationAuditContext,
  ): Promise<ApprovalRequest> {
    requireFileApprovalScope(scope)
    const expectedRevision = requireApprovalRevision(input.expectedRevision)
    await this.ensureReady()
    const scopeKey = createFileProofingScopeKey(scope)
    const current = await this.getApproval(scopeKey, approvalId)
    const fileSubject = readFileApprovalSubject(current)
    const file = fileSubject ? await this.getFile(scopeKey, fileSubject.fileId) : undefined
    if (file) {
      requireFileNotDeleted(file)
      requireFileRead(file, actor)
    }
    const isMemberRequester = readApprovalRequesterKind(current) === 'member' &&
      normalizeMemberKey(current.requestedByMemberKey) === normalizeMemberKey(actor.memberKey)
    if (!actor.canManage && !isMemberRequester) {
      throw new FileProofingError(
        403,
        'ApprovalCancelDenied',
        'Approval requester or manager access is required.',
      )
    }
    if (current.revision !== expectedRevision) {
      throw new FileProofingError(409, 'ApprovalRevisionConflict', 'Approval changed. Reload and try again.')
    }
    if (current.status !== 'pending') {
      throw new FileProofingError(409, 'ApprovalAlreadyCompleted', 'Approval is no longer pending.')
    }
    if (file && fileSubject && file.currentVersionId !== fileSubject.versionId) {
      throw new FileProofingError(
        409,
        'ApprovalVersionStale',
        'The approval file version is no longer current.',
      )
    }
    const now = auditContext?.occurredAt ?? new Date().toISOString()
    const next: StoredApprovalItem = {
      ...current,
      revision: current.revision + 1,
      status: 'cancelled',
      updatedAt: now,
      completedAt: now,
    }
    const transactionItems = createApprovalProjectionPutItems(
      this.tableName,
      next,
      current.revision,
    )
    if (file && fileSubject) {
      transactionItems.push(createFilePendingApprovalUpdate(
        this.tableName,
        file,
        fileSubject.versionId,
        now,
        'decrement',
      ))
    }
    transactionItems.push(createApprovalSummaryUpdate(
      this.tableName,
      scopeKey,
      now,
      { approvalId: current.id, dueAt: current.dueAt, pending: -1 },
    ))
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: scope.workspaceId,
      eventType: 'approval.cancelled',
      ...resolveFileAuditEntity(scope),
      target: { type: 'approval', id: approvalId },
      action: 'cancelled',
      metadata: {
        ...createApprovalAuditMetadata(scope, actor, current),
        approvalId,
        notificationCandidates: current.reviewers.map((reviewer) => ({
          memberKey: reviewer.memberKey,
          reason: 'approval-cancelled',
        })),
      },
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (isConditionalTransactionError(error)) {
        throw new FileProofingError(
          409,
          'ApprovalRevisionConflict',
          'Approval changed. Reload and try again.',
          { cause: error },
        )
      }
      throw error
    }

    return toApprovalRequest(next, actor)
  }

  /** Work Item の approval summary を返します。 */
  async getApprovalSummary(scope: FileProofingScope): Promise<ApprovalSummary> {
    requireWorkItemScope(scope)
    await this.ensureReady()
    const summary = await this.getItem<StoredApprovalSummaryItem>(
      createFileProofingScopeKey(scope),
      'APPROVAL_SUMMARY',
    )
    if (summary === undefined) return createEmptyApprovalSummary()
    if (!isStoredApprovalSummaryItem(summary)) {
      throw createApprovalSummaryUnavailableError()
    }
    return toApprovalSummary(summary)
  }

  /**
   * Reads a Work Item's approval counts with a condition check that keeps them unchanged.
   *
   * @param scope - Work Item scope.
   * @returns The counts and their commit-time condition check.
   */
  async readApprovalSummaryFence(scope: FileProofingScope): Promise<ApprovalSummaryFence> {
    const summary = await this.getApprovalSummary(scope)
    return {
      summary,
      conditionCheck: createApprovalSummaryConditionCheck(
        this.tableName,
        createFileProofingScopeKey(scope),
        summary,
      ),
    }
  }

  /** 複数 Work Item の approval summary projection を bounded batch read します。 */
  async getApprovalSummaries(
    scopes: readonly FileProofingScope[],
  ): Promise<ReadonlyMap<string, ApprovalSummary>> {
    await this.ensureReady()
    const scopeKeys = [...new Set(scopes.map((scope) => {
      requireWorkItemScope(scope)
      return createFileProofingScopeKey(scope)
    }))]
    const requestedScopeKeys = new Set(scopeKeys)
    const summaries = new Map<string, ApprovalSummary>(scopeKeys.map((scopeKey) => [
      scopeKey,
      createEmptyApprovalSummary(),
    ]))

    for (let index = 0; index < scopeKeys.length; index += 100) {
      let keys: Record<string, unknown>[] = scopeKeys.slice(index, index + 100).map((scopeKey) => ({
        scopeKey,
        recordKey: 'APPROVAL_SUMMARY',
      }))
      for (let attempt = 0; keys.length > 0 && attempt < 5; attempt += 1) {
        const response = await this.documentClient.send(new BatchGetCommand({
          RequestItems: {
            [this.tableName]: {
              ConsistentRead: true,
              Keys: keys,
            },
          },
        }))
        for (const item of response.Responses?.[this.tableName] ?? []) {
          if (
            !isStoredApprovalSummaryItem(item) ||
            !requestedScopeKeys.has(item.scopeKey)
          ) {
            throw createApprovalSummaryUnavailableError()
          }
          summaries.set(item.scopeKey, toApprovalSummary(item))
        }
        keys = response.UnprocessedKeys?.[this.tableName]?.Keys ?? []
      }
      if (keys.length > 0) {
        throw createApprovalSummaryUnavailableError()
      }
    }

    return summaries
  }

  /** Reviewer の未完了 approval を Workspace 横断で返します。 */
  async listReviewerApprovals(
    workspaceId: string,
    actor: FileProofingActor,
    options: ListReviewerApprovalsOptions = {},
  ): Promise<ReviewerApprovalPage> {
    await this.ensureReady()
    const scopeKey = createReviewerScopeKey(workspaceId, actor.memberKey)
    const limit = normalizeReviewerApprovalLimit(options.limit)
    const readBudget = limit * 5
    const approvals: ApprovalRequest[] = []
    let evaluated = 0
    let exclusiveStartKey: Record<string, unknown> | undefined = options.cursor
      ? decodeReviewerApprovalCursor(options.cursor, scopeKey)
      : undefined

    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'scopeKey = :scopeKey',
        ConsistentRead: true,
        ExclusiveStartKey: exclusiveStartKey,
        ExpressionAttributeValues: { ':scopeKey': scopeKey },
        Limit: Math.min(limit - approvals.length, readBudget - evaluated),
        ScanIndexForward: true,
      }))
      const items = (response.Items ?? []).filter(isStoredReviewerApprovalItem)
        .filter((item) => item.approvalStatus === 'pending' &&
          item.reviewerStatus === 'pending' &&
          normalizeMemberKey(item.reviewerMemberKey) === normalizeMemberKey(actor.memberKey))
      const approvalItems = await this.batchGetReviewerApprovalItems(items)
      const visibleItems = await Promise.all(items.map(async (item) => {
        const approval = approvalItems.get(createReviewerApprovalPointerKey(item))
        if (!approval || approval.status !== 'pending' || !approval.reviewers.some((reviewer) =>
          normalizeMemberKey(reviewer.memberKey) === normalizeMemberKey(actor.memberKey) &&
          reviewer.status === 'pending'
        )) {
          return undefined
        }
        const fileSubject = readFileApprovalSubject(approval)
        if (!fileSubject) return actor.guest ? undefined : approval
        const file = await this.getFile(item.sourceScopeKey, fileSubject.fileId, false)
        return file && !file.deletedAt && (!actor.guest || file.guestAccess) ? approval : undefined
      }))
      approvals.push(...visibleItems
        .filter((item): item is StoredApprovalItem => item !== undefined)
        .map((item) => toApprovalRequest(item, actor)))
      evaluated += response.Count ?? response.Items?.length ?? 0
      exclusiveStartKey = response.LastEvaluatedKey
    } while (approvals.length < limit && exclusiveStartKey && evaluated < readBudget)

    return {
      approvals,
      ...(exclusiveStartKey
        ? { nextCursor: encodeReviewerApprovalCursor(scopeKey, exclusiveStartKey) }
        : {}),
    }
  }

  /** 新規 file row と audit event を同じ transaction で保存します。 */
  private async putNewFile(item: StoredFileItem, auditContext?: MutationAuditContext) {
    const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
      Put: {
        TableName: this.tableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
      },
    }]
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: item.workspaceId,
      eventType: 'file.created',
      ...resolveStoredFileAuditEntity(item),
      target: { type: 'file', id: item.fileId },
      action: 'created',
      metadata: {
        actorMemberKey: item.createdByMemberKey,
        teamId: item.teamId,
        issueId: item.issueId,
        projectId: item.projectId,
        fileId: item.fileId,
        versionId: item.currentVersionId,
        targetType: item.targetType,
        targetId: item.targetId,
        deepLink: item.issueId
          ? `/teams/${encodeURIComponent(item.teamId)}/issues/${encodeURIComponent(item.issueId)}`
          : `/teams/${encodeURIComponent(item.teamId)}/projects/${encodeURIComponent(item.projectId ?? '')}/files`,
      },
    })

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
      return item
    } catch (error) {
      if (!isConditionalTransactionError(error)) {
        throw error
      }
      const existing = await this.getFile(item.scopeKey, item.fileId, false)
      if (existing) {
        requireMatchingIdempotencyFingerprint(existing.creationRequestFingerprint, auditContext)
        return existing
      }
      throw new FileProofingError(
        409,
        auditContext ? 'IdempotencyKeyReused' : 'FileVersionConflict',
        'File creation state changed. Reload and try again.',
        { cause: error },
      )
    }
  }

  /** Existing file row を revision と任意の pending approval count 条件付きで保存します。 */
  private async putFileWithAudit(
    item: StoredFileItem,
    expectedRevision: number,
    auditContext: MutationAuditContext | undefined,
    event: {
      /** Audit event type です。 */
      eventType: string
      /** Audit action です。 */
      action: string
      /** Audit metadata です。 */
      metadata: Readonly<Record<string, unknown>>
    },
    expectedPendingApprovalCount?: number,
  ) {
    const guardsPendingApprovals = expectedPendingApprovalCount !== undefined
    const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
      Put: {
        TableName: this.tableName,
        Item: item,
        ConditionExpression: 'revision = :expectedRevision' +
          (guardsPendingApprovals
            ? ' AND #pendingApprovalCount = :expectedPendingApprovalCount'
            : ''),
        ...(guardsPendingApprovals
          ? { ExpressionAttributeNames: { '#pendingApprovalCount': 'pendingApprovalCount' } }
          : {}),
        ExpressionAttributeValues: {
          ':expectedRevision': expectedRevision,
          ...(guardsPendingApprovals
            ? { ':expectedPendingApprovalCount': expectedPendingApprovalCount }
            : {}),
        },
      },
    }]
    addAuditItem(transactionItems, this.auditTableName, auditContext, {
      directoryId: item.workspaceId,
      eventType: event.eventType,
      ...resolveStoredFileAuditEntity(item),
      target: { type: 'file', id: item.fileId },
      action: event.action,
      metadata: event.metadata,
    })
    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactionItems }))
    } catch (error) {
      if (isConditionalTransactionError(error)) {
        throw new FileProofingError(409, 'FileVersionConflict', 'File changed. Reload and try again.', {
          cause: error,
        })
      }
      throw error
    }
  }

  /** Durable verification state を起点に scan status を revision 条件付きで確定します。 */
  private async persistVerifiedScanStatus(
    item: StoredFileItem,
    versionId: string,
    scanStatus: FileScanStatus,
  ) {
    const version = requireStoredVersion(item, versionId)
    const next = replaceStoredVersion(item, { ...version, scanStatus })
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: next,
        ConditionExpression: 'revision = :revision',
        ExpressionAttributeValues: { ':revision': item.revision },
      }))
      return next
    } catch (error) {
      if (!isConditionalWriteError(error)) {
        throw error
      }
      return this.getFile(item.scopeKey, item.fileId)
    }
  }

  /** Pending scan tag を更新し、file row に反映します。 */
  private async refreshScanStatuses(item: StoredFileItem) {
    const pendingVersions = item.versions.filter((version): version is StoredFileVersion & {
      objectVersionId: string
    } =>
      version.scanStatus === 'scanning' && version.objectVersionId !== undefined
    )
    if (pendingVersions.length === 0) {
      return item
    }
    const statuses = await Promise.all(pendingVersions.map(async (version) => {
      const status = await this.objectClient.getScanStatus(
        version.objectKey,
        version.objectVersionId,
      ).catch(() => version.scanStatus)
      if (status === 'available') {
        const completed = await this.objectClient.markCompleted(
          version.objectKey,
          version.objectVersionId,
        ).then(() => true, () => false)
        if (!completed) {
          return { versionId: version.id, status: version.scanStatus }
        }
      }
      return { versionId: version.id, status }
    }))
    const changed = statuses.some(({ versionId, status }) =>
      item.versions.find((version) => version.id === versionId)?.scanStatus !== status
    )
    if (!changed) {
      return item
    }
    const statusByVersion = new Map(statuses.map((entry) => [entry.versionId, entry.status]))
    const next: StoredFileItem = {
      ...item,
      revision: item.revision + 1,
      versions: item.versions.map((version) => ({
        ...version,
        scanStatus: statusByVersion.get(version.id) ?? version.scanStatus,
      })),
      updatedAt: new Date().toISOString(),
    }
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: next,
        ConditionExpression: 'revision = :revision',
        ExpressionAttributeValues: { ':revision': item.revision },
      }))
      return next
    } catch (error) {
      if (!isConditionalWriteError(error)) {
        throw error
      }
      return this.getFile(item.scopeKey, item.fileId)
    }
  }

  /** Compact reviewer pointers が参照する main approval rows を batch read します。 */
  private async batchGetReviewerApprovalItems(items: readonly StoredReviewerApprovalItem[]) {
    return this.batchGetApprovalItems(items)
  }

  /**
   * Reads the newest Document approval pointers of the given versions, newest first, with at most
   * {@link DOCUMENT_APPROVAL_POINTER_PAGE_LIMIT} Queries, so both the pointer pages and the
   * approval rows read later stay bounded however long the Document's approval history is.
   *
   * @param scopeKey - Document approval index partition.
   * @param documentId - Document whose pointers are read.
   * @param bounds - Versions whose approvals are wanted and how many of them to keep.
   * @returns At most `limit` matching pointers, newest first, and whether nothing older remains.
   */
  private async queryNewestDocumentApprovalPointers(
    scopeKey: string,
    documentId: string,
    bounds: DocumentApprovalReadBounds,
  ): Promise<{ items: StoredDocumentApprovalIndexItem[]; complete: boolean }> {
    const versionIds = new Set(bounds.versionIds)
    const items: StoredDocumentApprovalIndexItem[] = []
    if (versionIds.size === 0) return { items, complete: true }
    let exclusiveStartKey: QueryCommandInput['ExclusiveStartKey']
    for (let page = 0; page < DOCUMENT_APPROVAL_POINTER_PAGE_LIMIT; page += 1) {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'scopeKey = :scopeKey AND begins_with(recordKey, :recordPrefix)',
        ConsistentRead: true,
        ScanIndexForward: false,
        Limit: DOCUMENT_APPROVAL_POINTER_PAGE_SIZE,
        ExpressionAttributeValues: { ':scopeKey': scopeKey, ':recordPrefix': 'APPROVAL#' },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })).catch((error: unknown) => {
        throw new FileProofingError(
          isTransientDynamoDbError(error) ? 503 : 502,
          'DocumentApprovalsUnavailable',
          'The Document approvals could not be read. Try again.',
          { cause: error },
        )
      })
      for (const item of response.Items ?? []) {
        // The partition holds only this Document's pointers, so any other row would hide an
        // approval and fails closed instead of reading as no approval.
        if (!isCompleteDocumentApprovalPointer(item, documentId)) {
          throw new FileProofingError(
            503,
            'InvalidApprovalState',
            'A stored Document approval pointer is malformed.',
          )
        }
        if (!versionIds.has(item.versionId)) continue
        if (items.length === bounds.limit) return { items, complete: false }
        items.push(item)
      }
      exclusiveStartKey = response.LastEvaluatedKey
      if (exclusiveStartKey === undefined) return { items, complete: true }
    }
    return { items, complete: false }
  }

  /**
   * Reads main approval rows through pointers, keyed by scope key and approval ID.
   *
   * The keys are read in chunks of at most {@link BATCH_GET_MAX_KEYS}, the BatchGetItem limit,
   * and each chunk retries its unprocessed keys.
   *
   * @param items - Pointers to the Work Item scope and approval ID of each row.
   * @returns Approval rows that still exist.
   */
  private async batchGetApprovalItems(
    items: readonly ApprovalRowPointer[],
    options: ApprovalRowReadOptions = {},
  ) {
    const approvals = new Map<string, StoredApprovalItem>()
    const allKeys: Record<string, unknown>[] = [...new Map(items.map((item) => [
      createReviewerApprovalPointerKey(item),
      {
        scopeKey: item.sourceScopeKey,
        recordKey: createApprovalRecordKey(item.approvalId),
      },
    ])).values()]
    for (let index = 0; index < allKeys.length; index += BATCH_GET_MAX_KEYS) {
      await this.batchGetApprovalChunk(allKeys.slice(index, index + BATCH_GET_MAX_KEYS), approvals, options)
    }
    return approvals
  }

  /**
   * Reads one BatchGetItem-sized chunk of approval rows, retrying unprocessed keys.
   *
   * @param chunk - At most {@link BATCH_GET_MAX_KEYS} approval row keys.
   * @param approvals - Rows read so far, keyed by scope key and approval ID; filled in place.
   * @param options - Whether a malformed row fails the read instead of being skipped.
   */
  private async batchGetApprovalChunk(
    chunk: Record<string, unknown>[],
    approvals: Map<string, StoredApprovalItem>,
    options: ApprovalRowReadOptions,
  ) {
    let keys = chunk
    for (let attempt = 0; keys.length > 0 && attempt < 5; attempt += 1) {
      const response = await this.documentClient.send(new BatchGetCommand({
        RequestItems: {
          [this.tableName]: {
            ConsistentRead: true,
            Keys: keys,
          },
        },
      }))
      for (const item of response.Responses?.[this.tableName] ?? []) {
        if (options.rejectMalformed && !isCompleteStoredApprovalItem(item)) {
          throw new FileProofingError(
            503,
            'InvalidApprovalState',
            'A stored approval row is malformed.',
          )
        }
        if (isStoredApprovalItem(item)) {
          approvals.set(`${item.scopeKey}\0${item.id}`, item)
        }
      }
      keys = response.UnprocessedKeys?.[this.tableName]?.Keys ?? []
    }
    if (keys.length > 0) {
      throw new FileProofingError(
        503,
        'ReviewerApprovalsUnavailable',
        'Reviewer approvals could not be read completely.',
      )
    }
  }

  /** Scope partition を prefix query します。 */
  private async queryScope(scopeKey: string, recordPrefix?: string) {
    const input: QueryCommandInput = {
      TableName: this.tableName,
      KeyConditionExpression: recordPrefix
        ? 'scopeKey = :scopeKey AND begins_with(recordKey, :recordPrefix)'
        : 'scopeKey = :scopeKey',
      ConsistentRead: true,
      ExpressionAttributeValues: {
        ':scopeKey': scopeKey,
        ...(recordPrefix ? { ':recordPrefix': recordPrefix } : {}),
      },
    }
    const items: unknown[] = []
    let exclusiveStartKey: QueryCommandInput['ExclusiveStartKey']

    do {
      const response = await this.documentClient.send(new QueryCommand({
        ...input,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      items.push(...(response.Items ?? []))
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)

    return items
  }

  /** 保存済み immutable object versions を同期的に deleted quarantine へ移します。 */
  private async quarantineDeletedVersions(file: StoredFileItem) {
    await Promise.all(file.versions.flatMap((version) => version.objectVersionId
      ? [this.objectClient.quarantineDeletedVersion(version.objectKey, version.objectVersionId)]
      : []))
  }

  /** File に従属する review metadata を tombstone と同じ期限でTTL削除します。 */
  private async scheduleRelatedMetadataExpiry(
    file: StoredFileItem,
    expiresAt: number,
    retentionUntil: string,
  ) {
    const [annotations, approvalIndexes] = await Promise.all([
      this.queryScope(file.scopeKey, `ANNOTATION#${file.fileId}#`),
      this.queryScope(file.scopeKey, createFileApprovalIndexPrefix(file.fileId)),
    ])
    const relatedApprovalIndexes = approvalIndexes
      .filter(isStoredFileApprovalIndexItem)
      .filter((approvalIndex) => approvalIndex.fileId === file.fileId)
    const keys = [
      ...annotations.filter(isStoredAnnotationItem).map((annotation) => ({
        scopeKey: annotation.scopeKey,
        recordKey: annotation.recordKey,
      })),
      ...relatedApprovalIndexes.flatMap((approvalIndex) => [
        { scopeKey: approvalIndex.scopeKey, recordKey: approvalIndex.recordKey },
        {
          scopeKey: approvalIndex.scopeKey,
          recordKey: createApprovalRecordKey(approvalIndex.approvalId),
        },
        ...approvalIndex.reviewerMemberKeys.map((reviewerMemberKey) => ({
          scopeKey: createReviewerScopeKey(file.workspaceId, reviewerMemberKey),
          recordKey: `APPROVAL#${approvalIndex.dueAt}#${approvalIndex.approvalId}`,
        })),
      ]),
    ]

    for (let index = 0; index < keys.length; index += 20) {
      await Promise.all(keys.slice(index, index + 20).map(async (key) => {
        try {
          await this.documentClient.send(new UpdateCommand({
            TableName: this.tableName,
            Key: key,
            UpdateExpression: 'SET expiresAt = :expiresAt, retentionUntil = :retentionUntil',
            ConditionExpression: 'attribute_exists(scopeKey) AND attribute_exists(recordKey)',
            ExpressionAttributeValues: { ':expiresAt': expiresAt, ':retentionUntil': retentionUntil },
          }))
        } catch (error) {
          if (!isConditionalWriteError(error)) {
            throw error
          }
        }
      }))
    }
  }

  /** File row を取得します。 */
  private async getFile(scopeKey: string, fileId: string): Promise<StoredFileItem>
  private async getFile(
    scopeKey: string,
    fileId: string,
    required: false,
  ): Promise<StoredFileItem | undefined>
  private async getFile(scopeKey: string, fileId: string, required = true) {
    const item = await this.getItem<StoredFileItem>(scopeKey, createFileRecordKey(fileId))
    if (!item && required) {
      throw new FileProofingError(404, 'FileNotFound', 'File was not found.')
    }
    return item
  }

  /** Approval row を取得します。 */
  private async getApproval(scopeKey: string, approvalId: string): Promise<StoredApprovalItem>
  private async getApproval(
    scopeKey: string,
    approvalId: string,
    required: false,
  ): Promise<StoredApprovalItem | undefined>
  private async getApproval(scopeKey: string, approvalId: string, required = true) {
    const item = await this.getItem<StoredApprovalItem>(scopeKey, createApprovalRecordKey(approvalId))
    if (!item && required) {
      throw new FileProofingError(404, 'ApprovalNotFound', 'Approval was not found.')
    }
    return item
  }

  /** Generic row を取得します。 */
  private async getItem<T>(scopeKey: string, recordKey: string) {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { scopeKey, recordKey },
      ConsistentRead: true,
    }))
    return response.Item as T | undefined
  }

  /** Local DynamoDB table を一度だけ初期化します。 */
  private async ensureReady() {
    if (!this.bootstrapLocalTable || !this.dynamoDbClient) {
      return
    }
    this.tableReady ??= ensureLocalFileProofingTable(this.dynamoDbClient, this.tableName)
    await this.tableReady
  }
}

/**
 * Production/local environment から標準 file proofing client を作成します。
 *
 * @param fileTypeSettings - Workspace が受け付ける File 種別の読み取り port。省略時は既定の種別です。
 * @returns 設定済みの file proofing client。
 */
export function createDefaultFileProofingClient(
  fileTypeSettings?: FileTypeSettingsSource,
): FileProofingClient {
  const dynamoDbClient = createConfiguredDynamoDbClient()
  const documentClient =
    createPlanningRevisionFenceWriterDynamoDbDocumentClient(dynamoDbClient)
  const s3Endpoint = readEnvironment('AWS_ENDPOINT_URL_S3') ?? readEnvironment('AWS_ENDPOINT_URL')
  const s3Client = createAwsSdkClient(S3Client, {
    ...createAwsClientConfiguration(s3Endpoint),
    forcePathStyle: Boolean(s3Endpoint),
    requestChecksumCalculation: 'WHEN_REQUIRED',
  })
  const objectClient = new S3FileObjectClient(
    s3Client,
    readEnvironment('FILE_BUCKET_NAME') ?? 'mukuroji-files-local',
    readPositiveIntegerEnvironment('FILE_UPLOAD_URL_TTL_SECONDS', 600),
    readPositiveIntegerEnvironment('FILE_DOWNLOAD_URL_TTL_SECONDS', 300),
  )

  return new DynamoDbFileProofingClient(
    documentClient,
    readEnvironment('FILE_PROOFING_TABLE_NAME') ?? 'mukuroji-file-proofing',
    objectClient,
    {
      auditTableName: getConfiguredAuditTableName(),
      retentionDays: readPositiveIntegerEnvironment('FILE_RETENTION_DAYS', 30),
      workItemsTableName: readEnvironment('WORK_ITEMS_TABLE_NAME'),
      planningTableName: readEnvironment('PLANNING_TABLE_NAME'),
      dynamoDbClient,
      bootstrapLocalTable: shouldBootstrapLocalDynamoDb(),
      ...(fileTypeSettings ? { fileTypeSettings } : {}),
    },
  )
}

/** Scope を stable DynamoDB partition key へ変換します。 */
export function createFileProofingScopeKey(scope: FileProofingScope) {
  const workspaceId = requireText(scope.workspaceId, 'Workspace ID')
  const teamId = requireText(scope.teamId, 'Team ID')

  if (scope.kind === 'work-item') {
    return `WORKSPACE#${workspaceId}#TEAM#${teamId}#WORKITEM#${requireText(scope.issueId, 'Work Item ID')}`
  }
  if (scope.kind === 'project') {
    return `WORKSPACE#${workspaceId}#TEAM#${teamId}#PROJECT#${requireText(scope.projectId, 'Project ID')}`
  }
  throw new FileProofingError(400, 'InvalidFileScope', 'File scope is invalid.')
}

/** GuardDuty tag set を canonical scan status へ変換します。 */
export function mapGuardDutyScanStatus(tags: Tag[] | undefined): FileScanStatus {
  const status = tags?.find((tag) => tag.Key === GUARDDUTY_SCAN_STATUS_TAG)?.Value

  if (!status) {
    return 'scanning'
  }
  if (status === 'NO_THREATS_FOUND') {
    return 'available'
  }
  if (status === 'THREATS_FOUND') {
    return 'blocked'
  }
  if (status === 'UNSUPPORTED' || status === 'ACCESS_DENIED' || status === 'FAILED') {
    return 'failed'
  }
  return 'scanning'
}

/** Approval row 一覧から Work Item summary を作成します。 */
export function createApprovalSummary(approvals: readonly ApprovalRequest[]): ApprovalSummary {
  const now = Date.now()
  const pending = approvals.filter((approval) => approval.status === 'pending')
  const pendingDueAt = pending.map((approval) => approval.dueAt).sort()
  const nextDueAt = pendingDueAt[0]
  const updatedAt = approvals.reduce<string | undefined>(
    (latest, approval) =>
      latest === undefined || Date.parse(approval.updatedAt) > Date.parse(latest)
        ? approval.updatedAt
        : latest,
    undefined,
  )

  return {
    pendingCount: pending.length,
    overdueCount: pending.filter((approval) => Date.parse(approval.dueAt) < now).length,
    approvedCount: approvals.filter((approval) => approval.status === 'approved').length,
    rejectedCount: approvals.filter((approval) => approval.status === 'rejected').length,
    changesRequestedCount: approvals.filter(
      (approval) => approval.status === 'changes-requested',
    ).length,
    ...(nextDueAt ? { nextDueAt } : {}),
    ...(pendingDueAt.length > 0 ? { pendingDueAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

/** Approval がない Work Item の summary です。 */
function createEmptyApprovalSummary(): ApprovalSummary {
  return {
    pendingCount: 0,
    overdueCount: 0,
    approvedCount: 0,
    rejectedCount: 0,
    changesRequestedCount: 0,
  }
}

/** Creates the safe availability error used for incomplete or malformed summary reads. */
function createApprovalSummaryUnavailableError(): FileProofingError {
  return new FileProofingError(
    503,
    'ApprovalSummaryUnavailable',
    'Approval summaries could not be read completely.',
  )
}

/** Stored aggregate projection を時点依存の overdue count 付き response へ変換します。 */
function toApprovalSummary(item: StoredApprovalSummaryItem): ApprovalSummary {
  const dueDates = [...(item.pendingDueAt ?? [])].map(readApprovalDueAtKey).sort()
  const now = Date.now()
  return {
    pendingCount: item.pendingCount,
    overdueCount: dueDates.filter((dueAt) => Date.parse(dueAt) < now).length,
    approvedCount: item.approvedCount,
    rejectedCount: item.rejectedCount,
    changesRequestedCount: item.changesRequestedCount,
    ...(dueDates[0] ? { nextDueAt: dueDates[0] } : {}),
    ...(dueDates.length > 0 ? { pendingDueAt: dueDates } : {}),
    updatedAt: item.updatedAt,
  }
}

/** 同一期限の approval も区別できる pending due set key を作成します。 */
function createApprovalDueAtKey(dueAt: string, approvalId: string) {
  return `${dueAt}#${approvalId}`
}

/** Pending due set key から ISO dueAt を取得します。 */
function readApprovalDueAtKey(value: string) {
  const separatorIndex = value.indexOf('#')
  return separatorIndex > 0 ? value.slice(0, separatorIndex) : value
}

/** File record key を作成します。 */
function createFileRecordKey(fileId: string) {
  return `FILE#${requireText(fileId, 'File ID')}`
}

/** Creates the public file scope represented by one stored file row. */
function createFileScopeFromStoredItem(item: StoredFileItem): FileProofingScope {
  return {
    workspaceId: item.workspaceId,
    teamId: item.teamId,
    kind: item.issueId === undefined ? 'project' : 'work-item',
    ...(item.issueId === undefined
      ? { projectId: requireText(item.projectId, 'Project ID') }
      : { issueId: item.issueId }),
    ...(item.projectId === undefined ? {} : { projectId: item.projectId }),
  }
}

/** Approval record key を作成します。 */
function createApprovalRecordKey(approvalId: string) {
  return `APPROVAL#${requireText(approvalId, 'Approval ID')}`
}

/** File approval reverse projection の record key prefix を作成します。 */
function createFileApprovalIndexPrefix(fileId: string) {
  return `FILE_APPROVAL#${requireText(fileId, 'File ID')}#`
}

/** File approval reverse projection の record key を作成します。 */
function createFileApprovalIndexRecordKey(fileId: string, approvalId: string) {
  return `${createFileApprovalIndexPrefix(fileId)}${requireText(approvalId, 'Approval ID')}`
}

/** Annotation record prefix を作成します。 */
function createAnnotationRecordPrefix(fileId: string, versionId: string) {
  return `ANNOTATION#${requireText(fileId, 'File ID')}#${requireText(versionId, 'Version ID')}#`
}

/**
 * Builds the record key of an annotation delete receipt. The prefix does not start with
 * `ANNOTATION#`, so annotation queries never read receipts.
 *
 * @param scopeKey - Partition key of the file scope.
 * @param context - Mutation context whose idempotency key hash identifies the request.
 * @returns The receipt record key.
 */
function createAnnotationDeleteReceiptRecordKey(scopeKey: string, context: MutationAuditContext) {
  return `ANNOTATION_DELETE#${createMutationResourceId('annotation_delete', context, scopeKey)}`
}

/** Reviewer query partition key を作成します。 */
function createReviewerScopeKey(workspaceId: string, memberKey: string) {
  return `WORKSPACE#${requireText(workspaceId, 'Workspace ID')}#REVIEWER#${normalizeMemberKey(memberKey)}`
}

/**
 * Builds the partition key that lists approvals of one Document's versions.
 *
 * @param workspaceId - Workspace that owns the Document.
 * @param documentId - Document whose approvals are indexed.
 * @returns The Document approval index partition key.
 */
function createDocumentApprovalScopeKey(workspaceId: string, documentId: string) {
  return `WORKSPACE#${requireText(workspaceId, 'Workspace ID')}#DOCUMENT#${requireText(documentId, 'Document ID')}`
}

/** Compact reviewer pointer の map key を作成します。 */
function createReviewerApprovalPointerKey(item: ApprovalRowPointer) {
  return `${item.sourceScopeKey}\0${item.approvalId}`
}

/** Work Item activity と共有する canonical audit entity ID を作成します。 */
function createWorkItemAuditEntityId(scope: FileProofingScope) {
  requireWorkItemScope(scope)
  return `team/${scope.teamId}/issue/${scope.issueId}`
}

/** File scope の親 activity entity を解決します。 */
function resolveFileAuditEntity(scope: FileProofingScope): {
  /** Audit entity type です。 */
  entityType: 'work-item' | 'project'
  /** Audit entity ID です。 */
  entityId: string
} {
  return scope.kind === 'work-item'
    ? { entityType: 'work-item', entityId: createWorkItemAuditEntityId(scope) }
    : { entityType: 'project', entityId: requireText(scope.projectId, 'Project ID') }
}

/** Stored file row から親 activity entity を解決します。 */
function resolveStoredFileAuditEntity(item: StoredFileItem) {
  return item.issueId
    ? {
        entityType: 'work-item' as const,
        entityId: `team/${item.teamId}/issue/${item.issueId}`,
      }
    : {
        entityType: 'project' as const,
        entityId: requireText(item.projectId, 'Project ID'),
      }
}

/** Attachment target を scope から解決します。 */
function resolveAttachmentTarget(scope: FileProofingScope): {
  /** Attachment target 種別です。 */
  type: FileAttachmentTargetType
  /** Attachment target ID です。 */
  id: string
} {
  if (scope.commentId) {
    return { type: 'comment', id: requireText(scope.commentId, 'Comment ID') }
  }
  if (scope.kind === 'work-item') {
    return { type: 'work-item', id: requireText(scope.issueId, 'Work Item ID') }
  }
  return { type: 'project', id: requireText(scope.projectId, 'Project ID') }
}

/**
 * Validates and normalizes a direct upload request.
 *
 * The File type is resolved from the file name and the reported media type, and the stored media
 * type is the canonical one of that type, so a browser that reports no type still gets the right
 * one. Executables and other dangerous types are refused whatever the Workspace settings say.
 *
 * @param input - Untrusted upload request.
 * @param settings - File types the Workspace accepts.
 * @returns The display name, canonical media type, and size to store.
 * @throws FileProofingError `415 FileTypeNotAllowed` with the reason and accepted types when the
 *   type is dangerous, unrecognized, or not accepted by the Workspace.
 */
function normalizeUploadInput(input: CreateFileUploadInput, settings: WorkspaceFileTypeSettings) {
  const fileName = normalizeFileName(input.fileName)
  const resolution = resolveFileType(fileName, normalizeContentType(input.contentType))
  if (resolution.kind !== 'known') {
    throw createFileTypeRejection(resolution.kind, settings)
  }
  if (!isFileTypeAllowed(settings, resolution.type.id)) {
    throw createFileTypeRejection('not-allowed', settings)
  }
  const contentType = resolution.type.contentType
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    throw new FileProofingError(400, 'InvalidFileSize', 'File size must be a positive integer.')
  }
  if (input.sizeBytes > FILE_UPLOAD_MAX_SIZE_BYTES) {
    throw new FileProofingError(
      413,
      'FileTooLarge',
      `File exceeds the ${FILE_UPLOAD_MAX_SIZE_BYTES} byte upload limit.`,
    )
  }
  return { fileName, contentType, sizeBytes: input.sizeBytes }
}

/**
 * Creates the `415 FileTypeNotAllowed` error, which tells the client why and what it may attach.
 *
 * @param reason - Why the type was refused.
 * @param settings - File types the Workspace accepts.
 * @returns The error to throw.
 */
function createFileTypeRejection(
  reason: FileTypeRejectionReason,
  settings: WorkspaceFileTypeSettings,
): FileProofingError {
  return new FileProofingError(415, 'FileTypeNotAllowed', 'This file type cannot be attached.', {
    fileTypeRejection: { reason, allowedFileTypes: listAllowedFileTypes(settings) },
  })
}

/** File 名を path/control character なしの表示名へ正規化します。 */
function normalizeFileName(value: unknown) {
  const raw = requireLimitedText(value, 'File name', 255)
  const fileName = raw.split(/[\\/]/).at(-1)?.split('').filter((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint >= 32 && codePoint !== 127
  }).join('').trim()
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new FileProofingError(400, 'InvalidFileName', 'File name is invalid.')
  }
  return fileName
}

/**
 * Removes MIME type parameters and lowercases the essence. Browsers report an empty media type for
 * files they do not know (for example `.md`, `.xlsm`, or `.drawio`), so an empty string is kept and
 * the File type is decided by the extension.
 *
 * @param value - Untrusted media type from the upload request.
 * @returns Lowercase `type/subtype`, or an empty string when the browser reported none.
 * @throws FileProofingError `400 InvalidFileProofingInput` when the value is not a string.
 */
function normalizeContentType(value: unknown) {
  if (typeof value !== 'string') {
    throw new FileProofingError(400, 'InvalidFileProofingInput', 'File media type is required.')
  }
  return normalizeFileContentType(value)
}

/** MIME type を browser preview 種別へ変換します。 */
function resolvePreviewKind(contentType: string): FilePreviewKind {
  if (isInlineImageFileContentType(contentType)) {
    return 'image'
  }
  if (contentType === 'application/pdf') {
    return 'pdf'
  }
  if (isInlineVideoFileContentType(contentType)) {
    return 'video'
  }
  return 'none'
}

/**
 * Downgrades an inline access request to an attachment unless the media type is inline-safe.
 *
 * @param contentType - Canonical media type stored on the File version.
 * @param requested - Disposition requested by the caller.
 * @returns Disposition the signed access URL carries.
 */
function resolveAccessDisposition(
  contentType: string,
  requested: 'inline' | 'attachment',
): 'inline' | 'attachment' {
  return requested === 'inline' && isInlineSafeFileContentType(contentType) ? 'inline' : 'attachment'
}

/** Stored version を作成します。 */
function createStoredVersion(
  versionId: string,
  number: number,
  input: { fileName: string; contentType: string; sizeBytes: number },
  memberKey: string,
  createdAt: string,
  objectKey: string,
  requestFingerprint?: string,
): StoredFileVersion {
  return {
    id: versionId,
    number,
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    scanStatus: 'pending',
    previewKind: resolvePreviewKind(input.contentType),
    createdByMemberKey: normalizeMemberKey(memberKey),
    createdAt,
    objectKey,
    ...(requestFingerprint ? { requestFingerprint } : {}),
  }
}

/**
 * File body の非推測 object key を作成します。
 *
 * 表示名は DynamoDB と download 時の Content-Disposition が持つため key には含めません。
 * 日本語などの長い名前で S3 の key 上限 (1,024 byte) を超えないようにするためです。
 */
function createFileObjectKey(
  workspaceId: string,
  fileId: string,
  versionId: string,
) {
  return [
    'workspaces',
    encodeURIComponent(requireText(workspaceId, 'Workspace ID')),
    'files',
    encodeURIComponent(fileId),
    encodeURIComponent(versionId),
  ].join('/')
}

/**
 * Reads the File ID from a File body object key, with or without the legacy file name suffix.
 *
 * @param objectKey - Object key in the file bucket.
 * @returns The File ID, or undefined for a key that is not a File body.
 */
function readFileIdFromObjectKey(objectKey: string): string | undefined {
  const [root, , area, fileId] = objectKey.split('/')
  if (root !== 'workspaces' || area !== 'files' || !fileId) {
    return undefined
  }
  try {
    return decodeURIComponent(fileId)
  } catch {
    return undefined
  }
}

/** Stored file を API response へ変換します。 */
function toFileAttachment(item: StoredFileItem, actor: FileProofingActor): FileAttachment {
  const versions = [...item.versions].sort((left, right) => right.number - left.number)
  const current = requireStoredVersion(item, item.currentVersionId)
  const canRead = !actor.guest || item.guestAccess
  const hasPendingApproval = item.pendingApprovalCount > 0
  const capabilities: FileAttachmentCapabilities = {
    canDownload: canRead,
    canUploadVersion: actor.canWrite && !hasPendingApproval,
    canDelete: !actor.guest && !hasPendingApproval && (
      actor.canManage || item.createdByMemberKey === actor.memberKey
    ),
    canAnnotate: actor.canWrite,
    canRequestApproval: actor.canWrite && !actor.guest && item.targetType !== 'comment',
  }
  return {
    id: item.fileId,
    name: item.name,
    targetType: item.targetType,
    targetId: item.targetId,
    versionCount: item.versions.length,
    versions: versions.map(toFileVersion),
    currentVersion: toFileVersion(current),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    guestAccess: item.guestAccess,
    ...(item.deletedAt ? { deletedAt: item.deletedAt } : {}),
    ...(item.retentionUntil ? { retentionUntil: item.retentionUntil } : {}),
    capabilities,
  }
}

/** Stored version の内部 object key を response から除外します。 */
function toFileVersion(version: StoredFileVersion): FileVersion {
  const {
    objectKey: _objectKey,
    objectVersionId: _objectVersionId,
    requestFingerprint: _requestFingerprint,
    ...view
  } = version
  return view
}

/** Stored annotation を capability 付き response へ変換します。 */
function toFileAnnotation(item: StoredAnnotationItem, actor: FileProofingActor): FileAnnotation {
  const {
    scopeKey: _scopeKey,
    recordKey: _recordKey,
    entryType: _entryType,
    requestFingerprint: _requestFingerprint,
    ...annotation
  } = item
  const isAuthor = normalizeMemberKey(item.authorMemberKey) === normalizeMemberKey(actor.memberKey)
  return {
    ...annotation,
    capabilities: {
      canResolve: actor.canWrite && !actor.guest,
      canDelete: actor.canWrite && !actor.guest && isAuthor,
    },
  }
}

/**
 * Builds the key that groups annotation counts by file version.
 *
 * @param fileId - Annotated file.
 * @param versionId - Annotated version.
 * @returns The grouping key.
 */
function createAnnotationCountKey(fileId: string, versionId: string) {
  return `${fileId}#${versionId}`
}

/**
 * Counts unresolved annotations per file version.
 *
 * @param items - Raw `ANNOTATION#` rows of one scope.
 * @returns Unresolved counts keyed by {@link createAnnotationCountKey}.
 */
function countUnresolvedAnnotations(items: readonly unknown[]) {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!isStoredAnnotationItem(item) || item.resolvedAt !== undefined) continue
    const key = createAnnotationCountKey(item.fileId, item.versionId)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

/**
 * Adds the current-version unresolved annotation count to a projected file.
 *
 * @param file - Projected file.
 * @param counts - Unresolved counts of the scope.
 * @returns The file with `unresolvedAnnotationCount`.
 */
function withUnresolvedAnnotationCount(
  file: FileAttachment,
  counts: ReadonlyMap<string, number>,
): FileAttachment {
  return {
    ...file,
    unresolvedAnnotationCount: counts.get(createAnnotationCountKey(file.id, file.currentVersion.id)) ?? 0,
  }
}

/**
 * Finds the latest not-cancelled approval of a file's current version.
 *
 * @param approvals - Approval rows of the scope.
 * @param file - Projected file.
 * @returns The approval that decides the deliverable state, if any.
 */
function findCurrentVersionApproval(
  approvals: readonly StoredApprovalItem[],
  file: FileAttachment,
): StoredApprovalItem | undefined {
  let latest: StoredApprovalItem | undefined
  for (const approval of approvals) {
    if (
      approval.subjectType !== 'file-version' ||
      approval.fileId !== file.id ||
      approval.versionId !== file.currentVersion.id ||
      approval.status === 'cancelled'
    ) {
      continue
    }
    if (!latest || approval.createdAt.localeCompare(latest.createdAt) > 0) {
      latest = approval
    }
  }
  return latest
}

/**
 * Maps an approval status to the deliverable approval state.
 *
 * @param status - Approval status.
 * @returns The deliverable approval state; `cancelled` reads as `none`.
 */
function toDeliverableApprovalState(status: ApprovalRequestStatus): ProjectDeliverableApprovalState {
  return status === 'cancelled' ? 'none' : status
}

/** 保存済み approval から File version subject を安全に復元します。 */
function readFileApprovalSubject(item: StoredApprovalItem) {
  if (item.subjectType === 'work-item' || item.subjectType === 'document-version') return undefined
  if (typeof item.fileId === 'string' && item.fileId && typeof item.versionId === 'string' && item.versionId) {
    return { fileId: item.fileId, versionId: item.versionId }
  }
  throw new FileProofingError(
    503,
    'InvalidApprovalState',
    'File approval subject metadata is incomplete.',
  )
}

/**
 * Reads the Document version subject of a stored approval, failing closed for incomplete metadata.
 *
 * @param item - Stored approval row.
 * @returns The Document and version IDs, or undefined for other subjects.
 */
function readDocumentApprovalSubject(item: StoredApprovalItem) {
  if (item.subjectType !== 'document-version') return undefined
  if (typeof item.documentId === 'string' && item.documentId && typeof item.versionId === 'string' && item.versionId) {
    return { documentId: item.documentId, versionId: item.versionId }
  }
  throw new FileProofingError(
    503,
    'InvalidApprovalState',
    'Document approval subject metadata is incomplete.',
  )
}

/**
 * Reads the requester kind of a stored approval, failing closed for an unknown or missing value.
 *
 * @param item - Stored approval row.
 * @returns Whether a Workspace member or a service requested the approval.
 */
function readApprovalRequesterKind(item: StoredApprovalItem) {
  if (item.requestedByKind === 'member' || item.requestedByKind === 'service') {
    return item.requestedByKind
  }
  throw new FileProofingError(
    503,
    'InvalidApprovalState',
    'Approval requester metadata is invalid.',
  )
}

/** Stored approval を actor capability 付き response へ変換します。 */
function toApprovalRequest(item: StoredApprovalItem, actor: FileProofingActor): ApprovalRequest {
  const isPendingReviewer = item.reviewers.some((reviewer) =>
    normalizeMemberKey(reviewer.memberKey) === normalizeMemberKey(actor.memberKey) &&
    reviewer.status === 'pending'
  )
  const fileSubject = readFileApprovalSubject(item)
  const documentSubject = readDocumentApprovalSubject(item)
  const requestedByKind = readApprovalRequesterKind(item)
  const approval = {
    id: item.id,
    teamId: item.teamId,
    ...(item.issueId ? { issueId: item.issueId } : {}),
    ...(item.projectId ? { projectId: item.projectId } : {}),
    revision: item.revision,
    status: item.status,
    reviewers: item.reviewers,
    dueAt: item.dueAt,
    requestedByMemberKey: item.requestedByMemberKey,
    requestedByKind,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.completedAt ? { completedAt: item.completedAt } : {}),
    capabilities: {
      canDecide: isPendingReviewer && item.status === 'pending',
      canCancel: item.status === 'pending' && (
        actor.canManage || (
          requestedByKind === 'member' &&
          normalizeMemberKey(item.requestedByMemberKey) === normalizeMemberKey(actor.memberKey)
        )
      ),
    },
  }
  if (fileSubject) {
    return {
      ...approval,
      subjectType: 'file-version',
      fileId: fileSubject.fileId,
      versionId: fileSubject.versionId,
    }
  }
  if (documentSubject) {
    return {
      ...approval,
      subjectType: 'document-version',
      documentId: documentSubject.documentId,
      versionId: documentSubject.versionId,
    }
  }
  return {
    ...approval,
    subjectType: 'work-item',
  }
}

/** Stored file 内の version を取得します。 */
function requireStoredVersion(item: StoredFileItem, versionId: string) {
  const version = item.versions.find((candidate) => candidate.id === versionId)
  if (!version) {
    throw new FileProofingError(404, 'FileVersionNotFound', 'File version was not found.')
  }
  return version
}

/** Upload 完了で固定した immutable object version ID を取得します。 */
function requireStoredObjectVersionId(version: StoredFileVersion) {
  if (!version.objectVersionId || !version.verifiedAt) {
    throw new FileProofingError(
      423,
      'FileUploadIncomplete',
      'File upload must be completed before this operation is allowed.',
    )
  }
  return version.objectVersionId
}

/** Stored file 内の version を置換します。 */
function replaceStoredVersion(item: StoredFileItem, nextVersion: StoredFileVersion): StoredFileItem {
  return {
    ...item,
    revision: item.revision + 1,
    versions: item.versions.map((version) =>
      version.id === nextVersion.id ? nextVersion : version
    ),
    updatedAt: nextVersion.verifiedAt ?? new Date().toISOString(),
  }
}

/** Soft deleted file を mutation から拒否します。 */
function requireFileNotDeleted(file: StoredFileItem) {
  if (file.deletedAt) {
    throw new FileProofingError(410, 'FileDeleted', 'File is in retention and cannot be changed.')
  }
}

/** Actor に file write capability があることを検証します。 */
function requireFileWrite(actor: FileProofingActor) {
  if (!actor.canWrite || actor.guest) {
    throw new FileProofingError(403, 'FileWriteDenied', 'File write access is required.')
  }
}

/** Actor に Work Item approval 作成 capability があることを検証します。 */
function requireApprovalWrite(actor: FileProofingActor) {
  if (!actor.canWrite || actor.guest) {
    throw new FileProofingError(
      403,
      'ApprovalWriteDenied',
      'Work Item approval write access is required.',
    )
  }
}

/** Actor が file を read できることを検証します。 */
function requireFileRead(file: StoredFileItem, actor: FileProofingActor) {
  if (actor.guest && !file.guestAccess) {
    throw new FileProofingError(403, 'FileGuestAccessDenied', 'This file is not shared with guests.')
  }
}

/** GuardDuty clean 以外の object access を拒否します。 */
function requireAvailableScanStatus(status: FileScanStatus) {
  if (status === 'available') {
    return
  }
  if (status === 'blocked') {
    throw new FileProofingError(423, 'FileThreatDetected', 'Malware scanning blocked this file.')
  }
  if (status === 'failed') {
    throw new FileProofingError(423, 'FileScanFailed', 'File scanning did not complete safely.')
  }
  throw new FileProofingError(423, 'FileScanPending', 'File scanning is still in progress.')
}

/** Annotation anchor を media type に合わせて検証します。 */
function normalizeAnnotationAnchor(anchor: AnnotationAnchor, previewKind: FilePreviewKind) {
  if (previewKind === 'none' || anchor.kind !== previewKind) {
    throw new FileProofingError(400, 'InvalidAnnotationAnchor', 'Annotation media type is invalid.')
  }
  const x = normalizeCoordinate(anchor.x, 'Annotation X coordinate')
  const y = normalizeCoordinate(anchor.y, 'Annotation Y coordinate')
  if (anchor.kind === 'pdf') {
    if (!Number.isSafeInteger(anchor.pageNumber) || (anchor.pageNumber ?? 0) < 1) {
      throw new FileProofingError(400, 'InvalidAnnotationAnchor', 'PDF page number is invalid.')
    }
    return { kind: 'pdf', x, y, pageNumber: anchor.pageNumber! } satisfies AnnotationAnchor
  }
  if (anchor.kind === 'video') {
    if (!Number.isSafeInteger(anchor.timecodeMs) || (anchor.timecodeMs ?? -1) < 0) {
      throw new FileProofingError(400, 'InvalidAnnotationAnchor', 'Video timecode is invalid.')
    }
    return { kind: 'video', x, y, timecodeMs: anchor.timecodeMs! } satisfies AnnotationAnchor
  }
  return { kind: 'image', x, y } satisfies AnnotationAnchor
}

/** 0..1 coordinate を検証します。 */
function normalizeCoordinate(value: unknown, label: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new FileProofingError(400, 'InvalidAnnotationAnchor', `${label} is invalid.`)
  }
  return value
}

/** Approval decision を reviewer status へ変換します。 */
function mapApprovalDecision(decision: CreateFileApprovalDecisionInput['decision']): ApprovalReviewerStatus {
  if (decision === 'approve') {
    return 'approved'
  }
  if (decision === 'reject') {
    return 'rejected'
  }
  if (decision === 'request-changes') {
    return 'changes-requested'
  }
  throw new FileProofingError(400, 'InvalidApprovalDecision', 'Approval decision is invalid.')
}

/** Reviewer statuses を request 全体の状態へ集約します。 */
function aggregateApprovalStatus(reviewers: readonly ApprovalReviewer[]): ApprovalRequestStatus {
  if (reviewers.some((reviewer) => reviewer.status === 'rejected')) {
    return 'rejected'
  }
  if (reviewers.some((reviewer) => reviewer.status === 'changes-requested')) {
    return 'changes-requested'
  }
  if (reviewers.every((reviewer) => reviewer.status === 'approved')) {
    return 'approved'
  }
  return 'pending'
}

/** Reviewer decision と aggregate state から activity event type を選択します。 */
function resolveApprovalDecisionEventType(
  status: ApprovalRequestStatus,
  reviewerStatus: ApprovalReviewerStatus,
) {
  if (status === 'approved') {
    return 'approval.completed'
  }
  if (reviewerStatus === 'rejected') {
    return 'approval.rejected'
  }
  if (reviewerStatus === 'changes-requested') {
    return 'approval.changes-requested'
  }
  return 'approval.approved'
}

/** Workflow transition ID を configuration status ID と同じ形式へ正規化します。 */
function normalizeWorkflowStatusId(value: unknown) {
  const workflowStatusId = typeof value === 'string' ? value.trim() : ''
  if (
    workflowStatusId &&
    workflowStatusId.length <= 128 &&
    /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/i.test(workflowStatusId)
  ) {
    return workflowStatusId
  }
  throw new FileProofingError(
    400,
    'InvalidApprovalTransition',
    'Approval completion transition is invalid.',
  )
}

/** Approval main/projection rows の transaction items を作成します。 */
function createApprovalProjectionPutItems(
  tableName: string,
  approval: StoredApprovalItem,
  expectedRevision?: number,
) {
  const transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
    Put: {
      TableName: tableName,
      Item: approval,
      ConditionExpression: expectedRevision === undefined
        ? 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)'
        : 'revision = :expectedRevision',
      ...(expectedRevision === undefined
        ? {}
        : { ExpressionAttributeValues: { ':expectedRevision': expectedRevision } }),
    },
  }]
  const fileSubject = readFileApprovalSubject(approval)
  if (fileSubject) {
    const fileApprovalIndex: StoredFileApprovalIndexItem = {
      scopeKey: approval.scopeKey,
      recordKey: createFileApprovalIndexRecordKey(fileSubject.fileId, approval.id),
      entryType: 'file-approval-index',
      fileId: fileSubject.fileId,
      approvalId: approval.id,
      dueAt: approval.dueAt,
      reviewerMemberKeys: approval.reviewers.map((reviewer) => reviewer.memberKey),
    }
    transactionItems.push({ Put: { TableName: tableName, Item: fileApprovalIndex } })
  }
  const documentSubject = readDocumentApprovalSubject(approval)
  if (documentSubject) {
    const documentApprovalIndex: StoredDocumentApprovalIndexItem = {
      scopeKey: createDocumentApprovalScopeKey(approval.workspaceId, documentSubject.documentId),
      recordKey: `APPROVAL#${approval.createdAt}#${approval.id}`,
      entryType: 'document-approval-index',
      documentId: documentSubject.documentId,
      versionId: documentSubject.versionId,
      approvalId: approval.id,
      sourceScopeKey: approval.scopeKey,
    }
    transactionItems.push({ Put: { TableName: tableName, Item: documentApprovalIndex } })
  }
  for (const reviewer of approval.reviewers) {
    const projection: StoredReviewerApprovalItem = {
      scopeKey: createReviewerScopeKey(approval.workspaceId, reviewer.memberKey),
      recordKey: `APPROVAL#${approval.dueAt}#${approval.id}`,
      entryType: 'reviewer-approval',
      approvalId: approval.id,
      dueAt: approval.dueAt,
      reviewerMemberKey: reviewer.memberKey,
      reviewerStatus: reviewer.status,
      approvalStatus: approval.status,
      sourceScopeKey: approval.scopeKey,
      ...(approval.status === 'pending'
        ? {}
        : { expiresAt: epochSecondsAfterDays(approval.updatedAt, 30) }),
    }
    transactionItems.push({ Put: { TableName: tableName, Item: projection } })
  }
  return transactionItems
}

/** File が read 時点から変更・削除されていないことを transaction 内で確認します。 */
function createFileRevisionConditionCheck(
  tableName: string,
  file: StoredFileItem,
  expectedVersionId = file.currentVersionId,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: { scopeKey: file.scopeKey, recordKey: file.recordKey },
      ConditionExpression:
        '#revision = :fileRevision AND #currentVersionId = :versionId AND attribute_not_exists(#deletedAt)',
      ExpressionAttributeNames: {
        '#currentVersionId': 'currentVersionId',
        '#deletedAt': 'deletedAt',
        '#revision': 'revision',
      },
      ExpressionAttributeValues: {
        ':fileRevision': file.revision,
        ':versionId': expectedVersionId,
      },
    },
  }
}

/** Pending approval count と file revision を同じ transaction で増減します。 */
function createFilePendingApprovalUpdate(
  tableName: string,
  file: StoredFileItem,
  expectedVersionId: string,
  updatedAt: string,
  mode: 'increment' | 'decrement',
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: tableName,
      Key: { scopeKey: file.scopeKey, recordKey: file.recordKey },
      UpdateExpression:
        'SET #pending = if_not_exists(#pending, :zero) + :delta, #revision = #revision + :one, #updatedAt = :updatedAt',
      ConditionExpression:
        '#revision = :fileRevision AND #currentVersionId = :versionId AND attribute_not_exists(#deletedAt)' +
        (mode === 'decrement' ? ' AND #pending >= :one' : ''),
      ExpressionAttributeNames: {
        '#currentVersionId': 'currentVersionId',
        '#deletedAt': 'deletedAt',
        '#pending': 'pendingApprovalCount',
        '#revision': 'revision',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':delta': mode === 'increment' ? 1 : -1,
        ':fileRevision': file.revision,
        ':one': 1,
        ':updatedAt': updatedAt,
        ':versionId': expectedVersionId,
        ':zero': 0,
      },
    },
  }
}

/**
 * Approval mutation と同じ transaction で aggregate projection を増減します。
 *
 * @param tableName - File proofing table that owns the aggregate.
 * @param scopeKey - Work Item approval partition key.
 * @param updatedAt - Mutation timestamp.
 * @param delta - Count changes.
 * @param expected - Counts the update requires before it applies, when a completion Gate judged them.
 * @returns The conditional aggregate update.
 */
function createApprovalSummaryUpdate(
  tableName: string,
  scopeKey: string,
  updatedAt: string,
  delta: ApprovalSummaryDelta,
  expected?: ApprovalSummaryCounts,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  const conditions = [
    ...(delta.pending < 0 ? ['attribute_exists(scopeKey) AND #pending >= :one'] : []),
    ...(expected
      ? ['#pending = :expectedPending AND #approved = :expectedApproved AND #changes = :expectedChanges']
      : []),
  ]
  return {
    Update: {
      TableName: tableName,
      Key: { scopeKey, recordKey: 'APPROVAL_SUMMARY' },
      UpdateExpression:
        'SET #entryType = if_not_exists(#entryType, :entryType), ' +
        '#pending = if_not_exists(#pending, :zero) + :pendingDelta, ' +
        '#approved = if_not_exists(#approved, :zero) + :approvedDelta, ' +
        '#rejected = if_not_exists(#rejected, :zero) + :rejectedDelta, ' +
        '#changes = if_not_exists(#changes, :zero) + :changesDelta, ' +
        '#updatedAt = :updatedAt ' +
        (delta.pending > 0
          ? 'ADD #pendingDueAt :dueAtSet'
          : 'DELETE #pendingDueAt :dueAtSet'),
      ...(conditions.length > 0 ? { ConditionExpression: conditions.join(' AND ') } : {}),
      ExpressionAttributeNames: {
        '#approved': 'approvedCount',
        '#changes': 'changesRequestedCount',
        '#entryType': 'entryType',
        '#pending': 'pendingCount',
        '#pendingDueAt': 'pendingDueAt',
        '#rejected': 'rejectedCount',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':approvedDelta': delta.approved ?? 0,
        ':changesDelta': delta.changesRequested ?? 0,
        ':entryType': 'approval-summary',
        ':dueAtSet': new Set([createApprovalDueAtKey(delta.dueAt, delta.approvalId)]),
        ':pendingDelta': delta.pending,
        ':rejectedDelta': delta.rejected ?? 0,
        ':updatedAt': updatedAt,
        ':zero': 0,
        ...(delta.pending < 0 ? { ':one': 1 } : {}),
        ...(expected
          ? {
              ':expectedPending': expected.pendingCount,
              ':expectedApproved': expected.approvedCount,
              ':expectedChanges': expected.changesRequestedCount,
            }
          : {}),
      },
    },
  }
}

/**
 * Builds a condition check that keeps a Work Item's approval counts as they were read.
 *
 * A missing summary row reads as zero counts, so zero counts also accept a missing row.
 *
 * @param tableName - File proofing table that owns the aggregate.
 * @param scopeKey - Work Item approval partition key.
 * @param observed - Counts that were read.
 * @returns The condition check.
 */
function createApprovalSummaryConditionCheck(
  tableName: string,
  scopeKey: string,
  observed: ApprovalSummaryCounts,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  const counts = '#pending = :pending AND #approved = :approved AND #changes = :changes'
  const empty = observed.pendingCount === 0 &&
    observed.approvedCount === 0 &&
    observed.changesRequestedCount === 0
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: { scopeKey, recordKey: 'APPROVAL_SUMMARY' },
      ConditionExpression: empty ? `attribute_not_exists(scopeKey) OR (${counts})` : counts,
      ExpressionAttributeNames: {
        '#approved': 'approvedCount',
        '#changes': 'changesRequestedCount',
        '#pending': 'pendingCount',
      },
      ExpressionAttributeValues: {
        ':approved': observed.approvedCount,
        ':changes': observed.changesRequestedCount,
        ':pending': observed.pendingCount,
      },
    },
  }
}

/**
 * Advances aggregate causal evidence when a reviewer decision keeps the approval pending.
 *
 * @param tableName - File proofing table that owns the aggregate.
 * @param scopeKey - Work Item approval partition key.
 * @param updatedAt - Canonical reviewer decision timestamp.
 * @returns Conditional aggregate touch committed with the reviewer decision.
 */
function createApprovalSummaryTouch(
  tableName: string,
  scopeKey: string,
  updatedAt: string,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: tableName,
      Key: { scopeKey, recordKey: 'APPROVAL_SUMMARY' },
      UpdateExpression: 'SET #updatedAt = :updatedAt',
      ConditionExpression:
        'attribute_exists(scopeKey) AND #entryType = :entryType AND #pending >= :one',
      ExpressionAttributeNames: {
        '#entryType': 'entryType',
        '#pending': 'pendingCount',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':entryType': 'approval-summary',
        ':one': 1,
        ':updatedAt': updatedAt,
      },
    },
  }
}

/**
 * Builds the approval-row condition used while changing a Work Item Type.
 *
 * @param tableName - File Proofing table that stores the approval row.
 * @param item - Approval row read during type-change validation.
 * @param completionTransition - Normalized completion status identifier.
 * @returns A condition check that fences the observed approval row.
 */
function createPendingApprovalCompletionTransitionConditionCheck(
  tableName: string,
  item: StoredApprovalItem,
  completionTransition: string,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: {
        scopeKey: item.scopeKey,
        recordKey: item.recordKey,
      },
      ConditionExpression: [
        'attribute_exists(scopeKey)',
        'attribute_exists(recordKey)',
        '#entryType = :entryType',
        '#subjectType = :subjectType',
        '#status = :status',
        '#revision = :revision',
        '#completionTransition = :completionTransition',
      ].join(' AND '),
      ExpressionAttributeNames: {
        '#completionTransition': 'completionTransition',
        '#entryType': 'entryType',
        '#revision': 'revision',
        '#status': 'status',
        '#subjectType': 'subjectType',
      },
      ExpressionAttributeValues: {
        ':completionTransition': completionTransition,
        ':entryType': 'approval',
        ':revision': item.revision,
        ':status': 'pending',
        ':subjectType': 'work-item',
      },
    },
  }
}

/** Optional audit event を state transaction へ追加します。 */
function addAuditItem(
  transactionItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
  tableName: string | undefined,
  context: MutationAuditContext | undefined,
  input: Parameters<typeof createMutationAuditEventPut>[2],
) {
  const item = createMutationAuditEventPut(tableName, context, input)
  if (item) {
    transactionItems.push(item)
  }
}

/** File mutation 共通の audit/outbox metadata を作成します。 */
function createFileAuditMetadata(
  scope: FileProofingScope,
  actor: FileProofingActor,
  fileId: string,
  versionId: string,
) {
  return {
    actorMemberKey: actor.memberKey,
    teamId: scope.teamId,
    issueId: scope.issueId,
    projectId: scope.projectId,
    commentId: scope.commentId,
    fileId,
    versionId,
    deepLink: scope.issueId
      ? `/teams/${encodeURIComponent(scope.teamId)}/issues/${encodeURIComponent(scope.issueId)}`
      : `/teams/${encodeURIComponent(scope.teamId)}/projects/${encodeURIComponent(scope.projectId ?? '')}/files`,
  }
}

/** File/Work Item approval 共通の audit/outbox metadata を作成します。 */
function createApprovalAuditMetadata(
  scope: FileProofingScope,
  actor: FileProofingActor,
  approval: StoredApprovalItem,
) {
  const fileSubject = readFileApprovalSubject(approval)
  const documentSubject = readDocumentApprovalSubject(approval)
  return {
    actorMemberKey: actor.memberKey,
    actorKind: actor.kind ?? 'member',
    requesterKey: approval.requestedByMemberKey,
    requesterKind: readApprovalRequesterKind(approval),
    subjectType: fileSubject ? 'file-version' : documentSubject ? 'document-version' : 'work-item',
    teamId: scope.teamId,
    issueId: scope.issueId,
    projectId: scope.projectId,
    ...(fileSubject ? { fileId: fileSubject.fileId, versionId: fileSubject.versionId } : {}),
    ...(documentSubject ? { documentId: documentSubject.documentId, versionId: documentSubject.versionId } : {}),
    // A Project approval opens the Project screen, which hosts the files tab; the Web has no
    // dedicated Project file route.
    deepLink: scope.kind === 'work-item'
      ? `/teams/${encodeURIComponent(scope.teamId)}/issues/${encodeURIComponent(scope.issueId ?? '')}`
      : `/projects/${encodeURIComponent(scope.projectId ?? '')}/plan?teamId=${encodeURIComponent(scope.teamId)}`,
  }
}

/** Scope と mutation idempotency hash から deterministic resource ID を作成します。 */
function createMutationResourceId(
  prefix: string,
  context: MutationAuditContext | undefined,
  scopeIdentity: string,
) {
  const suffix = context
    ? createHash('sha256')
        .update(`${scopeIdentity}\0${context.idempotencyKeyHash}`)
        .digest('hex')
        .slice(0, 40)
    : crypto.randomUUID().replaceAll('-', '')
  return `${prefix}_${suffix}`
}

/** 同じ idempotency key が別 payload に再利用されていないことを確認します。 */
function requireMatchingIdempotencyFingerprint(
  storedFingerprint: string | undefined,
  context: MutationAuditContext | undefined,
) {
  if (context && storedFingerprint !== context.requestFingerprint) {
    throw new FileProofingError(
      409,
      'IdempotencyKeyReused',
      'The Idempotency-Key was already used with a different request.',
    )
  }
}

/** Work Item scope であることを検証します。 */
function requireWorkItemScope(scope: FileProofingScope) {
  if (scope.kind !== 'work-item' || !scope.issueId) {
    throw new FileProofingError(400, 'InvalidApprovalScope', 'Approval requires a Work Item scope.')
  }
}

/**
 * Checks that a file approval belongs to a Work Item or a Project scope, never to a comment.
 *
 * @param scope - Scope of the approval.
 */
function requireFileApprovalScope(scope: FileProofingScope) {
  if (scope.commentId) {
    throw new FileProofingError(400, 'InvalidApprovalScope', 'Approval requires a Work Item or Project scope.')
  }
  if (scope.kind === 'work-item') {
    requireWorkItemScope(scope)
    return
  }
  if (!scope.projectId) {
    throw new FileProofingError(400, 'InvalidApprovalScope', 'Approval requires a Work Item or Project scope.')
  }
}

/**
 * Creates a condition that the file row still exists and is not deleted.
 *
 * @param tableName - File proofing table.
 * @param scopeKey - Partition key of the scope.
 * @param fileId - File to check.
 * @returns The transaction condition check.
 */
function createFileNotDeletedConditionCheck(
  tableName: string,
  scopeKey: string,
  fileId: string,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: { scopeKey, recordKey: createFileRecordKey(fileId) },
      ConditionExpression: 'attribute_exists(recordKey) AND attribute_not_exists(#deletedAt)',
      ExpressionAttributeNames: { '#deletedAt': 'deletedAt' },
    },
  }
}

/** ISO timestamp が未来日時であることを検証します。 */
function normalizeFutureTimestamp(value: unknown, label: string) {
  const timestamp = requireText(value, label)
  const epoch = Date.parse(timestamp)
  if (!Number.isFinite(epoch) || epoch <= Date.now()) {
    throw new FileProofingError(400, 'InvalidApprovalDueAt', `${label} must be in the future.`)
  }
  return new Date(epoch).toISOString()
}

/** Automation approval の決定済み期限を ISO timestamp として正規化します。 */
function normalizeApprovalTimestamp(value: unknown, label: string) {
  const timestamp = requireText(value, label)
  const epoch = Date.parse(timestamp)
  if (!Number.isFinite(epoch)) {
    throw new FileProofingError(400, 'InvalidApprovalDueAt', `${label} must be an ISO timestamp.`)
  }
  return new Date(epoch).toISOString()
}

/** Member key を比較用に正規化します。 */
function normalizeMemberKey(value: unknown) {
  return requireText(value, 'Workspace member key').toLowerCase()
}

/** Reviewer member key を DynamoDB item size に収まる identity 長へ制限します。 */
function normalizeReviewerMemberKey(value: unknown) {
  return requireLimitedText(value, 'Approval reviewer', 320).toLowerCase()
}

/** Reviewer keys を unique な pending reviewer 一覧へ正規化します。 */
function normalizeApprovalReviewers(value: unknown): ApprovalReviewer[] {
  if (!Array.isArray(value)) {
    throw new FileProofingError(400, 'InvalidApprovalReviewers', 'Approval reviewers are required.')
  }
  const reviewerMemberKeys = [...new Set(value.map(normalizeReviewerMemberKey))]
  if (reviewerMemberKeys.length === 0 || reviewerMemberKeys.length > FILE_APPROVAL_MAX_REVIEWERS) {
    throw new FileProofingError(
      400,
      'InvalidApprovalReviewers',
      `Approval requires 1-${FILE_APPROVAL_MAX_REVIEWERS} unique reviewers.`,
    )
  }
  return reviewerMemberKeys.map((memberKey) => ({ memberKey, status: 'pending' }))
}

/** Reviewer page size を 1-100 件へ制限します。 */
function normalizeReviewerApprovalLimit(value: number | undefined) {
  const limit = value ?? 50
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new FileProofingError(
      400,
      'InvalidReviewerApprovalLimit',
      'Reviewer approval limit must be between 1 and 100.',
    )
  }
  return limit
}

/** Reviewer query cursor を scope-bound base64url へ変換します。 */
function encodeReviewerApprovalCursor(
  scopeKey: string,
  lastEvaluatedKey: Record<string, unknown>,
) {
  const recordKey = lastEvaluatedKey.recordKey
  if (typeof recordKey !== 'string') {
    throw new FileProofingError(503, 'ReviewerApprovalCursorUnavailable', 'Reviewer cursor is invalid.')
  }
  return Buffer.from(JSON.stringify({ scopeKey, recordKey }), 'utf8').toString('base64url')
}

/** Reviewer query cursor を検証して DynamoDB key へ戻します。 */
function decodeReviewerApprovalCursor(cursor: string, expectedScopeKey: string) {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (
      typeof value !== 'object' ||
      value === null ||
      !('scopeKey' in value) ||
      value.scopeKey !== expectedScopeKey ||
      !('recordKey' in value) ||
      typeof value.recordKey !== 'string'
    ) {
      throw new Error('Cursor scope or key is invalid.')
    }
    return { scopeKey: expectedScopeKey, recordKey: value.recordKey }
  } catch (error) {
    throw new FileProofingError(
      400,
      'InvalidReviewerApprovalCursor',
      'Reviewer approval cursor is invalid.',
      { cause: error },
    )
  }
}

/** String input の存在を検証します。 */
function requireText(value: unknown, label: string) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new FileProofingError(400, 'InvalidFileProofingInput', `${label} is required.`)
  }
  return value.trim()
}

/** String input の長さを検証します。 */
function requireLimitedText(value: unknown, label: string, maxLength: number) {
  const text = requireText(value, label)
  if (text.length > maxLength) {
    throw new FileProofingError(400, 'InvalidFileProofingInput', `${label} is too long.`)
  }
  return text
}

/** Positive integer input を検証します。 */
function requirePositiveInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer.`)
  }
  return value
}

/** Approval revision を API domain error として検証します。 */
function requireApprovalRevision(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new FileProofingError(
      400,
      'InvalidFileProofingInput',
      'Approval revision must be a positive integer.',
    )
  }
  return value
}

/** Environment string を trim して取得します。 */
function readEnvironment(name: string) {
  return loadServerConfig().environment[name]?.trim() || undefined
}

/** Positive integer environment を取得します。 */
function readPositiveIntegerEnvironment(name: string, fallback: number) {
  const value = Number(readEnvironment(name) ?? fallback)
  return requirePositiveInteger(value, name)
}

/** Local endpoint を含む AWS SDK client 設定を作成します。 */
function createAwsClientConfiguration(endpoint: string | undefined) {
  return {
    region: readEnvironment('AWS_REGION') ?? 'us-east-1',
    ...(endpoint ? { endpoint } : {}),
    ...(endpoint
      ? {
          credentials: {
            accessKeyId: readEnvironment('AWS_ACCESS_KEY_ID') ?? 'test',
            secretAccessKey: readEnvironment('AWS_SECRET_ACCESS_KEY') ?? 'test',
          },
        }
      : {}),
  }
}

/** Timestamp から保持期限 epoch seconds を作成します。 */
function epochSecondsAfterDays(timestamp: string, days: number) {
  return Math.floor(Date.parse(timestamp) / 1_000) + days * 86_400
}

/** DynamoDB conditional transaction error かどうかを判定します。 */
function isConditionalTransactionError(error: unknown) {
  if (
    typeof error !== 'object' || error === null ||
    !('name' in error) || error.name !== 'TransactionCanceledException' ||
    !('CancellationReasons' in error) || !Array.isArray(error.CancellationReasons)
  ) {
    return false
  }
  const reasonCodes = error.CancellationReasons.map((reason) =>
    typeof reason === 'object' && reason !== null &&
      'Code' in reason && typeof reason.Code === 'string'
      ? reason.Code
      : undefined
  )
  if (reasonCodes.some((code) => code === undefined)) {
    return false
  }
  const failureCodes = reasonCodes.filter((code) => code !== 'None')
  return failureCodes.length > 0 &&
    failureCodes.every((code) => code === 'ConditionalCheckFailed')
}

/**
 * Lists the transaction items whose condition failed in a cancelled transaction.
 *
 * @param error - Error thrown by TransactWriteItems.
 * @returns Indexes of the items whose cancellation reason is ConditionalCheckFailed.
 */
function readConditionalFailureIndexes(error: unknown): number[] {
  if (
    typeof error !== 'object' || error === null ||
    !('CancellationReasons' in error) || !Array.isArray(error.CancellationReasons)
  ) {
    return []
  }
  return error.CancellationReasons.flatMap((reason: unknown, index) =>
    typeof reason === 'object' && reason !== null &&
      'Code' in reason && reason.Code === 'ConditionalCheckFailed'
      ? [index]
      : []
  )
}

/**
 * Builds the check that the Work Item still exists and belongs to the Project, or to no Project,
 * that the approval request was authorized for.
 *
 * @param workItemsTableName - Work Item table name.
 * @param scope - Work Item scope read when the request was authorized.
 * @returns The transaction condition check.
 */
function createWorkItemProjectConditionCheck(
  workItemsTableName: string,
  scope: FileProofingScope,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    ConditionCheck: {
      TableName: workItemsTableName,
      Key: {
        directoryTeamId: `${scope.workspaceId}#team#${scope.teamId}`,
        issueId: requireText(scope.issueId ?? '', 'Work Item ID'),
      },
      ...(scope.projectId
        ? {
            ConditionExpression: 'attribute_exists(issueId) AND #assignedProjectId = :projectId',
            ExpressionAttributeNames: { '#assignedProjectId': 'assignedProjectId' },
            ExpressionAttributeValues: { ':projectId': scope.projectId },
          }
        : {
            ConditionExpression: 'attribute_exists(issueId) AND attribute_not_exists(#assignedProjectId)',
            ExpressionAttributeNames: { '#assignedProjectId': 'assignedProjectId' },
          }),
    },
  }
}

/** DynamoDB single-item conditional write error かどうかを判定します。 */
function isConditionalWriteError(error: unknown) {
  return typeof error === 'object' && error !== null &&
    'name' in error && error.name === 'ConditionalCheckFailedException'
}

/** File item row を判定します。 */
function isStoredFileItem(value: unknown): value is StoredFileItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'file'
}

/** Annotation item row を判定します。 */
function isStoredAnnotationItem(value: unknown): value is StoredAnnotationItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'annotation'
}

/**
 * Checks for an annotation delete receipt row with every field the retry check compares.
 *
 * @param value - Stored row, if any.
 * @returns Whether the row is a well-formed annotation delete receipt.
 */
function isStoredAnnotationDeleteReceiptItem(
  value: unknown,
): value is StoredAnnotationDeleteReceiptItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'annotation-delete-receipt' &&
    'fileId' in value && typeof value.fileId === 'string' &&
    'versionId' in value && typeof value.versionId === 'string' &&
    'annotationId' in value && typeof value.annotationId === 'string' &&
    'actorMemberKey' in value && typeof value.actorMemberKey === 'string' &&
    'requestFingerprint' in value && typeof value.requestFingerprint === 'string'
}

/** Approval item row を判定します。 */
function isStoredApprovalItem(value: unknown): value is StoredApprovalItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'approval'
}

/** Request states a stored approval row may hold. */
const STORED_APPROVAL_STATUSES = new Set<unknown>(['pending', 'approved', 'rejected', 'changes-requested', 'cancelled'])

/** Decision states a stored approval reviewer may hold. */
const STORED_APPROVAL_REVIEWER_STATUSES = new Set<unknown>(['pending', 'approved', 'rejected', 'changes-requested'])

/**
 * Tells an approval row with every field a reader relies on from a malformed one, for reads that
 * fail closed instead of skipping or crashing on a broken row.
 *
 * @param value - Row returned by DynamoDB.
 * @returns Whether the row is an approval with its keys, state, reviewers, and canonical timestamps.
 */
function isCompleteStoredApprovalItem(value: unknown): value is StoredApprovalItem {
  if (!isStoredApprovalItem(value)) return false
  const row: Record<string, unknown> = { ...value }
  return isNonBlankString(row.scopeKey) &&
    isNonBlankString(row.id) &&
    isNonBlankString(row.teamId) &&
    typeof row.revision === 'number' && Number.isInteger(row.revision) &&
    STORED_APPROVAL_STATUSES.has(row.status) &&
    Array.isArray(row.reviewers) &&
    row.reviewers.every(isCompleteStoredApprovalReviewer) &&
    isCanonicalTimestamp(row.dueAt) &&
    isNonBlankString(row.requestedByMemberKey) &&
    isCanonicalTimestamp(row.createdAt) &&
    isCanonicalTimestamp(row.updatedAt)
}

/**
 * Tells a stored reviewer entry with its member key and a known decision state.
 *
 * @param value - One entry of a stored approval's reviewers.
 * @returns Whether the entry is a complete reviewer.
 */
function isCompleteStoredApprovalReviewer(value: unknown) {
  return typeof value === 'object' && value !== null &&
    'memberKey' in value && isNonBlankString(value.memberKey) &&
    'status' in value && STORED_APPROVAL_REVIEWER_STATUSES.has(value.status)
}

/**
 * Tells a string with a non-whitespace character, the form the approval writers store keys in.
 *
 * @param value - Value to check.
 * @returns Whether the value is a string that is not empty after trimming.
 */
function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** File approval reverse projection row を判定します。 */
function isStoredFileApprovalIndexItem(value: unknown): value is StoredFileApprovalIndexItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'file-approval-index'
}

/** Approval summary projection row を判定します。 */
function isStoredApprovalSummaryItem(value: unknown): value is StoredApprovalSummaryItem {
  return typeof value === 'object' && value !== null &&
    'scopeKey' in value && typeof value.scopeKey === 'string' &&
    'recordKey' in value && value.recordKey === 'APPROVAL_SUMMARY' &&
    'entryType' in value && value.entryType === 'approval-summary' &&
    'pendingCount' in value && isNonnegativeSafeInteger(value.pendingCount) &&
    'approvedCount' in value && isNonnegativeSafeInteger(value.approvedCount) &&
    'rejectedCount' in value && isNonnegativeSafeInteger(value.rejectedCount) &&
    'changesRequestedCount' in value &&
      isNonnegativeSafeInteger(value.changesRequestedCount) &&
    'updatedAt' in value && isValidTimestamp(value.updatedAt) &&
    (!('pendingDueAt' in value) || (
      value.pendingDueAt instanceof Set &&
      [...value.pendingDueAt].every(isValidApprovalDueAtKey)
    ))
}

/** Returns whether a stored counter is a nonnegative safe integer. */
function isNonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Returns whether a stored timestamp is a parseable string. */
function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

/** Returns whether one timestamp is canonical ISO 8601 UTC text. */
function isCanonicalTimestamp(value: unknown): value is string {
  if (!isValidTimestamp(value)) return false
  return new Date(Date.parse(value)).toISOString() === value
}

/** Returns whether one stored pending-due key contains a canonical due date. */
function isValidApprovalDueAtKey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const separatorIndex = value.indexOf('#')
  if (separatorIndex < 0) return isCanonicalTimestamp(value)
  return separatorIndex > 0 &&
    separatorIndex < value.length - 1 &&
    isCanonicalTimestamp(value.slice(0, separatorIndex))
}

/**
 * Checks whether a row is a Document approval index pointer.
 *
 * @param value - Row read from the table.
 * @returns Whether the row is a well-formed pointer.
 */
function isStoredDocumentApprovalIndexItem(value: unknown): value is StoredDocumentApprovalIndexItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'document-approval-index' &&
    'documentId' in value && typeof value.documentId === 'string' &&
    'approvalId' in value && typeof value.approvalId === 'string' && value.approvalId.length > 0 &&
    'sourceScopeKey' in value && typeof value.sourceScopeKey === 'string' && value.sourceScopeKey.length > 0
}

/**
 * Tells a complete approval pointer of the given Document from a malformed or misplaced row.
 *
 * @param value - Row read from the Document approval index partition.
 * @param documentId - Document whose partition was read.
 * @returns Whether the row is a pointer of this Document with its version and approval row.
 */
function isCompleteDocumentApprovalPointer(
  value: unknown,
  documentId: string,
): value is StoredDocumentApprovalIndexItem {
  return isStoredDocumentApprovalIndexItem(value) &&
    value.documentId === documentId &&
    typeof value.versionId === 'string' && value.versionId.length > 0
}

/**
 * Turns a failed read of Document approval rows into the error the deliverables route reports.
 *
 * `InvalidApprovalState` is kept as it is, and every other failure, including an AWS SDK error or
 * approval rows left unprocessed, becomes `DocumentApprovalsUnavailable`.
 *
 * @param error - Error thrown while reading approval rows.
 * @returns The error to throw.
 */
function toDocumentApprovalsReadError(error: unknown) {
  if (error instanceof FileProofingError && error.code === 'InvalidApprovalState') return error
  const transient = error instanceof FileProofingError
    ? error.status === 503
    : isTransientDynamoDbError(error)
  return new FileProofingError(
    transient ? 503 : 502,
    'DocumentApprovalsUnavailable',
    'The Document approvals could not be read. Try again.',
    { cause: error },
  )
}

/**
 * Tells whether an approval row read through a Document approval pointer is the one it points to.
 *
 * @param approval - Row read for the pointer, if any.
 * @param pointer - Pointer that named the row.
 * @param workspaceId - Workspace the Document approvals were read for.
 * @returns Whether the row exists, is stored in the partition of the Workspace, Team, and Work Item
 *   it names, and approves the pointer's Document version.
 */
function approvalRowMatchesPointer(
  approval: StoredApprovalItem | undefined,
  pointer: StoredDocumentApprovalIndexItem,
  workspaceId: string,
) {
  if (approval === undefined) return false
  // A Document approval always belongs to a Work Item; without one, or with ownership fields that
  // disagree with the partition it is stored in, its visibility cannot be decided, and reading it
  // as hidden would let an older approval stand in for it.
  if (!isNonBlankString(approval.issueId)) return false
  if (approval.workspaceId !== workspaceId || approval.id !== pointer.approvalId) return false
  if (approval.scopeKey !== pointer.sourceScopeKey) return false
  // Compare the stored values as they are: the scope key builder trims its input, which would let
  // an ID padded with whitespace pass as the one the partition names.
  const ownership = [approval.workspaceId, approval.teamId, approval.issueId]
  if (ownership.some((id) => id !== id.trim())) return false
  if (approval.scopeKey !== createFileProofingScopeKey({
    kind: 'work-item',
    workspaceId: approval.workspaceId,
    teamId: approval.teamId,
    issueId: approval.issueId,
  })) return false
  const subject = readDocumentApprovalSubject(approval)
  return subject?.documentId === pointer.documentId && subject.versionId === pointer.versionId
}

/** DynamoDB error names that a later retry can succeed after. */
const TRANSIENT_DYNAMODB_ERROR_NAMES = new Set([
  'InternalServerError',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'ServiceUnavailable',
  'ThrottlingException',
  'TimeoutError',
])

/**
 * Tells a throttled or briefly unavailable DynamoDB request from a lasting failure.
 *
 * @param error - Error thrown by a DynamoDB request.
 * @returns Whether a retry can succeed.
 */
function isTransientDynamoDbError(error: unknown) {
  return error instanceof Error && TRANSIENT_DYNAMODB_ERROR_NAMES.has(error.name)
}

/** Reviewer projection row を判定します。 */
function isStoredReviewerApprovalItem(value: unknown): value is StoredReviewerApprovalItem {
  return typeof value === 'object' && value !== null &&
    'entryType' in value && value.entryType === 'reviewer-approval'
}

/** Local DynamoDB に file metadata table を作成します。 */
async function ensureLocalFileProofingTable(client: DynamoDBClient, tableName: string) {
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }))
    return
  } catch (error) {
    if (!isResourceNotFoundError(error)) {
      throw error
    }
  }
  try {
    await client.send(new CreateTableCommand({
      TableName: tableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'fileId', AttributeType: 'S' },
        { AttributeName: 'scopeKey', AttributeType: 'S' },
        { AttributeName: 'recordKey', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'scopeKey', KeyType: 'HASH' },
        { AttributeName: 'recordKey', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [{
        IndexName: FILE_ID_INDEX_NAME,
        KeySchema: [
          { AttributeName: 'fileId', KeyType: 'HASH' },
          { AttributeName: 'scopeKey', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      }],
    }))
  } catch (error) {
    if (!isResourceInUseError(error)) {
      throw error
    }
  }
}

/** DynamoDB ResourceNotFoundException を判定します。 */
function isResourceNotFoundError(error: unknown) {
  return typeof error === 'object' && error !== null &&
    'name' in error && error.name === 'ResourceNotFoundException'
}

/** DynamoDB ResourceInUseException を判定します。 */
function isResourceInUseError(error: unknown) {
  return typeof error === 'object' && error !== null &&
    'name' in error && error.name === 'ResourceInUseException'
}

/**
 * Builds the update expression suffix that stores the actual dates and the notification schedule
 * index position after an approval transition.
 *
 * @param actualDates - Actual dates after the transition, or undefined to leave them unchanged.
 * @param notificationSchedule - Index clauses, or undefined to leave the index attributes as they are.
 * @returns The `SET` additions and `REMOVE` clause with their attribute names and values.
 */
function createCompletionActualDateUpdate(
  actualDates: FileApprovalCompletionTransition['actualDates'],
  notificationSchedule?: FileApprovalCompletionTransition['notificationSchedule'],
): { expression: string, names: Record<string, string>, values: Record<string, string> } {
  const names: Record<string, string> = { ...notificationSchedule?.expressionAttributeNames }
  const values: Record<string, string> = { ...notificationSchedule?.expressionAttributeValues }
  const setExpressions: string[] = [...notificationSchedule?.setExpressions ?? []]
  const removeExpressions: string[] = [...notificationSchedule?.removeExpressions ?? []]
  for (const field of actualDates ? ['actualStartDate', 'actualEndDate'] as const : []) {
    names[`#${field}`] = field
    const value = actualDates?.[field]
    if (value === undefined) {
      removeExpressions.push(`#${field}`)
    } else {
      values[`:${field}`] = value
      setExpressions.push(`#${field} = :${field}`)
    }
  }
  const setSuffix = setExpressions.map((expression) => `, ${expression}`).join('')
  const removeClause = removeExpressions.length > 0 ? ` REMOVE ${removeExpressions.join(', ')}` : ''
  return { expression: setSuffix + removeClause, names, values }
}
