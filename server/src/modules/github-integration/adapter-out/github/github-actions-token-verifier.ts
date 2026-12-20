import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto'
import { GITHUB_REPOSITORY_ID_PATTERN } from '@mukuroji/contracts'
import { GitHubIntegrationError } from '../../domain/github-integration-error'
import { readBoundedText } from './github-app-gateway'
import type {
  GitHubActionsTokenClaims,
  GitHubActionsTokenVerification,
  GitHubActionsTokenVerifier,
} from '../../application/ports'

/** Issuer of the OIDC tokens GitHub Actions gives workflow runs. */
export const GITHUB_ACTIONS_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'

/** URL of the keys that sign GitHub Actions OIDC tokens. */
const GITHUB_ACTIONS_JWKS_URL = `${GITHUB_ACTIONS_OIDC_ISSUER}/.well-known/jwks`

/** Longest token read; a GitHub Actions token is about 1.5 KiB. */
const TOKEN_MAX_LENGTH = 8_192
/** How long fetched signing keys are reused before the JWKS is read again. */
const JWKS_CACHE_MILLISECONDS = 60 * 60 * 1_000
/**
 * Longest time keys from the last successful JWKS read are trusted while reading the JWKS again fails,
 * so a key GitHub removed stops verifying tokens within this time even through an outage.
 */
const JWKS_MAX_STALE_MILLISECONDS = 24 * 60 * 60 * 1_000
/** Shortest interval between two JWKS reads, so unknown key IDs cannot make every request wait on GitHub. */
const JWKS_REFETCH_INTERVAL_MILLISECONDS = 60 * 1_000
/** Timeout of one JWKS request. */
const JWKS_TIMEOUT_MILLISECONDS = 5_000
/** Largest JWKS document read; GitHub's is a few kilobytes. */
const JWKS_MAX_BYTES = 64 * 1_024
/** Allowed clock difference, in seconds, when checking `exp`, `nbf`, and `iat`. */
const CLOCK_TOLERANCE_SECONDS = 30
/** Longest `repository`, `event_name`, and `actor` claim kept; longer values are refused. */
const CLAIM_MAX_LENGTH = 256
/** Shape of a workflow run ID. */
const RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/u

/** Reads GitHub's JWKS document. */
export type GitHubActionsJwksFetcher = () => Promise<unknown>

/** Why a token is refused. */
type Rejection = Extract<GitHubActionsTokenVerification, { valid: false }>['reason']

/**
 * Verifies GitHub Actions OIDC tokens locally with the RS256 keys GitHub publishes, caching the keys
 * and reading them again at most once a minute when a token names a key ID the cache lacks. While the
 * JWKS cannot be read, keys read earlier stay trusted for up to a day.
 */
export class GitHubActionsOidcTokenVerifier implements GitHubActionsTokenVerifier {
  /** Reads the JWKS document. */
  readonly #fetchJwks: GitHubActionsJwksFetcher
  /** Current time in epoch milliseconds. */
  readonly #now: () => number
  /** Signing keys by key ID from the last successful JWKS read. */
  #keys = new Map<string, KeyObject>()
  /** Epoch milliseconds of the last successful JWKS read. */
  #keysFetchedAt = Number.NEGATIVE_INFINITY
  /** Epoch milliseconds of the last JWKS read attempt. */
  #lastFetchAttemptAt = Number.NEGATIVE_INFINITY
  /** Whether the last JWKS read attempt failed. */
  #lastFetchFailed = false
  /** In-flight JWKS read shared by concurrent verifications. */
  #pendingFetch: Promise<void> | undefined

  /**
   * Creates a verifier.
   *
   * @param fetchJwks - Reads the JWKS document; defaults to an HTTPS request to GitHub.
   * @param now - Clock in epoch milliseconds; defaults to `Date.now`.
   */
  constructor(fetchJwks: GitHubActionsJwksFetcher = fetchGitHubActionsJwks, now: () => number = Date.now) {
    this.#fetchJwks = fetchJwks
    this.#now = now
  }

  /** @inheritdoc */
  async verify(token: string, audience: string): Promise<GitHubActionsTokenVerification> {
    const parts = token.length <= TOKEN_MAX_LENGTH ? token.split('.') : []
    if (parts.length !== 3) return refuse('malformed')
    const [encodedHeader = '', encodedPayload = '', encodedSignature = ''] = parts
    const header = readJsonSegment(encodedHeader)
    const payload = readJsonSegment(encodedPayload)
    if (!header || !payload) return refuse('malformed')
    if (header.alg !== 'RS256') return refuse('algorithm')
    if (!isNonEmptyText(header.kid)) return refuse('malformed')

    const key = await this.#getSigningKey(header.kid)
    if (!key) return refuse('unknown-key')
    const signed = verify(
      'RSA-SHA256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      key,
      Buffer.from(encodedSignature, 'base64url'),
    )
    if (!signed) return refuse('signature')

    const nowSeconds = Math.floor(this.#now() / 1_000)
    if (payload.iss !== GITHUB_ACTIONS_OIDC_ISSUER) return refuse('issuer')
    if (!hasAudience(payload.aud, audience)) return refuse('audience')
    if (!isEpochSeconds(payload.exp) || !isEpochSeconds(payload.iat) || payload.exp <= payload.iat) return refuse('claims')
    if (payload.exp + CLOCK_TOLERANCE_SECONDS <= nowSeconds) return refuse('expired')
    if (
      payload.iat - CLOCK_TOLERANCE_SECONDS > nowSeconds ||
      (payload.nbf !== undefined && (!isEpochSeconds(payload.nbf) || payload.nbf - CLOCK_TOLERANCE_SECONDS > nowSeconds))
    ) {
      return refuse('not-yet-valid')
    }
    const claims = readWorkflowClaims(payload)
    return claims ? { valid: true, claims } : refuse('claims')
  }

  /**
   * Returns the signing key for a key ID, reading the JWKS when it is stale or lacks the key.
   *
   * @param keyId - `kid` from the token header.
   * @returns The RSA public key, or undefined when GitHub does not publish it.
   * @throws GitHubIntegrationError `unavailable` when the key is not cached and the JWKS cannot be read,
   *   or when the last successful read is a day old.
   */
  async #getSigningKey(keyId: string): Promise<KeyObject | undefined> {
    if (this.#pendingFetch && !this.#keys.has(keyId)) {
      // A read already in flight may bring the key; the interval only limits starting another.
      await this.#pendingFetch.catch(() => undefined)
    }
    const now = this.#now()
    const stale = now - this.#keysFetchedAt >= JWKS_CACHE_MILLISECONDS
    const mayFetch = now - this.#lastFetchAttemptAt >= JWKS_REFETCH_INTERVAL_MILLISECONDS
    if (mayFetch && (stale || !this.#keys.has(keyId))) {
      try {
        await this.#refreshKeys()
      } catch (error) {
        // Keep verifying with a key read earlier while GitHub is briefly unreachable.
        if (!this.#keys.has(keyId)) throw error
      }
    }
    if (this.#now() - this.#keysFetchedAt >= JWKS_MAX_STALE_MILLISECONDS) throw keysUnavailable()
    const key = this.#keys.get(keyId)
    if (!key && this.#lastFetchFailed) throw keysUnavailable()
    return key
  }

  /** Reads the JWKS once, sharing the read between concurrent callers. */
  async #refreshKeys(): Promise<void> {
    this.#pendingFetch ??= this.#loadKeys().finally(() => {
      this.#pendingFetch = undefined
    })
    await this.#pendingFetch
  }

  /** Reads the JWKS and replaces the cached signing keys. */
  async #loadKeys(): Promise<void> {
    this.#lastFetchAttemptAt = this.#now()
    this.#lastFetchFailed = true
    let document: unknown
    try {
      document = await this.#fetchJwks()
    } catch (error) {
      throw keysUnavailable(error)
    }
    const keys = readSigningKeys(document)
    if (keys.size === 0) throw keysUnavailable()
    this.#keys = keys
    this.#keysFetchedAt = this.#now()
    this.#lastFetchFailed = false
  }
}

/**
 * Reads GitHub's JWKS document over HTTPS, without following redirects and up to {@link JWKS_MAX_BYTES}.
 *
 * @returns The parsed response body.
 */
async function fetchGitHubActionsJwks(): Promise<unknown> {
  const response = await fetch(GITHUB_ACTIONS_JWKS_URL, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MILLISECONDS),
  })
  if (!response.ok) throw new Error(`JWKS request failed with HTTP ${response.status}.`)
  const text = await readBoundedText(response, JWKS_MAX_BYTES)
  return JSON.parse(text)
}

/**
 * Builds the refusal of a token.
 *
 * @param reason - Which check refused it.
 * @returns The refusal.
 */
function refuse(reason: Rejection): GitHubActionsTokenVerification {
  return { valid: false, reason }
}

/**
 * Builds the error of signing keys that cannot be read.
 *
 * @param cause - Underlying failure, if any.
 * @returns The retryable error.
 */
function keysUnavailable(cause?: unknown): GitHubIntegrationError {
  return new GitHubIntegrationError(
    'unavailable',
    'GitHubActionsKeysUnavailable',
    'The GitHub Actions signing keys could not be read.',
    cause === undefined ? {} : { cause },
  )
}

/**
 * Reports whether the `aud` claim names the expected audience.
 *
 * @param value - `aud` claim: one audience or a list.
 * @param audience - Expected audience.
 * @returns Whether it matches.
 */
function hasAudience(value: unknown, audience: string): boolean {
  return value === audience || (Array.isArray(value) && value.includes(audience))
}

/**
 * Reads the claims that identify the workflow run.
 *
 * @param payload - Verified token payload.
 * @returns The claims, or undefined when one is missing or malformed.
 */
function readWorkflowClaims(payload: Record<string, unknown>): GitHubActionsTokenClaims | undefined {
  const { repository_id: repositoryId, repository, event_name: eventName, run_id: runId, actor } = payload
  if (
    typeof repositoryId !== 'string' || !GITHUB_REPOSITORY_ID_PATTERN.test(repositoryId) ||
    typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId) ||
    !isBoundedText(repository) || !isBoundedText(eventName) || !isBoundedText(actor)
  ) {
    return undefined
  }
  return { repositoryId, repository, eventName, runId, actor }
}

/**
 * Converts the RSA signing keys of a JWKS document into public keys by key ID.
 *
 * @param document - Parsed JWKS document.
 * @returns The usable signing keys.
 */
function readSigningKeys(document: unknown): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>()
  if (!isRecord(document) || !Array.isArray(document.keys)) return keys
  for (const candidate of document.keys) {
    if (
      !isRecord(candidate) ||
      candidate.kty !== 'RSA' ||
      !isNonEmptyText(candidate.kid) ||
      (candidate.use !== undefined && candidate.use !== 'sig') ||
      (candidate.alg !== undefined && candidate.alg !== 'RS256') ||
      !isNonEmptyText(candidate.n) ||
      !isNonEmptyText(candidate.e)
    ) {
      continue
    }
    const jwk: JsonWebKey = { kty: 'RSA', n: candidate.n, e: candidate.e }
    try {
      keys.set(candidate.kid, createPublicKey({ key: jwk, format: 'jwk' }))
    } catch {
      // A malformed key is skipped; tokens signed with it fail verification.
    }
  }
  return keys
}

/**
 * Decodes one base64url JSON segment of a JWT.
 *
 * @param segment - Encoded header or payload.
 * @returns The decoded object, or undefined when it is not a JSON object.
 */
function readJsonSegment(segment: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Checks whether a value is a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Checks whether a value is a non-empty string.
 *
 * @param value - Value to check.
 * @returns Whether the value is a string with non-whitespace content.
 */
function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Checks whether a value is a non-empty string short enough to log and audit.
 *
 * @param value - Value to check.
 * @returns Whether the value is a bounded, non-empty string.
 */
function isBoundedText(value: unknown): value is string {
  return isNonEmptyText(value) && value.length <= CLAIM_MAX_LENGTH
}

/**
 * Checks whether a value is a whole number of epoch seconds.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-negative safe integer.
 */
function isEpochSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
