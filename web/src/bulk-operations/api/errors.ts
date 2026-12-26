

/** Bulk operation API が返す安定した HTTP error です。 */
export class BulkOperationsApiError extends Error {
  /** HTTP status code です。 */
  readonly status: number

  /** Server が返した安定 error code です。 */
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * A bulk request the page refused before sending it, such as one that the view shown does not
 * offer. No answer is on its way, so the toolbar does not wait for one.
 */
export class BulkOperationNotSentError extends Error {
  /**
   * @param message - Safe message shown in the toolbar.
   */
  constructor(message: string) {
    super(message)
    this.name = 'BulkOperationNotSentError'
  }
}
