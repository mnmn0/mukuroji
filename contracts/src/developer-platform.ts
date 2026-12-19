import {
  WORK_ITEM_RELATION_EVENT_TYPES,
  type CanonicalWorkItem,
  type CreateWorkItemInput,
  type WorkItemPatch,
  type WorkItemPriority,
  type WorkItemSchedule,
} from './work-items'
import type { WorkItemAcceptanceCriterionMark } from './work-item-acceptance-criteria'
import type { WorkItemOrigin } from './work-item-origin'
import type {
  CustomFieldDefinition,
  WorkflowDefinition,
} from './work-item-configuration'
import type {
  PreviewWorkItemTypeChangeInput,
} from './work-item-types'
import type {
  WorkItemTypeChangePreview,
} from './work-item-type-changes'

/**
 * Public API client に付与できる最小権限 scope です。
 */
export type ApiScope =
  | 'work-items:read'
  | 'work-items:write'
  | 'work-items:delete'
  | 'webhooks:read'
  | 'webhooks:write'
  | 'integrations:read'
  | 'integrations:write'
  | 'imports:read'
  | 'imports:write'

/**
 * Public API が返す安定した machine-readable error code です。
 */
export type ApiProblemCode =
  | 'invalid_request'
  | 'authentication_required'
  | 'invalid_credentials'
  | 'insufficient_scope'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'idempotency_conflict'
  | 'validation_failed'
  | 'rate_limited'
  | 'temporarily_unavailable'
  | 'internal_error'

/**
 * 入力検証で問題があった一つの field を表します。
 */
export type ApiProblemViolation = {
  /**
   * JSON Pointer 形式の request field path です。
   */
  pointer: string
  /**
   * Field 単位の安定した error code です。
   */
  code: string
  /**
   * 開発者向けの簡潔な説明です。
   */
  message: string
}

/**
 * RFC 9457 を基礎にした Public API の安定 error response です。
 */
export type ApiProblem = {
  /**
   * 問題種別を説明する永続的な URI です。
   */
  type: string
  /**
   * 問題種別の短い見出しです。
   */
  title: string
  /**
   * HTTP status code です。
   */
  status: number
  /**
   * Client 分岐に使う安定した machine-readable code です。
   */
  code: ApiProblemCode
  /**
   * この発生事例に固有の説明です。
   */
  detail?: string
  /**
   * この発生事例を識別する request-relative URI です。
   */
  instance?: string
  /**
   * Support と監査で照合する request ID です。
   */
  requestId: string
  /**
   * 同じ request を再試行できる可能性があるかを示します。
   */
  retryable: boolean
  /**
   * Field 単位の入力検証 error です。
   */
  errors?: ApiProblemViolation[]
}

/**
 * Opaque cursor を用いる Public API の共通 page response です。
 */
export type CursorPage<T> = {
  /**
   * 現在 page に含まれる resource です。
   */
  items: T[]
  /**
   * 次 page が存在するかどうかです。
   */
  hasMore: boolean
  /**
   * 次 page の取得時にそのまま渡す opaque cursor です。
   */
  nextCursor?: string
}

/**
 * API key と OAuth app credential の lifecycle 状態です。
 */
export type ApiCredentialStatus = 'active' | 'expired' | 'revoked'

/**
 * API key の非機密 metadata です。
 */
export type ApiKeySummary = {
  /**
   * API key resource ID です。
   */
  id: string
  /**
   * 管理画面に表示する名前です。
   */
  name: string
  /**
   * 利用者が key を識別するための非機密 prefix です。
   */
  prefix: string
  /**
   * API key に認可された scope です。
   */
  scopes: ApiScope[]
  /**
   * API key の lifecycle 状態です。
   */
  status: ApiCredentialStatus
  /**
   * API key を作成した Workspace user ID です。
   */
  createdByUserId: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * 有効期限の ISO 8601 timestamp です。
   */
  expiresAt?: string
  /**
   * 最後に認証へ成功した日時の ISO 8601 timestamp です。
   */
  lastUsedAt?: string
  /**
   * Revoke した日時の ISO 8601 timestamp です。
   */
  revokedAt?: string
}

/**
 * API key の発行経路です。`personal` は member が自分の coding agent 用に発行した key です。
 */
export type ApiKeyIssuance = 'workspace' | 'personal'

/**
 * Member が自分用に発行できる API key の scope です。
 */
export const PERSONAL_API_KEY_SCOPES = [
  'work-items:read',
  'work-items:write',
] as const satisfies readonly ApiScope[]

/**
 * Member が自分用に発行できる API key の scope 型です。
 */
export type PersonalApiKeyScope = (typeof PERSONAL_API_KEY_SCOPES)[number]

/**
 * 自分用 API key に設定できる有効期限の上限日数です。
 */
export const PERSONAL_API_KEY_MAX_LIFETIME_DAYS = 90

/**
 * Member による自分用 API key 発行を Workspace で許可するかどうかの policy です。
 */
export type PersonalCredentialPolicy = {
  /**
   * Guest 以外の active member が自分用 API key を発行・rotate できるかどうかです。
   */
  selfIssuanceEnabled: boolean
  /**
   * Policy を最後に変更した日時の ISO 8601 timestamp です。未変更なら省略します。
   */
  updatedAt?: string
  /**
   * Policy を最後に変更した Workspace user ID です。未変更なら省略します。
   */
  updatedByUserId?: string
}

/**
 * 管理者が Developer 設定で見る、自分用 API key の policy と発行済み key の一覧です。
 */
export type PersonalCredentialAdministration = {
  /**
   * Member による自分用 API key 発行の policy です。
   */
  policy: PersonalCredentialPolicy
  /**
   * Member が自分用に発行した API key の ID です。Workspace の API key 一覧で区別に使います。
   */
  personalApiKeyIds: string[]
}

/**
 * 自分用 API key の発行 policy を変更する入力です。
 */
export type UpdatePersonalCredentialPolicyInput = {
  /**
   * Guest 以外の active member に自分用 API key の発行・rotate を許可するかどうかです。
   */
  selfIssuanceEnabled: boolean
}

/**
 * 自分用 API key を発行する入力です。
 */
export type CreatePersonalApiKeyInput = {
  /**
   * 一覧で key を見分ける名前です。
   */
  name: string
  /**
   * 有効期限の ISO 8601 timestamp です。必須で、上限は発行から
   * {@link PERSONAL_API_KEY_MAX_LIFETIME_DAYS} 日です。
   */
  expiresAt: string
  /**
   * 付与する scope です。省略時は {@link PERSONAL_API_KEY_SCOPES} のすべてです。
   */
  scopes?: PersonalApiKeyScope[]
}

/**
 * 自分用 API key を rotation する入力です。
 */
export type RotatePersonalApiKeyInput = {
  /**
   * 新しい secret の有効期限です。上限は rotation から
   * {@link PERSONAL_API_KEY_MAX_LIFETIME_DAYS} 日です。
   */
  expiresAt: string
}

/**
 * 自分用 API key を発行できない理由です。`missing-permission` は Enterprise role に work item の編集権限がない場合です。
 */
export type PersonalCredentialIssuanceBlock = 'guest' | 'missing-permission' | 'policy-disabled'

/**
 * Agent 接続画面の初期表示に使う、現在の member 自身の credential 情報です。
 */
export type PersonalAgentCredentialOverview = {
  /**
   * `MUKUROJI_MCP_ASSIGNEE_ID` に指定する、現在の member の Workspace member ID です。
   */
  memberId: string
  /**
   * 現在の member が自分用 API key を発行・rotate できるかどうかです。
   */
  canIssue: boolean
  /**
   * 発行できない場合の理由です。
   */
  issuanceBlockedReason?: PersonalCredentialIssuanceBlock
  /**
   * Workspace の自分用 API key policy です。
   */
  policy: PersonalCredentialPolicy
  /**
   * 自分用 API key に付与できる scope です。
   */
  scopes: PersonalApiKeyScope[]
  /**
   * 有効期限に指定できる上限日数です。
   */
  maxLifetimeDays: number
  /**
   * 現在の member が自分用に発行した API key です。管理者が作成した Workspace 用 key は含みません。
   */
  apiKeys: ApiKeySummary[]
}

/**
 * API key を作成する入力です。
 */
export type CreateApiKeyInput = {
  /**
   * 管理画面に表示する名前です。
   */
  name: string
  /**
   * API key に付与する scope です。
   */
  scopes: ApiScope[]
  /**
   * 有効期限の ISO 8601 timestamp です。
   */
  expiresAt?: string
}

/**
 * API key の非機密 metadata を更新する入力です。
 */
export type UpdateApiKeyInput = {
  /**
   * 変更後の表示名です。
   */
  name?: string
  /**
   * 変更後の有効期限です。null は有効期限の解除を表します。
   */
  expiresAt?: string | null
}

/**
 * API key を rotation する入力です。
 */
export type RotateApiKeyInput = {
  /**
   * Rotation 後の有効期限です。null は有効期限なしを表します。
   */
  expiresAt?: string | null
}

/**
 * 作成または rotation 直後に一度だけ返す API key secret です。
 */
export type ApiKeyOneTimeSecretOutput = {
  /**
   * 保存可能な API key metadata です。
   */
  apiKey: ApiKeySummary
  /**
   * 再取得できない平文 secret です。
   */
  secret: string
}

/**
 * OAuth app が利用できる grant type です。
 */
export type OAuthGrantType = 'client_credentials'

/**
 * OAuth app の非機密 metadata です。
 */
export type OAuthAppSummary = {
  /**
   * OAuth app resource ID です。
   */
  id: string
  /**
   * 管理画面に表示する server-to-server app 名です。
   */
  name: string
  /**
   * OAuth client ID です。
   */
  clientId: string
  /**
   * OAuth app が利用できる grant type です。
   */
  grantTypes: OAuthGrantType[]
  /**
   * OAuth app が要求できる scope の上限です。
   */
  scopes: ApiScope[]
  /**
   * OAuth app credential の lifecycle 状態です。
   */
  status: ApiCredentialStatus
  /**
   * OAuth app を作成した Workspace user ID です。
   */
  createdByUserId: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
  /**
   * OAuth app credential の有効期限を示す ISO 8601 timestamp です。
   */
  expiresAt?: string
  /**
   * 最後に token を発行した日時の ISO 8601 timestamp です。
   */
  lastUsedAt?: string
  /**
   * Revoke した日時の ISO 8601 timestamp です。
   */
  revokedAt?: string
}

/**
 * OAuth app を作成する入力です。
 */
export type CreateOAuthAppInput = {
  /**
   * 管理画面に表示する server-to-server app 名です。
   */
  name: string
  /**
   * OAuth app が利用する grant type です。
   */
  grantTypes: OAuthGrantType[]
  /**
   * OAuth app が要求できる scope の上限です。
   */
  scopes: ApiScope[]
  /**
   * OAuth app credential の有効期限を示す ISO 8601 timestamp です。
   */
  expiresAt?: string
}

/**
 * OAuth app の非機密 metadata を更新する入力です。
 */
export type UpdateOAuthAppInput = {
  /**
   * 変更後の表示名です。
   */
  name?: string
}

/**
 * 作成または rotation 直後に一度だけ返す OAuth client secret です。
 */
export type OAuthAppOneTimeSecretOutput = {
  /**
   * 保存可能な OAuth app metadata です。
   */
  oauthApp: OAuthAppSummary
  /**
   * 再取得できない平文 client secret です。
   */
  clientSecret: string
}

/**
 * OAuth token endpoint の request です。
 */
export type OAuthTokenRequest = {
  /**
   * Token 発行に使う grant type です。
   */
  grant_type: 'client_credentials'
  /**
   * OAuth client ID です。
   */
  client_id: string
  /**
   * OAuth client secret です。
   */
  client_secret: string
  /**
   * 発行 token に要求する空白区切り scope です。
   */
  scope?: string
}

/**
 * OAuth token endpoint の成功 response です。
 */
export type OAuthTokenOutput = {
  /**
   * Public API 認証に使う access token です。
   */
  access_token: string
  /**
   * Token type です。
   */
  token_type: 'Bearer'
  /**
   * Access token の有効秒数です。
   */
  expires_in: number
  /**
   * 発行 token に実際に付与された空白区切り scope です。
   */
  scope: string
}

/**
 * Every event type a Webhook subscription can subscribe to.
 *
 * New event types may be added; a consumer ignores an event type it does not know.
 */
export const WEBHOOK_EVENT_TYPES = [
  'work-item.created',
  'work-item.updated',
  'work-item.deleted',
  ...WORK_ITEM_RELATION_EVENT_TYPES,
  'external-link.created',
  'external-link.updated',
  'sync-conflict.created',
  'sync-conflict.resolved',
  'import.completed',
  'import.failed',
  'comment.created',
  'agent-run.started',
  'agent-run.reported',
  'agent-run.finished',
  'agent-run.released',
] as const

/**
 * Webhook が購読できる event type です。
 */
export type WebhookEventType = typeof WEBHOOK_EVENT_TYPES[number]

/**
 * Tests whether a value is an event type a Webhook subscription can subscribe to.
 *
 * @param value - Value to test.
 * @returns Whether the value is one of {@link WEBHOOK_EVENT_TYPES}.
 */
export function isWebhookEventType(value: unknown): value is WebhookEventType {
  return WEBHOOK_EVENT_TYPES.some((eventType) => eventType === value)
}

/**
 * Webhook subscription の配信状態です。
 */
export type WebhookSubscriptionStatus = 'active' | 'paused' | 'disabled'

/**
 * Signed webhook の購読設定です。
 */
export type WebhookSubscription = {
  /**
   * Webhook subscription ID です。
   */
  id: string
  /**
   * 管理画面に表示する名前です。
   */
  name: string
  /**
   * HTTPS delivery endpoint です。
   */
  url: string
  /**
   * Subscription を作成した Workspace user ID です。
   */
  createdByUserId: string
  /**
   * Event payload の送信を許可する Team ID です。
   */
  teamIds: string[]
  /**
   * 購読する event type です。
   */
  eventTypes: WebhookEventType[]
  /**
   * Event payload を生成するときに適用する scope です。
   */
  scopes: ApiScope[]
  /**
   * Subscription の配信状態です。
   */
  status: WebhookSubscriptionStatus
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
  /**
   * 最後に配信を試みた日時の ISO 8601 timestamp です。
   */
  lastDeliveryAt?: string
  /**
   * 直近から連続して失敗した delivery 数です。
   */
  failureCount: number
}

/**
 * Webhook subscription を作成する入力です。
 */
export type CreateWebhookSubscriptionInput = {
  /**
   * 管理画面に表示する名前です。
   */
  name: string
  /**
   * HTTPS delivery endpoint です。
   */
  url: string
  /**
   * Event payload の送信を許可する Team ID です。
   */
  teamIds: string[]
  /**
   * 購読する event type です。
   */
  eventTypes: WebhookEventType[]
  /**
   * Event payload を生成するときに適用する scope です。
   */
  scopes?: ApiScope[]
}

/**
 * Webhook subscription を更新する入力です。
 */
export type UpdateWebhookSubscriptionInput = {
  /**
   * 変更後の表示名です。
   */
  name?: string
  /**
   * 変更後の HTTPS delivery endpoint です。
   */
  url?: string
  /**
   * 変更後に購読する event type です。
   */
  eventTypes?: WebhookEventType[]
  /**
   * 変更後の payload scope です。
   */
  scopes?: ApiScope[]
  /**
   * 変更後の配信状態です。
   */
  status?: WebhookSubscriptionStatus
}

/**
 * Webhook 作成または signing secret rotation の一度限りの response です。
 */
export type WebhookSubscriptionSecretOutput = {
  /**
   * 保存可能な subscription metadata です。
   */
  subscription: WebhookSubscription
  /**
   * 再取得できない webhook signing secret です。
   */
  signingSecret: string
}

/**
 * Webhook delivery の状態です。
 */
export type WebhookDeliveryStatus = 'pending' | 'retrying' | 'delivered' | 'failed'

/**
 * Webhook delivery の監査可能な summary です。
 */
export type WebhookDelivery = {
  /**
   * Delivery ID です。
   */
  id: string
  /**
   * 配信先 subscription ID です。
   */
  subscriptionId: string
  /**
   * 冪等に配信する event ID です。
   */
  eventId: string
  /**
   * 配信した event type です。
   */
  eventType: WebhookEventType
  /**
   * Delivery の現在状態です。
   */
  status: WebhookDeliveryStatus
  /**
   * これまでの配信試行回数です。
   */
  attempts: number
  /**
   * Delivery endpoint が最後に返した HTTP status です。
   */
  responseStatus?: number
  /**
   * Operator replay の起点になった original delivery ID です。
   */
  replayOfDeliveryId?: string
  /**
   * Original delivery 内で単調増加する operator replay 番号です。
   */
  replayNumber?: number
  /**
   * 次回 retry 予定日時の ISO 8601 timestamp です。
   */
  nextAttemptAt?: string
  /**
   * 配信成功日時の ISO 8601 timestamp です。
   */
  deliveredAt?: string
  /**
   * Delivery 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * Delivery 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
}

/**
 * Webhook event の versioned envelope です。
 */
export type WebhookEventEnvelope<T = unknown> = {
  /**
   * 再送時も変わらない event ID です。
   */
  id: string
  /**
   * Event の machine-readable type です。
   */
  type: WebhookEventType
  /**
   * Event envelope の API version です。
   */
  apiVersion: '2026-07-01'
  /**
   * Domain event が発生した ISO 8601 timestamp です。
   */
  occurredAt: string
  /**
   * Event が属する Workspace ID です。
   */
  workspaceId: string
  /**
   * Event type に対応する versioned payload です。
   */
  data: T
}

/**
 * 外部 connector の用途 category です。
 */
export type ConnectorCategory =
  | 'source-control'
  | 'chat'
  | 'email'
  | 'calendar'
  | 'cloud-storage'

/**
 * Built-in connector provider です。
 */
export type ConnectorProvider =
  | 'github'
  | 'gitlab'
  | 'slack'
  | 'microsoft-teams'
  | 'gmail'
  | 'outlook'
  | 'google-calendar'
  | 'outlook-calendar'
  | 'google-drive'
  | 'onedrive'
  | 'dropbox'

/**
 * Connector installation の接続状態です。
 */
export type ConnectorStatus =
  | 'connected'
  | 'needs-reauth'
  | 'degraded'
  | 'disconnected'
  | 'conflict'

/**
 * Connector catalog の一つの provider 定義です。
 */
export type ConnectorDefinition = {
  /**
   * Connector provider code です。
   */
  provider: ConnectorProvider
  /**
   * Connector の用途 category です。
   */
  category: ConnectorCategory
  /**
   * UI に表示する provider 名です。
   */
  name: string
  /**
   * Provider が提供する capability code です。
   */
  capabilities: string[]
}

/**
 * Workspace に接続された connector installation です。
 */
export type ConnectorInstallation = {
  /**
   * Connector installation ID です。
   */
  id: string
  /**
   * Connector の用途 category です。
   */
  category: ConnectorCategory
  /**
   * 接続先 provider です。
   */
  provider: ConnectorProvider
  /**
   * 管理画面に表示する installation 名です。
   */
  name: string
  /**
   * Installation の接続状態です。
   */
  status: ConnectorStatus
  /**
   * Provider から認可された capability scope です。
   */
  scopes: string[]
  /**
   * Provider 側 account または tenant ID です。
   */
  externalAccountId?: string
  /**
   * Provider 側 account の表示名です。
   */
  externalAccountName?: string
  /**
   * Connector を接続した Workspace user ID です。
   */
  installedByUserId: string
  /**
   * 接続日時の ISO 8601 timestamp です。
   */
  installedAt: string
  /**
   * 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
  /**
   * 最後に同期へ成功した日時の ISO 8601 timestamp です。
   */
  lastSyncAt?: string
  /**
   * Redact 済みの直近接続 error です。
   */
  lastError?: ApiProblem
  /**
   * 短時間だけ有効な再認証開始 URL です。
   */
  reauthorizationUrl?: string
}

/**
 * Connector installation を開始する入力です。
 */
export type CreateConnectorInstallationInput = {
  /**
   * 接続する provider です。
   */
  provider: ConnectorProvider
  /**
   * 管理画面に表示する installation 名です。
   */
  name: string
  /**
   * Provider に要求する capability scope です。
   */
  scopes: string[]
  /**
   * OAuth 完了後に戻る application-relative URL です。
   */
  returnUrl: string
}

/**
 * Connector installation または再認証 flow の開始 response です。
 */
export type ConnectorAuthorizationOutput = {
  /**
   * Provider の authorization endpoint へ移動する URL です。
   */
  authorizationUrl: string
  /**
   * Callback と照合する短時間有効な state ID です。
   */
  stateId: string
  /**
   * Authorization flow の有効期限です。
   */
  expiresAt: string
}

/**
 * Provider callback から Web が受け取った値で connector OAuth flow を完了する入力です。
 *
 * Callback は flow を開始した user の認証済み session で完了させるため、Web はこの値を
 * Bearer token 付きで送ります。`code` と `cancelled` のどちらか一方だけを指定します。
 */
export type CompleteConnectorOAuthInput = {
  /**
   * Authorization 開始時に発行され、provider がそのまま返した signed state です。
   */
  state: string
  /**
   * Provider が発行した authorization code です。Provider が認可しなかった場合は省略します。
   */
  code?: string
  /**
   * Provider が認可を完了しなかった場合に `true` を指定します。
   */
  cancelled?: true
}

/**
 * Connector OAuth flow 完了の結果です。
 */
export type CompleteConnectorOAuthOutput = {
  /**
   * Installation が接続されたか、利用者が provider 側で取り消したかです。
   */
  outcome: 'connected' | 'cancelled'
  /**
   * 結果を `connectorOAuth` query に付けた application-relative URL です。
   */
  returnUrl: string
}

/**
 * Provider callback の値を fragment に載せて Web が受け取る application-relative path です。
 */
export const CONNECTOR_OAUTH_CALLBACK_APP_PATH = '/settings/connectors/oauth-callback'

/**
 * 外部 resource と Work Item の link 対象種別です。`calendar-event` は Google Calendar /
 * Outlook Calendar の終日の予定です（ADR 0089）。
 */
export type ExternalResourceType = 'issue' | 'merge-request' | 'commit' | 'deploy' | 'calendar-event'

/**
 * 外部 link の同期方向です。
 */
export type ExternalSyncDirection = 'inbound' | 'outbound' | 'bidirectional' | 'none'

/**
 * 外部 link の同期状態です。
 */
export type ExternalSyncStatus = 'pending' | 'synced' | 'conflict' | 'failed' | 'paused'

/**
 * Work Item と外部 resource の link です。
 */
export type ExternalWorkItemLink = {
  /**
   * External link ID です。
   */
  id: string
  /**
   * Link 先 Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * Link 先 Work Item ID です。
   */
  workItemId: string
  /**
   * 外部 resource にアクセスする connector installation ID です。
   */
  installationId: string
  /**
   * Link 作成時の connector provider 表示 snapshot です。
   */
  provider?: ConnectorProvider
  /**
   * Link 作成時の connector installation 表示名 snapshot です。
   */
  installationName?: string
  /**
   * Link 作成時の provider account 表示名 snapshot です。
   */
  externalAccountName?: string
  /**
   * 外部 resource の種別です。
   */
  resourceType: ExternalResourceType
  /**
   * Provider 内で一意な外部 resource ID です。
   */
  externalId: string
  /**
   * Provider UI で外部 resource を開く HTTPS URL です。
   */
  externalUrl: string
  /**
   * ISSUE-123 のような利用者向け識別子です。
   */
  displayKey?: string
  /**
   * Link の同期方向です。
   */
  syncDirection: ExternalSyncDirection
  /**
   * Link の現在の同期状態です。
   */
  syncStatus: ExternalSyncStatus
  /**
   * 最後に双方向の state が一致した日時です。
   */
  lastSyncedAt?: string
  /**
   * Link 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * Link 最終更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
}

/**
 * Work Item と外部 resource を link する入力です。
 */
export type CreateExternalWorkItemLinkInput = {
  /**
   * Link 先 Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * 外部 resource にアクセスする connector installation ID です。
   */
  installationId: string
  /**
   * 外部 resource の種別です。
   */
  resourceType: ExternalResourceType
  /**
   * Provider 内で一意な外部 resource ID です。`calendar-event` で省略すると、接続先の
   * カレンダーに Work Item の予定を新しく作ってその ID を使います。
   */
  externalId?: string
  /**
   * Provider UI で外部 resource を開く HTTPS URL です。`externalId` と一緒に省略します。
   */
  externalUrl?: string
  /**
   * ISSUE-123 のような利用者向け識別子です。
   */
  displayKey?: string
  /**
   * Link の同期方向です。
   */
  syncDirection: ExternalSyncDirection
}

/**
 * External Work Item link の同期方向を更新する入力です。
 */
export type UpdateExternalWorkItemLinkInput = {
  /**
   * 更新後の同期方向です。`none` は同期を一時停止します。
   */
  syncDirection: ExternalSyncDirection
}

/**
 * External Work Item link 一覧 API の query contract です。
 */
export type ListExternalWorkItemLinksRequest = {
  /**
   * Link 先 Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * Link 先 Work Item ID filter です。
   */
  workItemId?: string
  /**
   * Connector installation ID filter です。
   */
  installationId?: string
  /**
   * 前 response の opaque nextCursor です。
   */
  cursor?: string
  /**
   * 1 page に返す最大 resource 数です。
   */
  limit?: number
}

/**
 * Work Item と外部 resource の field 差分です。
 */
export type WorkItemSyncConflictField = {
  /**
   * 競合した canonical field path です。
   */
  field: string
  /**
   * Work Item 側の JSON value です。
   */
  localValue: unknown
  /**
   * 外部 resource 側の JSON value です。
   */
  externalValue: unknown
}

/**
 * Sync conflict の解決状態です。
 */
export type SyncConflictStatus = 'open' | 'resolved' | 'ignored'

/**
 * Sync conflict に適用できる解決方法です。
 */
export type SyncConflictResolution = 'use-local' | 'use-external' | 'merge' | 'ignore'

/**
 * 双方向同期で検出した Work Item conflict です。
 */
export type WorkItemSyncConflict = {
  /**
   * Conflict ID です。
   */
  id: string
  /**
   * Conflict が属する external link ID です。
   */
  externalLinkId: string
  /**
   * 競合した Work Item ID です。
   */
  workItemId: string
  /**
   * 競合検出時の Work Item revision です。
   */
  localRevision: number
  /**
   * Provider が返した external revision または ETag です。
   */
  externalRevision: string
  /**
   * Field 単位の競合差分です。
   */
  fields: WorkItemSyncConflictField[]
  /**
   * Conflict の解決状態です。
   */
  status: SyncConflictStatus
  /**
   * Conflict 検出日時の ISO 8601 timestamp です。
   */
  detectedAt: string
  /**
   * Conflict 解決日時の ISO 8601 timestamp です。
   */
  resolvedAt?: string
  /**
   * Conflict を解決した Workspace user ID です。
   */
  resolvedByUserId?: string
}

/**
 * Work Item sync conflict を解決する入力です。
 */
export type ResolveWorkItemSyncConflictInput = {
  /**
   * Conflict 全体に適用する解決方法です。
   */
  resolution: SyncConflictResolution
  /**
   * Merge 解決時に採用する field value です。
   */
  mergedValues?: Record<string, unknown>
}

/**
 * Import source の file format です。
 */
export type ImportFormat = 'csv' | 'json'

/**
 * Import field に適用する組み込み変換です。
 */
export type ImportFieldTransform =
  | 'none'
  | 'trim'
  | 'lowercase'
  | 'uppercase'
  | 'parse-date'
  | 'parse-number'
  | 'split-comma'

/**
 * Import source field から Work Item field への mapping です。
 */
export type ImportFieldMapping = {
  /**
   * CSV header または JSON property path です。
   */
  sourceField: string
  /**
   * Canonical Work Item field または custom field ID です。
   */
  targetField: string
  /**
   * Mapping 前に適用する組み込み変換です。
   */
  transform?: ImportFieldTransform
  /**
   * Source field が空の場合に row を error とするかどうかです。
   */
  required?: boolean
  /**
   * Source field が空の場合に利用する JSON value です。
   */
  defaultValue?: unknown
}

/**
 * Import source field と Work Item field の mapping 一覧です。
 */
export type ImportMapping = ImportFieldMapping[]

/**
 * Import する client-provided source file です。
 */
export type ImportSource = {
  /**
   * Error report に表示する元 file 名です。
   */
  fileName: string
  /**
   * Source の IANA media type です。
   */
  mediaType: 'text/csv' | 'application/json'
  /**
   * UTF-8 source file の内容です。
   */
  content: string
}

/**
 * Import dry-run を実行する入力です。
 */
export type CreateImportDryRunInput = {
  /**
   * Source file format です。
   */
  format: ImportFormat
  /**
   * 検証する source file です。
   */
  source: ImportSource
  /**
   * Imported Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * Imported Work Item の既定 assigned Project ID です。
   */
  assignedProjectId?: string
  /**
   * 検証する mapping 設定です。
   */
  mapping: ImportMapping
}

/**
 * Import source の一つの row error です。
 */
export type ImportRowError = {
  /**
   * Header を除く 1 始まりの data row 番号です。
   */
  row: number
  /**
   * Client 分岐に使える安定した error code です。
   */
  code: string
  /**
   * Mapping 修正に使う説明です。
   */
  message: string
  /**
   * Error の原因になった source または target field です。
   */
  field?: string
}

/**
 * Dry-run で返す一つの mapped row preview です。
 */
export type ImportRecordPreview = {
  /**
   * Header を除く 1 始まりの data row 番号です。
   */
  row: number
  /**
   * Source file から parse した input value です。
   */
  input: Record<string, unknown>
  /**
   * Mapping 後に保存予定の Work Item value です。
   */
  mapped: Record<string, unknown>
  /**
   * Row が現在の configuration で保存可能かどうかです。
   */
  valid: boolean
  /**
   * Row に紐づく validation error です。
   */
  errors: ImportRowError[]
}

/**
 * Import dry-run の検証 report です。
 */
export type ImportDryRunReport = ImportReport & {
  /**
   * Source 全体を import job として開始可能かどうかです。
   */
  valid: boolean
  /**
   * Mapping 確認用の先頭 row preview です。
   */
  sample: ImportRecordPreview[]
}

/**
 * Work Item import job を開始する入力です。
 */
export type CreateImportJobInput = {
  /**
   * Source file format です。
   */
  format: ImportFormat
  /**
   * Import する source file です。
   */
  source: ImportSource
  /**
   * Imported Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * Imported Work Item の既定 assigned Project ID です。
   */
  assignedProjectId?: string
  /**
   * Dry-run で確認済みの mapping 設定です。
   */
  mapping: ImportMapping
}

/**
 * Import job の lifecycle 状態です。
 */
export type ImportJobStatus =
  | 'queued'
  | 'validating'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

/**
 * 検証または実行を終えた import job の bounded report です。
 */
export type ImportReport = {
  /**
   * Source に含まれた data row 数です。
   */
  totalRows: number
  /**
   * Mapping と validation に成功した row 数です。
   */
  validRows: number
  /**
   * Mapping または validation に失敗した row 数です。
   */
  invalidRows: number
  /**
   * Import 中に記録した row error です。
   */
  errors: ImportRowError[]
}

/**
 * 非同期 Work Item import job です。
 */
export type ImportJob = {
  /**
   * Import job ID です。
   */
  id: string
  /**
   * Source file format です。
   */
  format: ImportFormat
  /**
   * Imported Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * Imported Work Item の既定 assigned Project ID です。
   */
  assignedProjectId?: string
  /**
   * Import job の現在状態です。
   */
  status: ImportJobStatus
  /**
   * Job に固定した mapping 設定です。
   */
  mapping: ImportMapping
  /**
   * Dry-run のみで resource を保存しない job かどうかです。
   */
  dryRun: boolean
  /**
   * Job を作成した Workspace user ID です。
   */
  createdByUserId: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * 実行開始日時の ISO 8601 timestamp です。
   */
  startedAt?: string
  /**
   * 実行完了日時の ISO 8601 timestamp です。
   */
  completedAt?: string
  /**
   * Dry-run、完了、または validation failure の import report です。
   */
  report?: ImportReport
  /**
   * Job 全体が失敗した場合の redact 済み error です。
   */
  error?: ApiProblem
}

/**
 * Largest source, in UTF-8 bytes, that one Work Item import accepts. The size is counted with
 * {@link measureWorkItemImportContentBytes}, so that the request, with its mapping and the event
 * envelope, stays within the 6 MB synchronous Lambda payload.
 */
export const WORK_ITEM_IMPORT_MAX_BYTES = 4 * 1024 * 1024

/**
 * Measures an import source the way the import limit counts it.
 *
 * The source travels as a JSON string inside the request body, and API Gateway puts that body as
 * a JSON string inside the Lambda event, so quotes, backslashes, line breaks, and control
 * characters are escaped twice. The size is the UTF-8 length of the source after both escapes,
 * without the surrounding quotes.
 *
 * @param content - Source text.
 * @returns Size in bytes that counts toward {@link WORK_ITEM_IMPORT_MAX_BYTES}.
 */
export function measureWorkItemImportContentBytes(content: string): number {
  const inRequest = JSON.stringify(content).slice(1, -1)
  return new TextEncoder().encode(JSON.stringify(inRequest)).byteLength - 2
}

/**
 * Longest `sourceField` or `targetField`, in UTF-16 code units, that one import mapping entry
 * accepts. It bounds the mapping, which travels beside the source in the same Lambda payload.
 */
export const WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH = 256

/** Most entries one import mapping accepts. With the field length, it bounds the mapping's size. */
export const WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES = 200

/** Most source rows that one Work Item import accepts. */
export const WORK_ITEM_IMPORT_MAX_ROWS = 10_000

/**
 * Progress of a Work Item import job. The worker creates every row first and then applies the
 * links between them (parents, dependencies, relations, and acceptance criteria).
 */
export type ImportJobProgress = {
  /**
   * Import job ID.
   */
  jobId: string
  /**
   * Current status of the job.
   */
  status: ImportJobStatus
  /**
   * Rows the import creates. Absent until the worker has validated the source.
   */
  totalRows?: number
  /**
   * Rows already created.
   */
  processedRows: number
  /**
   * Links the import applies after every row. Absent until the worker has validated the source.
   */
  totalLinks?: number
  /**
   * Links already applied.
   */
  processedLinks: number
}

/**
 * Work Item export の file format です。
 */
export type ExportFormat = 'csv' | 'json'

/**
 * Public Work Item list endpoint の query contract です。
 */
export type ListPublicWorkItemsRequest = {
  /**
   * 取得対象を所有する Team ID です。
   */
  teamId: string
  /**
   * Assigned Project ID filter です。
   */
  assignedProjectId?: string
  /**
   * Assignee Workspace user ID filter です。
   */
  assigneeUserId?: string
  /**
   * Workflow status ID filter です。
   */
  workflowStatusId?: string
  /** Stable Work Item Type ID filter. */
  workItemTypeId?: string
  /**
   * この ISO 8601 timestamp 以降に更新された resource へ絞り込みます。
   */
  updatedAfter?: string
  /**
   * Title keyword of up to 200 characters. Only Work Items whose title contains every
   * whitespace-separated word are returned, ignoring letter case and full-width or half-width forms.
   * A page can be empty while `hasMore` is true.
   */
  query?: string
  /**
   * 前 response の opaque nextCursor です。
   */
  cursor?: string
  /**
   * 1 page に返す最大 resource 数です。
   */
  limit?: number
}

/**
 * Public Work Item create endpoint の request body です。
 *
 * Contributors are managed only through the Workspace API, so `contributorAssignments` is not accepted.
 */
export type CreatePublicWorkItemRequest = Omit<
  CreateWorkItemInput,
  'contributorAssignments' | 'acceptanceCriteria' | 'schedule' | 'priority'
> & {
  /**
   * Work Item を所有する Team ID です。
   */
  teamId: string
  /**
   * Work Item template to start from, listed by `GET /api/v1/work-item-templates`. Fields sent in
   * the body win; the template fills an omitted description, Work Item Type, workflow status, and
   * priority, adds its custom field values under the sent ones, and gives the Work Item its
   * acceptance criteria as new unmet criteria.
   */
  templateId?: string
  /** Priority of the Work Item; the template priority, else `medium`, when it is left out. */
  priority?: WorkItemPriority
  /**
   * Complete schedule with its calendar policy. When it is left out, the Work Item uses the
   * Workspace working calendar (working weekdays, company holidays, and national holidays) and is
   * due on `dueDate`, or unscheduled without one. Cannot be combined with `dueDate`.
   */
  schedule?: WorkItemSchedule
  /**
   * Deadline as a local `YYYY-MM-DD` date for a Work Item created without `schedule`; it gets a
   * due-date schedule under the Workspace working calendar.
   */
  dueDate?: string
}

/**
 * Public Work Item update endpoint の request body です。
 *
 * Contributors are managed only through the Workspace API, so `contributorAssignments` is not accepted.
 */
export type UpdatePublicWorkItemRequest = Omit<WorkItemPatch, 'contributorAssignments'> & {
  /**
   * 読み込み時点の Work Item revision です。
   */
  expectedRevision: number
  /**
   * Marks existing acceptance criteria met or unmet; criteria not listed keep their state. The server
   * applies the marks to the stored list, so a retry with the same body replays. Cannot be combined
   * with `acceptanceCriteria`.
   */
  acceptanceCriteriaMarks?: WorkItemAcceptanceCriterionMark[]
  /**
   * Replaces only the estimate (`schedule.plannedEffortMinutes`) in minutes, or clears it with
   * `null`. The server writes it into the stored schedule, so the body does not depend on the dates
   * the client read and a retry with the same body replays. Requires the latest revision and cannot
   * be combined with `schedule`.
   */
  plannedEffortMinutes?: number | null
}

/** Public Work Item Type change preview endpoint の request body です。 */
export type PreviewPublicWorkItemTypeChangeRequest = PreviewWorkItemTypeChangeInput

/**
 * Custom field definition returned by the Public API for Work Item creation.
 *
 * Formula implementation expressions are omitted; only the writable type and its
 * validation/options are exposed.
 */
export type PublicCustomFieldDefinition = Omit<CustomFieldDefinition, 'formulaExpression'>

/** Work Item Type change preview returned by the Public API. */
export type PublicWorkItemTypeChangePreview = Omit<
  WorkItemTypeChangePreview,
  'missingRequiredCustomFieldDefinitions'
> & {
  /** Required field definitions with formula implementation expressions removed. */
  missingRequiredCustomFieldDefinitions: PublicCustomFieldDefinition[]
}

/** Work Item Type schema returned by the Public API for creation. */
export type PublicWorkItemTypeSchema = {
  /** Stable identifier of a Work Item Type available for creation. */
  id: string
  /** Display name used by UI and API clients. */
  name: string
  /** Optional Work Item Type description. */
  description?: string
  /** Workflow identifier initially applied to a new Work Item. */
  defaultWorkflowId: string
  /** Active workflow applied to this Work Item Type. */
  workflow: Pick<WorkflowDefinition, 'id' | 'name' | 'initialStatusId' | 'statuses'>
  /** Custom fields and validation/options accepted by this Work Item Type. */
  customFields: PublicCustomFieldDefinition[]
}

/** Public API response containing the current creation schema for one Team. */
export type PublicWorkItemTypeCatalog = {
  /** Team for which the schema was resolved. */
  teamId: string
  /** Effective Work Item configuration revision used to resolve the schema. */
  configurationRevision: number
  /** Active Work Item Types available for creation. */
  workItemTypes: PublicWorkItemTypeSchema[]
}

/** Work Item templates a Team can create from, returned by `GET /api/v1/work-item-templates`. */
export type PublicWorkItemTemplateList = {
  /** Team the list is for. */
  teamId: string
  /** Enabled Work Item templates that can create a Work Item in this Team, by name. */
  templates: PublicWorkItemTemplate[]
}

/**
 * Work Item template offered for creation by the Public API.
 *
 * Only the values a template fills on create are listed; its assignee, Project, and schedule are
 * left out because the create body sets them.
 */
export type PublicWorkItemTemplate = {
  /** Template ID to send as `templateId`. */
  id: string
  /** Current template version. */
  version: number
  /** Template display name. */
  name: string
  /** Title the template suggests. */
  title: string
  /** Description the template fills when the body has none. */
  description?: string
  /** Work Item Type the template fills when the body has none. */
  workItemTypeId?: string
  /** Workflow status the template fills when the body has none. */
  workflowStatusId?: string
  /** Priority the template fills when the body has none. */
  priority?: WorkItemPriority
  /** Acceptance criteria texts the new Work Item starts with; empty when none. */
  acceptanceCriteria: string[]
}

/**
 * Public Work Item delete endpoint の request body です。
 */
export type DeletePublicWorkItemRequest = {
  /**
   * 読み込み時点の Work Item revision です。
   */
  expectedRevision: number
}

/**
 * Public API が返す Work Item です。
 *
 * Contributors are managed only through the Workspace API, so public responses never
 * contain `contributorAssignments`. Acceptance criteria, remaining effort, and progress are read
 * from their own endpoints because the public Work Item schema is closed.
 */
export type PublicWorkItem = Omit<
  CanonicalWorkItem,
  'contributorAssignments' | 'acceptanceCriteria' | 'remainingEffortMinutes' | 'progressPercent' | 'origin'
> & {
  /** Where the title and description came from; always present, `member` when a member wrote them. */
  origin: WorkItemOrigin
}

/**
 * Public Work Item list endpoint の cursor page です。
 */
export type PublicWorkItemPage = CursorPage<PublicWorkItem>

/**
 * Developer settings UI で actor に許可する管理操作です。
 */
export type DeveloperPlatformCapabilities = {
  /**
   * API key と OAuth app credential を管理できるかどうかです。
   */
  canManageCredentials: boolean
  /**
   * Webhook subscription を管理、delivery を replay できるかどうかです。
   */
  canManageWebhooks: boolean
  /**
   * Connector と external link を管理できるかどうかです。
   */
  canManageIntegrations: boolean
  /**
   * Work Item import を dry-run、実行できるかどうかです。
   */
  canImport: boolean
  /**
   * Work Item export を実行できるかどうかです。
   */
  canExport: boolean
}

/**
 * Developer settings 初期表示用の aggregate response です。
 */
export type DeveloperPlatformOverview = {
  /**
   * 現在 actor に許可された管理操作です。
   */
  capabilities: DeveloperPlatformCapabilities
  /**
   * Workspace の API key metadata です。
   */
  apiKeys: ApiKeySummary[]
  /**
   * Workspace の OAuth app metadata です。
   */
  oauthApps: OAuthAppSummary[]
  /**
   * Workspace の webhook subscription です。
   */
  webhookSubscriptions: WebhookSubscription[]
  /**
   * Workspace の直近 webhook delivery です。
   */
  webhookDeliveries: WebhookDelivery[]
  /**
   * Workspace の connector installation です。
   */
  connectors: ConnectorInstallation[]
  /**
   * Workspace の直近 import job です。
   */
  imports: ImportJob[]
}
