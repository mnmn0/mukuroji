import type {
  ApiKeyIssuance,
  ApiKeySummary,
  ApiScope,
  CreateApiKeyInput,
  CreateOAuthAppInput,
  OAuthAppSummary,
  PersonalCredentialPolicy,
  UpdatePersonalCredentialPolicyInput,
} from '@mukuroji/contracts'
import type { IdempotentDomainMutationRequest } from './request-control-port'

/** Request used to create an API key. */
export type CreateApiKeyRequest = IdempotentDomainMutationRequest & {
  /** Workspace that owns the API key. */
  workspaceId: string
  /** User creating the API key. */
  createdByUserId: string
  /** Validated API key input. */
  input: CreateApiKeyInput
  /** Issuance path recorded on the key; omitted means a Workspace key issued by an administrator. */
  issuance?: ApiKeyIssuance
  /**
   * Conditions on rows other modules own, checked in the same transaction as the key write: the key
   * is not written when one fails, and the write fails with `DeveloperPlatformConcurrentMutation`.
   * The in-memory store does not evaluate them.
   */
  externalConditionChecks?: readonly ExternalCredentialConditionCheck[]
  /**
   * Correlation ID of the logical mutation the key is issued in, kept on the `api-key.created` audit
   * event so it can be found with the caller's own events; omitted, the event gets its own.
   */
  correlationId?: string
}

/**
 * Condition on a row another module owns, checked in the same transaction as a credential write. It
 * names the row and the condition the owning module built, without the storage SDK's types; the
 * DynamoDB store turns it into a `ConditionCheck`.
 */
export type ExternalCredentialConditionCheck = {
  /** Table that holds the row. */
  tableName: string
  /** Primary key of the row. */
  key: Readonly<Record<string, string | number>>
  /** Condition the row must meet. */
  conditionExpression: string
  /** Attribute names the condition refers to. */
  expressionAttributeNames?: Readonly<Record<string, string>>
  /** Attribute values the condition compares with. */
  expressionAttributeValues?: Readonly<Record<string, string | number | boolean>>
}

/** API key creation or rotation result containing the one-time secret. */
export type ApiKeySecretResult = {
  /** Secret-free API key summary. */
  apiKey: ApiKeySummary
  /** High-entropy secret returned only once. */
  secret: string
}

/** Request used to rotate an API key. */
export type RotateApiKeyRequest = IdempotentDomainMutationRequest & {
  /** Workspace that owns the API key. */
  workspaceId: string
  /** API key to rotate. */
  apiKeyId: string
  /** Replacement expiry; omitted keeps the current expiry. */
  expiresAt?: string
  /** User performing the mutation, recorded in the audit event. */
  actorUserId?: string
}

/** Request used to revoke an API key. */
export type RevokeApiKeyRequest = IdempotentDomainMutationRequest & {
  /** Workspace that owns the API key. */
  workspaceId: string
  /** API key to revoke. */
  apiKeyId: string
  /** User performing the mutation, recorded in the audit event. */
  actorUserId?: string
}

/** Request used to change the Workspace personal credential policy. */
export type UpdatePersonalCredentialPolicyRequest = IdempotentDomainMutationRequest & {
  /** Workspace that owns the policy. */
  workspaceId: string
  /** Administrator changing the policy. */
  updatedByUserId: string
  /** Validated policy input. */
  input: UpdatePersonalCredentialPolicyInput
}

/** Common request used to authenticate a developer credential. */
export type AuthenticateCredentialRequest = {
  /** Bearer credential supplied by the caller. */
  credential: string
  /** Scopes required by the endpoint. */
  requiredScopes?: readonly ApiScope[]
}

/** Authenticated developer credential snapshot. */
export type AuthenticatedDeveloperCredential = {
  /** Authentication mechanism. */
  kind: 'api-key' | 'oauth-token'
  /** Workspace that owns the credential. */
  workspaceId: string
  /** API key or OAuth token identifier. */
  credentialId: string
  /** Subject whose current membership and RBAC must be evaluated. */
  subjectUserId: string
  /** Issuing OAuth application when the credential is a token. */
  oauthAppId?: string
  /**
   * Stable caller identity for rate limits and idempotency. OAuth tokens get a new
   * credential ID on every issuance, so they carry their issuing app here; when it is
   * absent, the credential ID is the caller identity.
   */
  principalId?: string
  /** Scopes granted to the credential. */
  scopes: ApiScope[]
  /** Credential expiry timestamp when one exists. */
  expiresAt?: string
}

/** Request used to create an OAuth application. */
export type CreateOAuthAppRequest = IdempotentDomainMutationRequest & {
  /** Workspace that owns the OAuth application. */
  workspaceId: string
  /** User creating the OAuth application. */
  createdByUserId: string
  /** Validated OAuth application input. */
  input: CreateOAuthAppInput
}

/** OAuth application creation or rotation result containing the one-time secret. */
export type OAuthAppSecretResult = {
  /** Secret-free OAuth application summary. */
  oauthApp: OAuthAppSummary
  /** Client secret returned only once. */
  clientSecret: string
}

/** Request used to rotate an OAuth client secret. */
export type RotateOAuthClientSecretRequest = IdempotentDomainMutationRequest & {
  /** Workspace that owns the OAuth application. */
  workspaceId: string
  /** OAuth application to rotate. */
  oauthAppId: string
  /** User performing the mutation, recorded in the audit event. */
  actorUserId?: string
}

/** Request used to revoke an OAuth application. */
export type RevokeOAuthAppRequest = RotateOAuthClientSecretRequest

/** OAuth client-credentials token request. */
export type IssueOAuthTokenRequest = {
  /** Public OAuth client identifier. */
  clientId: string
  /** Client secret supplied by the caller. */
  clientSecret: string
  /** Optional subset of the application's scopes. */
  scopes?: readonly ApiScope[]
  /** Requested token lifetime in seconds. */
  expiresInSeconds?: number
  /**
   * Runs once the client secret and app status are verified, before a token is stored.
   *
   * Lets the caller apply a per-client limit that callers without the secret cannot use up.
   * Throwing rejects the request without issuing a token.
   */
  admitVerifiedClient?: (client: VerifiedOAuthClient) => Promise<void>
}

/** OAuth app whose client secret the token endpoint has verified. */
export type VerifiedOAuthClient = {
  /** Internal identifier of the verified OAuth app. */
  oauthAppId: string
}

/** OAuth token endpoint result. */
export type OAuthTokenResult = {
  /** Bearer access token returned only once. */
  accessToken: string
  /** OAuth token type. */
  tokenType: 'Bearer'
  /** Token lifetime in seconds. */
  expiresIn: number
  /** Token expiry timestamp. */
  expiresAt: string
  /** Scopes granted to the token. */
  scopes: ApiScope[]
}

/** Application port for API key lifecycle and authentication. */
export interface ApiKeyPort {
  /** Creates an API key and returns its secret once. */
  createApiKey(request: CreateApiKeyRequest): Promise<ApiKeySecretResult>
  /** Lists secret-free API key summaries for a workspace. */
  listApiKeys(workspaceId: string): Promise<ApiKeySummary[]>
  /** Lists the API keys members issued for themselves, limited to one owner when given. */
  listPersonalApiKeys(workspaceId: string, ownerUserId?: string): Promise<ApiKeySummary[]>
  /** Rotates an API key and returns its replacement secret once. */
  rotateApiKey(request: RotateApiKeyRequest): Promise<ApiKeySecretResult>
  /** Revokes an API key. */
  revokeApiKey(request: RevokeApiKeyRequest): Promise<ApiKeySummary>
  /** Authenticates an API key and updates its last-used timestamp. */
  authenticateApiKey(
    request: AuthenticateCredentialRequest,
  ): Promise<AuthenticatedDeveloperCredential>
  /** Reads the Workspace personal credential policy, defaulting to self-issuance enabled. */
  getPersonalCredentialPolicy(workspaceId: string): Promise<PersonalCredentialPolicy>
  /** Reads the Workspace personal credential policy with the version of its stored row. */
  readPersonalCredentialPolicySnapshot(workspaceId: string): Promise<PersonalCredentialPolicySnapshot>
  /** Replaces the Workspace personal credential policy. */
  updatePersonalCredentialPolicy(
    request: UpdatePersonalCredentialPolicyRequest,
  ): Promise<PersonalCredentialPolicy>
}

/** Workspace personal credential policy as read, with the version a later write can check. */
export type PersonalCredentialPolicySnapshot = {
  /** Policy; self-issuance is enabled when no row is stored. */
  policy: PersonalCredentialPolicy
  /** Version of the stored row; absent when no row is stored. */
  version?: number
}

/** Application port for OAuth application and token credentials. */
export interface OAuthCredentialPort {
  /** Creates an OAuth application and returns its client secret once. */
  createOAuthApp(request: CreateOAuthAppRequest): Promise<OAuthAppSecretResult>
  /** Lists secret-free OAuth applications for a workspace. */
  listOAuthApps(workspaceId: string): Promise<OAuthAppSummary[]>
  /** Rotates an OAuth application's client secret. */
  rotateOAuthClientSecret(
    request: RotateOAuthClientSecretRequest,
  ): Promise<OAuthAppSecretResult>
  /** Revokes an OAuth application and its tokens. */
  revokeOAuthApp(request: RevokeOAuthAppRequest): Promise<OAuthAppSummary>
  /** Issues a client-credentials access token. */
  issueOAuthToken(request: IssueOAuthTokenRequest): Promise<OAuthTokenResult>
  /** Authenticates an OAuth access token. */
  authenticateOAuthToken(
    request: AuthenticateCredentialRequest,
  ): Promise<AuthenticatedDeveloperCredential>
}
