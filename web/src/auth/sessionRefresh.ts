import { resolveApiBaseUrl } from '../shared/api/apiBaseUrl'
import { isRecord } from '../shared/api/jsonValidation'
import {
  findStoredAuthSession,
  readStoredAuthSession,
  recordReplacedAccessToken,
  removeStoredAuthSession,
  replaceStoredAuthSession,
  type AuthSession,
} from './session'

/** Refreshes the access token when it has less than this long left. */
const refreshLeadMilliseconds = 60_000

/** Longest wait for the server-side sign-out before the local session is cleared anyway. */
const revokeTimeoutMilliseconds = 3_000

/** Outcome of one refresh attempt. */
type RefreshOutcome =
  /** The session now holds a fresh access token. */
  | {
    /** Marks a successful refresh. */
    status: 'refreshed'
    /** Stored session with the fresh access token. */
    session: AuthSession
  }
  /** The refresh token no longer works; the user has to sign in again. */
  | {
    /** Marks a refresh the server refused for good. */
    status: 'rejected'
  }
  /** The refresh could not reach a verdict, for example offline or a server failure. */
  | {
    /** Marks a refresh that may succeed when tried again. */
    status: 'unavailable'
  }

/**
 * Statuses with which the refresh endpoint refuses a session for good: a malformed request
 * (400), a revoked or expired refresh token (401), a member without access (403), and a
 * Workspace that now requires SSO (409). They count only when the API itself answered with an
 * error code; any other failure, such as a 403 page from a firewall, leaves the session in place.
 */
const definitiveRefreshRejections = new Set([400, 401, 403, 409])

/**
 * Refreshes already running in this tab, keyed by refresh token, so requests of one session
 * share a refresh while a different account's request never receives another session's token.
 */
const inFlightRefreshes = new Map<string, Promise<RefreshOutcome>>()

/** `fetch` as it was before the authenticated fetch wrapped it. */
let baseFetch: typeof fetch = (...args) => globalThis.fetch(...args)

/**
 * Returns the API URL of an authentication endpoint.
 *
 * @param path - Endpoint path below the API base URL.
 * @returns The endpoint URL.
 */
function authenticationEndpoint(path: '/auth/refresh' | '/auth/logout') {
  return `${resolveApiBaseUrl()}${path}`
}

/**
 * Renews the stored session's access token with its refresh token.
 *
 * Concurrent callers in one tab share a single refresh. When another tab has already
 * refreshed the session, its newer token is used without asking the server again.
 *
 * @param staleAccessToken - Access token the caller found expired or rejected.
 * @returns The refresh outcome.
 */
export function refreshAuthSession(staleAccessToken: string): Promise<RefreshOutcome> {
  const stored = findStoredAuthSession(staleAccessToken)
  if (!stored?.refreshToken) {
    return Promise.resolve({ status: 'rejected' })
  }
  if (stored.accessToken !== staleAccessToken && !needsRefresh(stored)) {
    return Promise.resolve({ status: 'refreshed', session: stored })
  }
  const refreshToken = stored.refreshToken
  const running = inFlightRefreshes.get(refreshToken)
  if (running) return running
  const refresh = requestRefresh(stored).finally(() => {
    inFlightRefreshes.delete(refreshToken)
  })
  inFlightRefreshes.set(refreshToken, refresh)
  return refresh
}

/**
 * Checks whether a session's access token expires within the refresh lead time.
 *
 * @param session - Stored session.
 * @returns Whether the session should be refreshed before use.
 */
function needsRefresh(session: AuthSession) {
  return session.expiresAt - Date.now() <= refreshLeadMilliseconds
}

/**
 * Calls the refresh endpoint and stores the renewed session.
 *
 * @param session - Session to refresh; it must hold a refresh token.
 * @returns The refresh outcome.
 */
async function requestRefresh(session: AuthSession): Promise<RefreshOutcome> {
  let response: Response
  try {
    response = await baseFetch(authenticationEndpoint('/auth/refresh'), {
      method: 'POST',
      headers: {
        Authorization: `${session.tokenType} ${session.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
    })
  } catch {
    return { status: 'unavailable' }
  }

  if (!response.ok && !definitiveRefreshRejections.has(response.status)) {
    return { status: 'unavailable' }
  }
  const body: unknown = await response.json().catch(() => undefined)
  const renewed = response.ok ? readRefreshedSession(body, session) : undefined
  if (!renewed) {
    // A success the client cannot read, or an error without the API's error code, comes from
    // somewhere on the way, such as a proxy or a firewall, and says nothing about the token.
    if (response.ok || !hasApiErrorCode(body)) return { status: 'unavailable' }
    // Only remove the session that was refreshed: another account may be signed in too.
    if (session.refreshToken) removeStoredAuthSession(session.refreshToken)
    return { status: 'rejected' }
  }
  // Another tab may have signed out while the refresh was running.
  if (findStoredAuthSession(session.accessToken)?.refreshToken !== session.refreshToken) {
    return { status: 'rejected' }
  }
  replaceStoredAuthSession(renewed)
  recordReplacedAccessToken(session.accessToken, renewed.accessToken)
  return { status: 'refreshed', session: renewed }
}

/**
 * Checks whether an error body is one the API wrote, which always names an error code.
 *
 * @param body - Parsed response body.
 * @returns Whether the body carries a non-empty `code`.
 */
function hasApiErrorCode(body: unknown) {
  return isRecord(body) && typeof body.code === 'string' && body.code !== ''
}

/**
 * Builds the renewed session from a refresh response.
 *
 * @param body - Parsed response body.
 * @param previous - Session that was refreshed.
 * @returns The renewed session, or `undefined` when the response is malformed.
 */
function readRefreshedSession(body: unknown, previous: AuthSession): AuthSession | undefined {
  if (
    !isRecord(body) ||
    typeof body.accessToken !== 'string' ||
    !body.accessToken ||
    typeof body.expiresAt !== 'number' ||
    !Number.isFinite(body.expiresAt) ||
    typeof body.tokenType !== 'string' ||
    !body.tokenType
  ) {
    return undefined
  }
  return {
    accessToken: body.accessToken,
    expiresAt: body.expiresAt,
    idToken: typeof body.idToken === 'string' ? body.idToken : previous.idToken,
    // Cognito returns a new refresh token only when rotation is on; otherwise the old one stays valid.
    refreshToken: typeof body.refreshToken === 'string' && body.refreshToken
      ? body.refreshToken
      : previous.refreshToken,
    remember: previous.remember,
    tokenType: body.tokenType,
  }
}

/**
 * Revokes a stored session's refresh token on the server, so it cannot resume after sign-out.
 *
 * Failures are ignored: the caller still clears the local session.
 *
 * @param accessToken - Access token of the account signing out. Without it, the session that
 * storage lists first is revoked.
 * @returns A promise that settles when the server answered or the wait ran out.
 */
export async function revokeStoredAuthSession(accessToken?: string): Promise<void> {
  const session = accessToken ? findStoredAuthSession(accessToken) : readStoredAuthSession()
  if (!session?.refreshToken) return
  try {
    await baseFetch(authenticationEndpoint('/auth/logout'), {
      method: 'POST',
      headers: {
        Authorization: `${session.tokenType} ${session.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
      // Sign-out navigates away right after; the request must still reach the server.
      keepalive: true,
      signal: AbortSignal.timeout(revokeTimeoutMilliseconds),
    })
  } catch {
    // The local session is cleared regardless; the refresh token then expires on its own.
  }
}

/**
 * Reads the bearer token of a request.
 *
 * @param headers - Request headers.
 * @returns The bearer token, or `undefined`.
 */
function readBearerToken(headers: Headers) {
  return headers.get('Authorization')?.match(/^Bearer\s+(.+)$/iu)?.[1]
}

/**
 * Checks whether a request targets an endpoint the authenticated fetch must not wrap.
 *
 * @param url - Request URL.
 * @returns Whether the request refreshes or revokes the session itself.
 */
function isSessionEndpoint(url: string) {
  return /\/auth\/(?:refresh|logout)(?:[?#]|$)/u.test(url)
}

/**
 * Wraps `fetch` so API requests keep working past the access token's expiry.
 *
 * Pages read the session once and keep sending its access token. For a request whose bearer
 * token belongs to the stored session, the wrapper sends the current stored token instead,
 * refreshes it first when it is about to expire, and on a `401` refreshes once and retries.
 * When the refresh cannot reach a verdict, the `401` becomes a retryable `503` so the page
 * keeps the user's input instead of treating the session as ended. A rejected refresh leaves
 * the `401` as it is, and the page asks the user to sign in again.
 *
 * @param target - Global object whose `fetch` is wrapped. Defaults to `globalThis`.
 * @returns A function that restores the original `fetch`.
 */
export function installAuthSessionFetch(target: { fetch: typeof fetch } = globalThis): () => void {
  const originalFetch = target.fetch
  baseFetch = originalFetch.bind(target)
  const send = baseFetch

  /** Authenticated replacement of `fetch`. */
  const authenticatedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const requestToken = readBearerToken(headers)
    const stored = requestToken && !isSessionEndpoint(url)
      ? findStoredAuthSession(requestToken)
      : null
    if (!requestToken || !stored) {
      return send(input, init)
    }

    /**
     * Sends the request with one access token.
     *
     * @param accessToken - Token for the Authorization header.
     * @returns The response.
     */
    const sendWith = (accessToken: string) => {
      const attemptHeaders = new Headers(headers)
      attemptHeaders.set('Authorization', `Bearer ${accessToken}`)
      return send(input instanceof Request ? input.clone() : input, { ...init, headers: attemptHeaders })
    }

    let session = stored
    if (needsRefresh(session) && session.refreshToken) {
      const outcome = await refreshAuthSession(session.accessToken)
      if (outcome.status === 'refreshed') session = outcome.session
      // The session ended while the request waited, such as by a sign-out, so the request is not
      // sent with the old token; the page sees the same 401 a refused token would give. A refresh
      // that could not reach the server says nothing about the session, so a sign-out during it is
      // found by the session being gone from storage.
      if (
        outcome.status === 'rejected' ||
        (outcome.status === 'unavailable' && !findStoredAuthSession(session.accessToken))
      ) {
        return new Response(JSON.stringify({
          code: 'AuthenticationSessionEnded',
          message: 'The session has ended. Sign in again.',
        }), { status: 401, headers: { 'Content-Type': 'application/json' } })
      }
    }
    const response = await sendWith(session.accessToken)
    if (response.status !== 401 || !session.refreshToken) return response

    const outcome = await refreshAuthSession(session.accessToken)
    if (outcome.status === 'refreshed' && outcome.session.accessToken !== session.accessToken) {
      // A one-shot body stream cannot be sent twice; the caller sees the original 401.
      if (init?.body instanceof ReadableStream) return response
      return sendWith(outcome.session.accessToken)
    }
    if (outcome.status === 'unavailable') {
      return new Response(JSON.stringify({
        code: 'AuthenticationRefreshUnavailable',
        message: 'The session could not be refreshed. Check the connection and try again.',
      }), { status: 503, headers: { 'Content-Type': 'application/json' } })
    }
    return response
  }

  target.fetch = authenticatedFetch
  return () => {
    target.fetch = originalFetch
    baseFetch = (...args) => globalThis.fetch(...args)
  }
}
