import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { createDynamoDbSdkClient, wrapDynamoDbDocumentClient } from '../../infrastructure/aws/dynamodb-client'

/**
 * Enterprise interactive session の idle activity 更新入力です。
 */
export type EnterpriseSessionActivityInput = {
  /** Workspace ごとに分離された session scope です。 */
  workspaceId: string
  /** Raw access token を含まない SHA-256 session identifier です。 */
  sessionId: string
  /** Cognito `auth_time` または `iat` の epoch seconds です。 */
  authenticatedAt: number
  /** Server current time の epoch seconds です。 */
  now: number
  /** 許容する idle interval の分数です。 */
  idleTimeoutMinutes: number
  /** Activity record を保持する session absolute lifetime の分数です。 */
  sessionLifetimeMinutes: number
  /** Token claim から安全に確認できた authentication method 一覧です。 */
  authenticationMethods: string[]
}

/**
 * Authentication 完了直後に session と結び付ける assurance 入力です。
 */
export type EnterpriseSessionAssuranceInput = {
  /** Workspace ごとに分離された session scope です。 */
  workspaceId: string
  /** Raw access token を含まない SHA-256 session identifier です。 */
  sessionId: string
  /** Server が実際に完了させた authentication method 一覧です。 */
  authenticationMethods: string[]
  /** Authentication 完了時刻の epoch seconds です。 */
  authenticatedAt: number
  /** Cognito access token の expiry epoch seconds です。 */
  expiresAt: number
}

/**
 * Token refresh 後の access token へ session の activity と assurance を引き継ぐ入力です。
 */
export type EnterpriseSessionContinuationInput = {
  /** Workspace ごとに分離された session scope です。 */
  workspaceId: string
  /** 更新前の access token の SHA-256 session identifier です。 */
  previousSessionId: string
  /** 更新後の access token の SHA-256 session identifier です。 */
  sessionId: string
  /** 更新後の access token の expiry epoch seconds です。 */
  expiresAt: number
}

/**
 * Sign-out of every access token of one Cognito sign-in.
 */
export type EnterpriseSignInRevocationInput = {
  /** Workspace ごとに分離された session scope です。 */
  workspaceId: string
  /** Cognito `origin_jti`, shared by every access token refreshed from one sign-in. */
  signInId: string
  /** Epoch seconds after which no access token of the sign-in is valid anymore; never shortened. */
  expiresAt: number
}

/**
 * Session activity store の最小契約です。
 */
export interface EnterpriseSessionActivityClient {
  /** Idle timeout を検査し、許可された request の activity を記録します。 */
  validateAndTouch(input: EnterpriseSessionActivityInput): Promise<string[]>
  /** Server が完了を確認した MFA/SSO method を access token digest と結び付けます。 */
  recordAuthenticationAssurance(input: EnterpriseSessionAssuranceInput): Promise<void>
  /** Access token digest に結び付いた server-verified method を返します。 */
  getAuthenticationMethods(workspaceId: string, sessionId: string): Promise<string[]>
  /**
   * 更新前の access token の last activity と assurance を、更新後の access token に引き継ぎます。
   *
   * @remarks
   * Refresh は利用者の操作ではないので last activity を進めません。Idle timeout と
   * MFA/SSO assurance は更新前の session と同じ状態で評価されます。
   *
   * @returns 引き継いだ record があれば true、更新前の record がなければ false です。
   */
  continueSession?(input: EnterpriseSessionContinuationInput): Promise<boolean>
  /**
   * Records that a sign-in was signed out, so its access tokens are refused until they expire.
   *
   * @remarks
   * Access tokens that the API verifies locally (enterprise SSO) are not checked against
   * Cognito revocation, so sign-out also has to be remembered here.
   */
  revokeSignIn?(input: EnterpriseSignInRevocationInput): Promise<void>
  /**
   * Checks whether a sign-in was signed out.
   *
   * @param workspaceId - Workspace that scopes the sign-in.
   * @param signInId - Cognito `origin_jti` of the sign-in.
   * @returns Whether access tokens of the sign-in must be refused.
   */
  isSignInRevoked?(workspaceId: string, signInId: string): Promise<boolean>
}

/**
 * Session activity 検査の stable error です。
 */
export class EnterpriseSessionActivityError extends Error {
  /** HTTP response に対応する status code です。 */
  readonly status: number
  /** Web が分岐できる stable error code です。 */
  readonly code: string

  /**
   * Session activity error を作成します。
   */
  constructor(status: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EnterpriseSessionActivityError'
    this.status = status
    this.code = code
  }
}

/**
 * DynamoDB-backed session activity client です。
 */
export class DynamoDbEnterpriseSessionActivityClient
implements EnterpriseSessionActivityClient {
  /** Realtime connection と session activity を共有する table 名です。 */
  private readonly tableName: string
  /** Session activity record を強整合 read/write する client です。 */
  private readonly documentClient: DynamoDBDocumentClient

  /**
   * DynamoDB-backed session activity client を作成します。
   */
  constructor(
    tableName: string,
    documentClient = createEnterpriseSessionActivityDocumentClient(),
  ) {
    this.tableName = requireText(tableName, 'Session activity table name')
    this.documentClient = documentClient
  }

  /** Idle timeout を検査し、許可された request の activity を記録します。 */
  async validateAndTouch(input: EnterpriseSessionActivityInput) {
    validateInput(input)
    const connectionId = `HTTP_SESSION#${input.workspaceId}#${input.sessionId}`
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        Key: { connectionId },
        ConsistentRead: true,
      }))
      const storedLastSeenAt = response.Item?.workspaceId === input.workspaceId &&
          Number.isSafeInteger(response.Item.lastSeenAt)
        ? response.Item.lastSeenAt as number
        : input.authenticatedAt
      const authenticationMethods = readAuthenticationMethods(
        response.Item?.authenticationMethods,
        input.authenticationMethods,
      )
      if (input.now - storedLastSeenAt > input.idleTimeoutMinutes * 60) {
        throw new EnterpriseSessionActivityError(
          403,
          'EnterpriseSessionIdleTimeout',
          'Current session exceeded the Workspace idle timeout.',
        )
      }
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          connectionId,
          itemType: 'http-session-activity',
          workspaceId: input.workspaceId,
          lastSeenAt: input.now,
          authenticationMethods,
          expiresAt: input.authenticatedAt + input.sessionLifetimeMinutes * 60,
        },
        ConditionExpression:
          'attribute_not_exists(lastSeenAt) OR lastSeenAt <= :currentTime',
        ExpressionAttributeValues: { ':currentTime': input.now },
      }))
      return authenticationMethods
    } catch (error) {
      if (error instanceof EnterpriseSessionActivityError) throw error
      if (isConditionalWriteError(error)) return [...input.authenticationMethods]
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Session activity could not be verified.',
        { cause: error },
      )
    }
  }

  /** Server が完了を確認した MFA/SSO method を access token digest と結び付けます。 */
  async recordAuthenticationAssurance(input: EnterpriseSessionAssuranceInput) {
    validateAssuranceInput(input)
    const connectionId = `HTTP_SESSION#${input.workspaceId}#${input.sessionId}`
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          connectionId,
          itemType: 'http-session-activity',
          workspaceId: input.workspaceId,
          lastSeenAt: input.authenticatedAt,
          authenticationMethods: [...new Set(input.authenticationMethods)],
          expiresAt: input.expiresAt,
        },
      }))
    } catch (error) {
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Authentication assurance could not be recorded.',
        { cause: error },
      )
    }
  }

  /** Access token digest に結び付いた server-verified method を返します。 */
  async getAuthenticationMethods(workspaceId: string, sessionId: string) {
    const connectionId = `HTTP_SESSION#${requireText(workspaceId, 'Workspace ID')}#${requireText(
      sessionId,
      'Session ID',
    )}`
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        Key: { connectionId },
        ConsistentRead: true,
      }))
      return response.Item?.workspaceId === workspaceId
        ? readAuthenticationMethods(response.Item.authenticationMethods, [])
        : []
    } catch (error) {
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Authentication assurance could not be verified.',
        { cause: error },
      )
    }
  }

  /** 更新前の access token の activity と assurance を更新後の access token へ引き継ぎます。 */
  async continueSession(input: EnterpriseSessionContinuationInput) {
    validateContinuationInput(input)
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        Key: { connectionId: `HTTP_SESSION#${input.workspaceId}#${input.previousSessionId}` },
        ConsistentRead: true,
      }))
      const previous = response.Item
      const previousLastSeenAt: unknown = previous?.lastSeenAt
      if (
        previous?.workspaceId !== input.workspaceId ||
        typeof previousLastSeenAt !== 'number' ||
        !Number.isSafeInteger(previousLastSeenAt)
      ) {
        return false
      }
      const storedExpiresAt: unknown = previous.expiresAt
      const previousExpiresAt =
        typeof storedExpiresAt === 'number' && Number.isSafeInteger(storedExpiresAt)
          ? storedExpiresAt
          : input.expiresAt
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          connectionId: `HTTP_SESSION#${input.workspaceId}#${input.sessionId}`,
          itemType: 'http-session-activity',
          workspaceId: input.workspaceId,
          lastSeenAt: previousLastSeenAt,
          authenticationMethods: readAuthenticationMethods(previous.authenticationMethods, []),
          expiresAt: Math.max(previousExpiresAt, input.expiresAt),
        },
        ConditionExpression: 'attribute_not_exists(connectionId)',
      }))
      return true
    } catch (error) {
      if (isConditionalWriteError(error)) return true
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Session activity could not be continued.',
        { cause: error },
      )
    }
  }

  /** Records that a sign-in was signed out until its access tokens expire. */
  async revokeSignIn(input: EnterpriseSignInRevocationInput) {
    validateSignInRevocationInput(input)
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          connectionId: createSignInRevocationKey(input.workspaceId, input.signInId),
          itemType: 'http-sign-in-revocation',
          workspaceId: input.workspaceId,
          expiresAt: input.expiresAt,
        },
        // A later sign-out must never shorten how long the sign-in stays revoked.
        ConditionExpression: 'attribute_not_exists(connectionId) OR expiresAt < :expiresAt',
        ExpressionAttributeValues: { ':expiresAt': input.expiresAt },
      }))
    } catch (error) {
      if (isConditionalWriteError(error)) return
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Sign-out could not be recorded.',
        { cause: error },
      )
    }
  }

  /** Checks whether a sign-in was signed out; a row of another shape or scope fails closed. */
  async isSignInRevoked(workspaceId: string, signInId: string) {
    const connectionId = createSignInRevocationKey(workspaceId, signInId)
    let item: Record<string, unknown> | undefined
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        Key: { connectionId },
        ConsistentRead: true,
      }))
      item = response.Item
    } catch (error) {
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Sign-out state could not be verified.',
        { cause: error },
      )
    }
    if (!item) return false
    if (item.itemType !== 'http-sign-in-revocation' || item.workspaceId !== workspaceId) {
      throw new EnterpriseSessionActivityError(
        503,
        'EnterpriseSessionActivityUnavailable',
        'Sign-out state could not be verified.',
      )
    }
    return true
  }
}

/**
 * Test/local 用 memory-backed session activity client です。
 */
export class InMemoryEnterpriseSessionActivityClient
implements EnterpriseSessionActivityClient {
  /** Session identifier ごとの last activity と assurance です。 */
  private readonly sessions = new Map<string, {
    /** 最終 activity epoch seconds です。 */
    lastSeenAt: number
    /** Server-verified authentication method 一覧です。 */
    authenticationMethods: string[]
  }>()
  /** Signed-out sign-ins by Workspace and `origin_jti`. */
  private readonly revokedSignIns = new Set<string>()

  /** Idle timeout を検査し、許可された request の activity を記録します。 */
  async validateAndTouch(input: EnterpriseSessionActivityInput) {
    validateInput(input)
    const key = `${input.workspaceId}\0${input.sessionId}`
    const current = this.sessions.get(key)
    const lastSeenAt = current?.lastSeenAt ?? input.authenticatedAt
    if (input.now - lastSeenAt > input.idleTimeoutMinutes * 60) {
      throw new EnterpriseSessionActivityError(
        403,
        'EnterpriseSessionIdleTimeout',
        'Current session exceeded the Workspace idle timeout.',
      )
    }
    const authenticationMethods = [
      ...new Set([
        ...(current?.authenticationMethods ?? []),
        ...input.authenticationMethods,
      ]),
    ]
    this.sessions.set(key, {
      lastSeenAt: Math.max(lastSeenAt, input.now),
      authenticationMethods,
    })
    return authenticationMethods
  }

  /** Server が完了を確認した MFA/SSO method を access token digest と結び付けます。 */
  async recordAuthenticationAssurance(input: EnterpriseSessionAssuranceInput) {
    validateAssuranceInput(input)
    this.sessions.set(`${input.workspaceId}\0${input.sessionId}`, {
      lastSeenAt: input.authenticatedAt,
      authenticationMethods: [...new Set(input.authenticationMethods)],
    })
  }

  /** Access token digest に結び付いた server-verified method を返します。 */
  async getAuthenticationMethods(workspaceId: string, sessionId: string) {
    return [...(this.sessions.get(
      `${requireText(workspaceId, 'Workspace ID')}\0${requireText(sessionId, 'Session ID')}`,
    )?.authenticationMethods ?? [])]
  }


  /** 更新前の access token の activity と assurance を更新後の access token へ引き継ぎます。 */
  async continueSession(input: EnterpriseSessionContinuationInput) {
    validateContinuationInput(input)
    const previous = this.sessions.get(`${input.workspaceId}\0${input.previousSessionId}`)
    if (!previous) return false
    const key = `${input.workspaceId}\0${input.sessionId}`
    if (!this.sessions.has(key)) {
      this.sessions.set(key, {
        lastSeenAt: previous.lastSeenAt,
        authenticationMethods: [...previous.authenticationMethods],
      })
    }
    return true
  }

  /** Records that a sign-in was signed out. */
  async revokeSignIn(input: EnterpriseSignInRevocationInput) {
    validateSignInRevocationInput(input)
    this.revokedSignIns.add(createSignInRevocationKey(input.workspaceId, input.signInId))
  }

  /** Checks whether a sign-in was signed out. */
  async isSignInRevoked(workspaceId: string, signInId: string) {
    return this.revokedSignIns.has(createSignInRevocationKey(workspaceId, signInId))
  }
}

/**
 * Environment に応じた session activity client を作成します。
 */
export function createEnterpriseSessionActivityClient() {
  const tableName = loadServerConfig().environment.REALTIME_SESSIONS_TABLE_NAME?.trim()
  return tableName
    ? new DynamoDbEnterpriseSessionActivityClient(tableName)
    : new InMemoryEnterpriseSessionActivityClient()
}

function validateInput(input: EnterpriseSessionActivityInput) {
  requireText(input.workspaceId, 'Workspace ID')
  requireText(input.sessionId, 'Session ID')
  if (
    !Number.isSafeInteger(input.authenticatedAt) ||
    !Number.isSafeInteger(input.now) ||
    !Number.isSafeInteger(input.idleTimeoutMinutes) ||
    !Number.isSafeInteger(input.sessionLifetimeMinutes) ||
    input.authenticatedAt > input.now ||
    input.idleTimeoutMinutes < 1 ||
    input.sessionLifetimeMinutes < 1
  ) {
    throw new EnterpriseSessionActivityError(
      403,
      'EnterpriseSessionDenied',
      'Session activity context is invalid.',
    )
  }
  if (
    !Array.isArray(input.authenticationMethods) ||
    input.authenticationMethods.some((method) => typeof method !== 'string')
  ) {
    throw new EnterpriseSessionActivityError(
      403,
      'EnterpriseSessionDenied',
      'Session authentication methods are invalid.',
    )
  }
}

function validateAssuranceInput(input: EnterpriseSessionAssuranceInput) {
  requireText(input.workspaceId, 'Workspace ID')
  requireText(input.sessionId, 'Session ID')
  if (
    !Array.isArray(input.authenticationMethods) ||
    input.authenticationMethods.length === 0 ||
    input.authenticationMethods.some((method) => typeof method !== 'string' || !method.trim()) ||
    !Number.isSafeInteger(input.authenticatedAt) ||
    !Number.isSafeInteger(input.expiresAt) ||
    input.authenticatedAt >= input.expiresAt
  ) {
    throw new EnterpriseSessionActivityError(
      503,
      'EnterpriseSessionAssuranceInvalid',
      'Authentication assurance is invalid.',
    )
  }
}

/**
 * Validates a session continuation request before any store access.
 *
 * @param input - Continuation input from the token refresh route.
 */
function validateContinuationInput(input: EnterpriseSessionContinuationInput) {
  requireText(input.workspaceId, 'Workspace ID')
  requireText(input.previousSessionId, 'Previous session ID')
  requireText(input.sessionId, 'Session ID')
  if (!Number.isSafeInteger(input.expiresAt) || input.previousSessionId === input.sessionId) {
    throw new EnterpriseSessionActivityError(
      403,
      'EnterpriseSessionDenied',
      'Session continuation context is invalid.',
    )
  }
}

/**
 * Validates a sign-out record before any store access.
 *
 * @param input - Sign-out from the logout route.
 */
function validateSignInRevocationInput(input: EnterpriseSignInRevocationInput) {
  requireText(input.workspaceId, 'Workspace ID')
  requireText(input.signInId, 'Sign-in ID')
  if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < 1) {
    throw new EnterpriseSessionActivityError(
      403,
      'EnterpriseSessionDenied',
      'Sign-out context is invalid.',
    )
  }
}

/**
 * Builds the store key of a signed-out sign-in.
 *
 * @param workspaceId - Workspace that scopes the sign-in.
 * @param signInId - Cognito `origin_jti` of the sign-in.
 * @returns The store key.
 */
function createSignInRevocationKey(workspaceId: string, signInId: string) {
  return `HTTP_SIGN_IN_REVOKED#${requireText(workspaceId, 'Workspace ID')}#${requireText(
    signInId,
    'Sign-in ID',
  )}`
}

function readAuthenticationMethods(value: unknown, fallback: string[]) {
  return [
    ...new Set([
      ...(Array.isArray(value)
        ? value.filter((method): method is string => typeof method === 'string')
        : []),
      ...fallback,
    ]),
  ]
}

function createEnterpriseSessionActivityDocumentClient() {
  const environment = loadServerConfig().environment
  const endpoint = environment.DYNAMODB_ENDPOINT ??
    environment.AWS_ENDPOINT_URL_DYNAMODB ??
    environment.AWS_ENDPOINT_URL
  return wrapDynamoDbDocumentClient(createDynamoDbSdkClient({
    region: environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION ?? 'ap-northeast-1',
    ...(endpoint ? { endpoint } : {}),
  }), {
    marshallOptions: { removeUndefinedValues: true },
  })
}

function isConditionalWriteError(error: unknown) {
  return error instanceof Error && (
    error.name === 'ConditionalCheckFailedException' ||
    error.name === 'TransactionCanceledException'
  )
}

function requireText(value: string, label: string) {
  const normalized = value.trim()
  if (!normalized) {
    throw new EnterpriseSessionActivityError(
      403,
      'EnterpriseSessionDenied',
      `${label} is required.`,
    )
  }
  return normalized
}
