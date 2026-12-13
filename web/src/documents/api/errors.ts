import type { DocumentDetail } from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../shared/api/apiBaseUrl'

/**
 * Documents API が失敗したときの例外です。
 */
export class DocumentsApiError extends Error {
  /**
   * HTTP status code です。
   */
  readonly status: number

  /**
   * API が返した安定 error code です。
   */
  readonly code?: string

  /**
   * Document を読めないために API が拒否したレビュアーの member key です（検証済み）。
   */
  readonly deniedReviewerMemberKeys?: readonly string[]

  /**
   * Documents API error を作成します。
   *
   * @param status - HTTP status code です。
   * @param message - User または log に渡す message です。
   * @param code - API が返した安定 error code です。
   * @param deniedReviewerMemberKeys - Document を読めないために拒否されたレビュアーです。
   */
  constructor(status: number, message: string, code?: string, deniedReviewerMemberKeys?: readonly string[]) {
    super(message)
    this.status = status
    this.code = code
    this.deniedReviewerMemberKeys = deniedReviewerMemberKeys
  }
}

/**
 * Reads the reviewers the server refused because they cannot read the Document.
 *
 * @param error - Error thrown while requesting approval.
 * @returns The refused reviewer member keys, or undefined for any other error.
 */
export function readDocumentAccessDeniedReviewers(error: unknown): readonly string[] | undefined {
  return error instanceof DocumentsApiError && error.code === 'ApprovalReviewerDocumentAccessDenied'
    ? error.deniedReviewerMemberKeys
    : undefined
}

/**
 * Latest server detail を添えて local draft を保持する revision conflict です。
 */
export class DocumentRevisionConflictError extends DocumentsApiError {
  /**
   * Conflict 検出後に取得した最新 server Document です。
   */
  readonly latestDocument: DocumentDetail

  /**
   * User の明示的な overwrite retry に必要な conflict context を作成します。
   *
   * @param latestDocument - Conflict 後の最新 server Document です。
   * @param message - 元 API error の message です。
   * @param code - 元 API error の安定 code です。
   */
  constructor(
    latestDocument: DocumentDetail,
    message: string,
    code?: string,
  ) {
    super(409, message, code)
    this.latestDocument = latestDocument
  }
}

/**
 * Documents API base URL を既存 Workspace API と同じ優先順で解決します。
 *
 * @param environment - Vite environment value map です。
 * @returns 末尾 slash を除いた API base URL です。
 */
export function resolveDocumentsApiBaseUrl(
  environment: Record<string, string | boolean | undefined>,
) {
  return resolveApiBaseUrl('workspace', environment)
}
