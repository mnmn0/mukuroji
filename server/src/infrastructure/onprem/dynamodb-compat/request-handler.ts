import { DynamoDbCompatError } from './errors'
import { DynamoDbCompatEngine } from './operations'
import type { PostgresDatabase } from './postgres-store'

const TARGET_PREFIX = 'DynamoDB_20120810.'

/** The request fields the compat handler reads from an AWS SDK HTTP request. */
type SdkHttpRequest = {
  /** Request headers; `x-amz-target` names the operation. */
  headers: Record<string, string>
  /** JSON request body. */
  body?: unknown
}

/** The cancellation signal the AWS SDK passes in handler options. */
type SdkAbortSignal = {
  /** Whether the caller has given up. */
  readonly aborted: boolean
  /**
   * Registers a listener for the abort event, as AbortSignal does.
   *
   * @param type - Event name, `abort`.
   * @param listener - Called once when the caller gives up.
   */
  addEventListener?: (type: 'abort', listener: () => void) => void
  /**
   * Removes a listener added with `addEventListener`.
   *
   * @param type - Event name, `abort`.
   * @param listener - The listener to remove.
   */
  removeEventListener?: (type: 'abort', listener: () => void) => void
}

/** Handler options the AWS SDK passes with each request. */
type SdkHandlerOptions = {
  /** Signal that fires when the caller's timeout or cancellation ends the request. */
  abortSignal?: SdkAbortSignal
}

/** The response the AWS SDK deserializer reads. */
type SdkHttpResponse = {
  /** HTTP status code. */
  statusCode: number
  /** Response headers. */
  headers: Record<string, string>
  /** Response body bytes. */
  body: Uint8Array
}

/**
 * An AWS SDK request handler that answers DynamoDB calls in-process from PostgreSQL, so a
 * `DynamoDBClient` built with it as `requestHandler` keeps working without DynamoDB.
 */
export class PostgresDynamoDbRequestHandler {
  /** Engine that runs DynamoDB operations. */
  private readonly engine: DynamoDbCompatEngine

  /**
   * Creates a handler over a database.
   *
   * @param database - PostgreSQL database.
   */
  constructor(database: PostgresDatabase) {
    this.engine = new DynamoDbCompatEngine(database)
  }

  /**
   * Answers one serialized DynamoDB request.
   *
   * @param request - Signed SDK HTTP request.
   * @param options - SDK handler options; an aborted signal ends the call with an AbortError.
   * @returns The SDK response wrapper.
   */
  async handle(request: SdkHttpRequest, options: SdkHandlerOptions = {}): Promise<{ response: SdkHttpResponse }> {
    const target = readHeader(request.headers, 'x-amz-target') ?? ''
    try {
      if (!target.startsWith(TARGET_PREFIX)) {
        throw new DynamoDbCompatError('UnknownOperationException', `Unknown X-Amz-Target ${target}`)
      }
      // A call aborted before it starts must not start the work, which could still write.
      if (options.abortSignal?.aborted) throw abortError()
      const output = await untilAborted(
        this.engine.execute(target.slice(TARGET_PREFIX.length), readBody(request.body)),
        options.abortSignal,
      )
      return { response: jsonResponse(200, output) }
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      if (error instanceof DynamoDbCompatError) return { response: jsonResponse(400, error.toWireBody()) }
      // A database failure is answered like a DynamoDB internal error, which the SDK retries.
      // Only the error class and code are logged: database messages can quote stored key values.
      console.error('DynamoDB compat layer failed', { target, ...describeFailure(error) })
      return {
        response: jsonResponse(500, {
          __type: 'com.amazonaws.dynamodb.v20120810#InternalServerError',
          message: 'Internal server error',
        }),
      }
    }
  }

  /** Nothing to release; the database pool is owned by the caller. */
  destroy(): void {}
}

/**
 * Waits for work unless the caller aborts first. The database call itself is not cancelled; the
 * caller stops waiting for it, like an HTTP client that drops its connection.
 *
 * @param work - Pending operation.
 * @param signal - Caller's abort signal, if any.
 * @returns The operation's result.
 */
async function untilAborted<T>(work: Promise<T>, signal: SdkAbortSignal | undefined): Promise<T> {
  if (!signal) return await work
  if (signal.aborted) {
    work.catch(() => undefined)
    throw abortError()
  }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError())
    signal.addEventListener?.('abort', onAbort)
  })
  work.catch(() => undefined)
  try {
    return await Promise.race([work, aborted])
  } finally {
    if (onAbort) signal.removeEventListener?.('abort', onAbort)
  }
}

/**
 * Builds the error the AWS SDK raises for an aborted request.
 *
 * @returns An error named `AbortError`.
 */
function abortError(): Error {
  const error = new Error('Request aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Reads the parts of an unexpected error that are safe to log.
 *
 * @param error - Thrown value.
 * @returns The error class name and its driver or SQLSTATE code.
 */
function describeFailure(error: unknown): { name: string, code?: string } {
  if (!(error instanceof Error)) return { name: typeof error }
  const code: unknown = Reflect.get(error, 'errno') ?? Reflect.get(error, 'code')
  return typeof code === 'string' || typeof code === 'number'
    ? { name: error.name, code: String(code) }
    : { name: error.name }
}

/**
 * Reads a header without caring about its case.
 *
 * @param headers - Request headers.
 * @param name - Lower-case header name.
 * @returns The header value, if present.
 */
function readHeader(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
}

/**
 * Parses the JSON body the SDK serialized.
 *
 * @param body - Request body as text or bytes.
 * @returns Parsed JSON.
 */
function readBody(body: unknown): unknown {
  if (body === undefined || body === null || body === '') return {}
  if (typeof body === 'string') return JSON.parse(body)
  if (body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(body))
  throw new DynamoDbCompatError('ValidationException', 'The DynamoDB compat layer needs a buffered JSON request body')
}

/**
 * Builds a DynamoDB JSON response.
 *
 * @param statusCode - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
function jsonResponse(statusCode: number, body: Record<string, unknown>): SdkHttpResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/x-amz-json-1.0' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  }
}
