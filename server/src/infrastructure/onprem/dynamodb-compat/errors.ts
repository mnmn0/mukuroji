/** A stored item in DynamoDB wire JSON, returned with a failed condition. */
type WireItem = Record<string, unknown>

/** DynamoDB error names that the compat layer returns, as the `__type` suffix of the wire error. */
export type DynamoDbCompatErrorName =
  | 'ValidationException'
  | 'ConditionalCheckFailedException'
  | 'TransactionCanceledException'
  | 'ResourceNotFoundException'
  | 'ResourceInUseException'
  | 'UnknownOperationException'
  | 'IdempotentParameterMismatchException'

/** Why one item of a TransactWriteItems call cancelled the transaction, or `None`. */
export type CancellationReason = {
  /** DynamoDB cancellation code. */
  Code: 'None' | 'ConditionalCheckFailed' | 'ValidationError'
  /** Human-readable reason, absent for `None`. */
  Message?: string
  /** Stored item, when the caller asked for ALL_OLD on condition failure. */
  Item?: WireItem
}

/** An error the compat layer answers with a DynamoDB-shaped 400 response. */
export class DynamoDbCompatError extends Error {
  /** DynamoDB error name sent as `__type`. */
  readonly errorName: DynamoDbCompatErrorName
  /** Stored item returned with a failed condition when ALL_OLD was asked for. */
  readonly item: WireItem | undefined
  /** Per-item reasons of a cancelled transaction. */
  readonly cancellationReasons: CancellationReason[] | undefined

  /**
   * Creates an error that maps to one DynamoDB error response.
   *
   * @param errorName - DynamoDB error name.
   * @param message - Error message.
   * @param details - Stored item or cancellation reasons to return with the error.
   */
  constructor(
    errorName: DynamoDbCompatErrorName,
    message: string,
    details: { item?: WireItem, cancellationReasons?: CancellationReason[] } = {},
  ) {
    super(message)
    this.name = errorName
    this.errorName = errorName
    this.item = details.item
    this.cancellationReasons = details.cancellationReasons
  }

  /**
   * Builds the JSON body DynamoDB sends for this error.
   *
   * @returns The wire error body.
   */
  toWireBody(): Record<string, unknown> {
    return {
      __type: `com.amazonaws.dynamodb.v20120810#${this.errorName}`,
      message: this.message,
      ...(this.item ? { Item: this.item } : {}),
      ...(this.cancellationReasons ? { CancellationReasons: this.cancellationReasons } : {}),
    }
  }
}

/**
 * Reads the parts of an unexpected error that are safe to log.
 *
 * @param error - Thrown value.
 * @returns The error class name and its driver or SQLSTATE code.
 */
export function describeFailure(error: unknown): { name: string, code?: string } {
  if (!(error instanceof Error)) return { name: typeof error }
  const code: unknown = Reflect.get(error, 'errno') ?? Reflect.get(error, 'code')
  return typeof code === 'string' || typeof code === 'number'
    ? { name: error.name, code: String(code) }
    : { name: error.name }
}
