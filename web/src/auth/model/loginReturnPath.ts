import { CONNECTOR_OAUTH_CALLBACK_APP_PATH, GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH } from '@mukuroji/contracts'

/** Settings path where a member restarts a connector connection after signing in again. */
const connectorOAuthRestartPath = '/settings?developerSection=connectors'

/** Settings path where a member restarts a Google Calendar connection after signing in again. */
const googleCalendarRestartPath = '/settings#settings-calendar-integration'

/**
 * Web pages that receive OAuth callback secrets, each with the settings path that restarts the
 * flow after the member signs in again.
 */
const oauthCallbackRestartPaths: ReadonlyMap<string, string> = new Map([
  [CONNECTOR_OAUTH_CALLBACK_APP_PATH.toLowerCase(), connectorOAuthRestartPath],
  [GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH.toLowerCase(), googleCalendarRestartPath],
])

/**
 * Finds where to restart an OAuth flow whose callback page was opened without a session.
 *
 * The router matches decoded paths case-insensitively, so this check does too.
 *
 * @param pathname - URL path without search or hash, possibly percent-encoded.
 * @returns The restart path when the path is an OAuth callback page, ignoring a trailing slash,
 *   percent-encoding, and letter case; otherwise `undefined`.
 */
function oauthCallbackRestartPath(pathname: string): string | undefined {
  return oauthCallbackRestartPaths.get(decodePathname(pathname).replace(/\/+$/u, '').toLowerCase())
}

/**
 * Decodes percent-encoding in a URL path the way the router does before matching routes.
 *
 * @param pathname - URL path without search or hash.
 * @returns The decoded path, or the path unchanged when its percent-encoding is malformed.
 */
function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

/**
 * Resolves a safe same-origin application path to use after login.
 *
 * @param value - The `returnTo` query value from the login URL.
 * @returns An allowed request path, or the default home path.
 */
export function resolveSafeLoginReturnPath(value: string | null | undefined) {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return '/home'
  }

  try {
    const baseUrl = new URL('https://mukuroji.invalid')
    const candidate = new URL(value, baseUrl)

    const restartPath = candidate.origin === baseUrl.origin ? oauthCallbackRestartPath(candidate.pathname) : undefined
    if (restartPath) {
      // The fragment carries a provider authorization code and state. Never carry them into a
      // login URL; after sign-in the member restarts the connection from settings.
      return restartPath
    }

    const allowedPath =
      candidate.pathname.startsWith('/request/') ||
      candidate.pathname === '/security/recovery' ||
      [
        '/browse',
        // Unsaved Document edits kept across an ended session come back on the Document itself.
        '/documents',
        '/home',
        '/work-items',
        '/workload',
        '/time',
        '/ask',
        '/precedents',
        '/request-forms',
        '/my-requests',
        '/search',
        '/planning',
        '/reports',
        '/help',
        '/settings',
        '/updates',
        '/share',
      ].some(
        (path) =>
          candidate.pathname === path ||
          candidate.pathname.startsWith(`${path}/`),
      ) ||
      candidate.pathname.startsWith('/teams/') ||
      candidate.pathname.startsWith('/projects/')

    if (candidate.origin !== baseUrl.origin || !allowedPath) {
      return '/home'
    }

    return `${candidate.pathname}${candidate.search}${candidate.hash}`
  } catch {
    return '/home'
  }
}

/**
 * Builds the login URL for a protected route opened without a usable session.
 *
 * The requested location is carried in `returnTo` only when the login page would accept it
 * unchanged, so arbitrary input is never echoed into the URL and disallowed paths keep the
 * plain login URL.
 *
 * @param requestedPath - Path, search, and hash of the protected route the user opened.
 * @returns `/` with a `returnTo` query for an allowed path, or `/` otherwise.
 */
export function buildLoginRedirectPath(requestedPath: string) {
  const resolvedPath = resolveSafeLoginReturnPath(requestedPath)

  const restartsOAuth = [...oauthCallbackRestartPaths.values()].includes(resolvedPath)
  if (restartsOAuth && resolvedPath !== requestedPath) {
    return `/?returnTo=${encodeURIComponent(resolvedPath)}`
  }

  if (resolvedPath !== requestedPath) {
    return '/'
  }

  return `/?returnTo=${encodeURIComponent(requestedPath)}`
}
