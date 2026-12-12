import { describe, expect, test } from 'bun:test'
import { GoogleCalendarApiError, type GoogleCalendarClientConfig } from '../../google-calendar-connection'
import { HttpGoogleCalendarApi, parseGoogleCalendarSecret } from './google-calendar-api'

const config: GoogleCalendarClientConfig = {
  clientId: '123-abc.apps.googleusercontent.com',
  clientSecret: 'secret-value',
  redirectUri: 'https://app.example.com/api/public/calendar-time-off/google/callback',
  workspaceId: 'workspace-1',
}
const window = { from: new Date('2026-07-01T00:00:00.000Z'), to: new Date('2026-11-01T00:00:00.000Z') }

/** Builds a JSON response. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Creates the API over scripted responses and records the requests. */
function createApi(responses: Array<Response | Error>, nowMs = () => 0) {
  const requests: Array<{ url: string, init: RequestInit }> = []
  const api = new HttpGoogleCalendarApi({
    nowMs,
    fetch: async (url, init) => {
      requests.push({ url, init })
      const next = responses.shift()
      if (!next || next instanceof Error) throw next ?? new Error('no response')
      return next
    },
  })
  return { api, requests }
}

describe('parseGoogleCalendarSecret', () => {
  test('accepts the expected fields and refuses a redirect URI other than the callback', () => {
    expect(parseGoogleCalendarSecret(JSON.stringify(config))).toEqual(config)
    expect(parseGoogleCalendarSecret(JSON.stringify({ ...config, redirectUri: 'http://localhost:3000/api/public/calendar-time-off/google/callback' }))).toBeDefined()
    expect(parseGoogleCalendarSecret(JSON.stringify({ ...config, redirectUri: 'http://app.example.com/api/public/calendar-time-off/google/callback' }))).toBeUndefined()
    expect(parseGoogleCalendarSecret(JSON.stringify({ ...config, redirectUri: 'https://app.example.com/other' }))).toBeUndefined()
    expect(parseGoogleCalendarSecret(JSON.stringify({ ...config, clientId: 'client' }))).toBeUndefined()
    expect(parseGoogleCalendarSecret(JSON.stringify({ ...config, workspaceId: '' }))).toBeUndefined()
    expect(parseGoogleCalendarSecret('not json')).toBeUndefined()
  })
})

describe('HttpGoogleCalendarApi', () => {
  test('asks for offline read-only access with PKCE', () => {
    const url = new URL(createApi([]).api.authorizationUrl(config, { state: 's1', codeChallenge: 'c1' }))
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
      access_type: 'offline',
      prompt: 'consent',
      state: 's1',
      code_challenge: 'c1',
      code_challenge_method: 'S256',
    })
  })

  test('exchanges a code with the verifier and refuses a response without a refresh token', async () => {
    const { api, requests } = createApi([
      json(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 3600 }),
      json(200, { access_token: 'a1' }),
    ])
    expect(await api.exchangeCode(config, { code: 'c1', codeVerifier: 'v1', deadline: 10_000 })).toEqual({ refreshToken: 'r1', accessToken: 'a1' })
    expect(Object.fromEntries(new URLSearchParams(String(requests[0]?.init.body)))).toEqual({
      grant_type: 'authorization_code', code: 'c1', code_verifier: 'v1', redirect_uri: config.redirectUri, client_id: config.clientId, client_secret: 'secret-value',
    })
    await expect(api.exchangeCode(config, { code: 'c1', codeVerifier: 'v1', deadline: 10_000 })).rejects.toBeInstanceOf(GoogleCalendarApiError)
  })

  test('maps a revoked grant or client to needs-reauth and other token failures to failed', async () => {
    await expect(createApi([json(400, { error: 'invalid_grant' })]).api.refreshAccessToken(config, 'r1', undefined)).rejects.toMatchObject({ status: 'needs-reauth' })
    await expect(createApi([json(401, { error: 'invalid_client' })]).api.refreshAccessToken(config, 'r1', undefined)).rejects.toMatchObject({ status: 'needs-reauth' })
    await expect(createApi([json(500, {})]).api.refreshAccessToken(config, 'r1', undefined)).rejects.toMatchObject({ status: 'failed' })
    await expect(createApi([new Error('network')]).api.refreshAccessToken(config, 'r1', undefined)).rejects.toMatchObject({ status: 'failed' })
  })

  test('reads every page of the primary calendar with the time-off event types', async () => {
    const { api, requests } = createApi([
      json(200, { items: [{ id: 'e1' }], nextPageToken: 'p2' }),
      json(200, { items: [{ id: 'e2' }] }),
    ])

    expect(await api.listEvents('a1', window)).toEqual([{ id: 'e1' }, { id: 'e2' }])
    const first = new URL(requests[0]?.url ?? '')
    expect(first.origin + first.pathname).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events')
    expect(first.searchParams.get('timeMin')).toBe('2026-07-01T00:00:00.000Z')
    expect(first.searchParams.get('singleEvents')).toBe('true')
    expect(first.searchParams.getAll('eventTypes')).toEqual(['default', 'outOfOffice'])
    expect(new URL(requests[1]?.url ?? '').searchParams.get('pageToken')).toBe('p2')
    expect(requests[0]?.init.headers).toMatchObject({ authorization: 'Bearer a1' })
    // No request follows a redirect, so tokens stay with Google.
    expect(requests.every((request) => request.init.redirect === 'error')).toBe(true)
  })

  test('fails a read that would stop with pages left', async () => {
    const pages = Array.from({ length: 20 }, () => json(200, { items: [], nextPageToken: 'more' }))
    await expect(createApi(pages).api.listEvents('a1', window)).rejects.toMatchObject({ status: 'failed' })
  })

  test('treats a rate limit as failed and a lost permission as needs-reauth', async () => {
    const rateLimited = json(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } })
    await expect(createApi([rateLimited]).api.listEvents('a1', window)).rejects.toMatchObject({ status: 'failed' })
    await expect(createApi([json(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } })]).api.listEvents('a1', window)).rejects.toMatchObject({ status: 'needs-reauth' })
    await expect(createApi([json(401, {})]).api.listEvents('a1', window)).rejects.toMatchObject({ status: 'needs-reauth' })
    await expect(createApi([json(200, { items: 'x' })]).api.listEvents('a1', window)).rejects.toMatchObject({ status: 'failed' })
  })

  test('calls nothing once the deadline has passed', async () => {
    const { api, requests } = createApi([], () => 10_000)
    await expect(api.listEvents('a1', { ...window, deadline: 10_000 })).rejects.toMatchObject({ status: 'failed' })
    expect(requests).toHaveLength(0)
  })

  test('reads the account address and revokes a token, accepting one already invalid', async () => {
    const { api, requests } = createApi([json(200, { summary: 'one@gmail.com' }), json(200, {}), json(400, { error: 'invalid_token' }), json(503, {})])
    expect(await api.readAccountName('a1', 10_000)).toBe('one@gmail.com')
    // The events-only scope cannot read the calendar itself, so the name comes from the event list.
    const accountRead = new URL(requests[0]?.url ?? '')
    expect(accountRead.pathname).toBe('/calendar/v3/calendars/primary/events')
    expect(accountRead.searchParams.get('fields')).toBe('summary')
    await api.revoke('r1', 10_000)
    await api.revoke('r1', 10_000)
    await expect(api.revoke('r1', 10_000)).rejects.toMatchObject({ status: 'failed' })
    expect(requests[1]?.url).toBe('https://oauth2.googleapis.com/revoke')
  })
})
