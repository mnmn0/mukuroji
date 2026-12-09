import { describe, expect, test } from 'bun:test'
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import {
  MicrosoftGraphOutlookCalendarReader,
  SecretsManagerOutlookCalendarConfigSource,
  parseOutlookCalendarSecret,
  type OutlookCalendarConfig,
} from './outlook-calendar-reader'

const config: OutlookCalendarConfig = {
  tenantId: '11111111-2222-3333-4444-555555555555',
  clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientSecret: 'secret-value',
  workspaceId: 'workspace-1',
}
const window = { from: new Date('2026-07-01T00:00:00.000Z'), to: new Date('2026-11-01T00:00:00.000Z') }
const member = { memberId: 'member-1', email: 'one@example.com' }

/** Builds a JSON response. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Creates a reader over scripted responses and records the requests. */
function createReader(responses: Array<Response | Error>, nowMs = () => 0) {
  const requests: Array<{ url: string, init: RequestInit }> = []
  const reader = new MicrosoftGraphOutlookCalendarReader({ read: async () => config }, {
    nowMs,
    fetch: async (url, init) => {
      requests.push({ url, init })
      const next = responses.shift()
      if (!next || next instanceof Error) throw next ?? new Error('no response')
      return next
    },
  })
  return { reader, requests }
}

const holiday = {
  id: 'e1', subject: '休暇', showAs: 'oof', isAllDay: true,
  start: { dateTime: '2026-08-03T00:00:00.0000000' }, end: { dateTime: '2026-08-04T00:00:00.0000000' },
}

describe('parseOutlookCalendarSecret', () => {
  test('accepts the expected fields and refuses malformed ones', () => {
    expect(parseOutlookCalendarSecret(JSON.stringify(config))).toEqual(config)
    expect(parseOutlookCalendarSecret(JSON.stringify({ ...config, tenantId: 'contoso' }))).toBeUndefined()
    expect(parseOutlookCalendarSecret('not json')).toBeUndefined()
  })
})

describe('MicrosoftGraphOutlookCalendarReader', () => {
  test('reads every page with one app token and keeps only time off', async () => {
    const { reader, requests } = createReader([
      json(200, { access_token: 'token-1', expires_in: 3600 }),
      json(200, { value: [{ id: 'user-1' }] }), json(200, { value: [{ id: 'user-1' }] }),
      json(200, { value: [holiday, { ...holiday, id: 'e2', subject: '定例', showAs: 'busy' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' }),
      json(200, { value: [{ ...holiday, id: 'e3' }] }),
      json(200, { value: [{ id: 'user-1' }] }), json(200, { value: [{ id: 'user-1' }] }),
      json(200, { value: [] }),
    ])

    const first = await reader.read('workspace-1', member, window)
    await reader.read('workspace-1', member, window)

    expect(first?.status).toBe('connected')
    expect(first?.accountName).toBe('one@example.com')
    expect(first?.entries).toHaveLength(2)
    expect(requests.map((request) => request.url.split('?')[0])).toEqual([
      'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token',
      'https://graph.microsoft.com/v1.0/users',
      'https://graph.microsoft.com/v1.0/users',
      'https://graph.microsoft.com/v1.0/users/user-1/calendarView',
      'https://graph.microsoft.com/v1.0/next',
      'https://graph.microsoft.com/v1.0/users',
      'https://graph.microsoft.com/v1.0/users',
      'https://graph.microsoft.com/v1.0/users/user-1/calendarView',
    ])
    expect(new URL(requests[3]?.url ?? '').searchParams.get('startDateTime')).toBe('2026-07-01T00:00:00.000Z')
    expect(requests[3]?.init.headers).toMatchObject({ authorization: 'Bearer token-1', prefer: 'outlook.timezone="UTC"' })
  })

  test('maps a refused registration or read to needs-reauth and other failures to failed', async () => {
    expect((await createReader([json(401, {})]).reader.read('workspace-1', member, window))?.status).toBe('needs-reauth')
    expect((await createReader([json(200, { access_token: 't', expires_in: 3600 }), json(200, { value: [{ id: 'user-1' }] }), json(200, { value: [{ id: 'user-1' }] }), json(403, {})]).reader.read('workspace-1', member, window))?.status).toBe('needs-reauth')
    expect((await createReader([json(200, { access_token: 't', expires_in: 3600 }), json(200, { value: [{ id: 'user-1' }] }), json(200, { value: [{ id: 'user-1' }] }), json(404, {})]).reader.read('workspace-1', member, window))?.status).toBe('failed')
    expect((await createReader([new Error('network')]).reader.read('workspace-1', member, window))).toEqual({ status: 'failed', entries: [] })
  })

  test('reads only the one user whose mail or user principal name is the member\'s address', async () => {
    const { reader, requests } = createReader([
      json(200, { access_token: 't', expires_in: 3600 }),
      json(200, { value: [{ id: 'user-object-1' }] }),
      json(200, { value: [] }),
      json(200, { value: [holiday] }),
    ])
    const result = await reader.read('workspace-1', { memberId: 'member-1', email: "o'neil@example.com" }, window)
    expect(result?.status).toBe('connected')
    expect(result?.entries).toHaveLength(1)
    expect(new URL(requests[1]?.url ?? '').searchParams.get('$filter')).toBe("mail eq 'o''neil@example.com'")
    expect(new URL(requests[2]?.url ?? '').searchParams.get('$filter')).toBe("userPrincipalName eq 'o''neil@example.com'")
    expect(requests[3]?.url.split('?')[0]).toBe('https://graph.microsoft.com/v1.0/users/user-object-1/calendarView')

    const token = () => json(200, { access_token: 't', expires_in: 3600 })
    // One user's UPN may be another user's mail; reading either could store someone else's absences.
    const collision = createReader([token(), json(200, { value: [{ id: 'mail-owner' }] }), json(200, { value: [{ id: 'upn-owner' }] })])
    expect(await collision.reader.read('workspace-1', member, window)).toEqual({ status: 'failed', entries: [] })
    expect(collision.requests).toHaveLength(3)
    const sameUser = createReader([token(), json(200, { value: [{ id: 'a' }] }), json(200, { value: [{ id: 'a' }] }), json(200, { value: [] })])
    expect((await sameUser.reader.read('workspace-1', member, window))?.status).toBe('connected')
    const twoByMail = createReader([token(), json(200, { value: [{ id: 'a' }, { id: 'b' }] }), json(200, { value: [] })])
    expect((await twoByMail.reader.read('workspace-1', member, window))?.status).toBe('failed')
    const none = createReader([token(), json(200, { value: [] }), json(200, { value: [] })])
    expect((await none.reader.read('workspace-1', member, window))?.status).toBe('failed')
    const paged = createReader([token(), json(200, { value: [{ id: 'a' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/users?page=2' })])
    expect((await paged.reader.read('workspace-1', member, window))?.status).toBe('failed')
    const notAllowed = createReader([token(), json(403, {})])
    expect((await notAllowed.reader.read('workspace-1', member, window))?.status).toBe('needs-reauth')
  })

  test('fails a read that would stop with pages left, so stored events stay', async () => {
    const pages = Array.from({ length: 20 }, () => json(200, { value: [holiday], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' }))
    const { reader } = createReader([json(200, { access_token: 't', expires_in: 3600 }), json(200, { value: [{ id: 'user-1' }] }), json(200, { value: [{ id: 'user-1' }] }), ...pages])

    expect(await reader.read('workspace-1', member, window)).toEqual({ status: 'failed', entries: [] })
  })

  test('fails without calling Microsoft once the deadline has passed', async () => {
    const { reader, requests } = createReader([], () => 10_000)

    expect(await reader.read('workspace-1', member, { ...window, deadline: 10_000 })).toEqual({ status: 'failed', entries: [] })
    expect(requests).toHaveLength(0)
  })

  test('fails without following a next-page link that leaves Microsoft Graph or is not a string', async () => {
    for (const next of ['https://attacker.example/steal', 42]) {
      const { reader, requests } = createReader([
        json(200, { access_token: 't', expires_in: 3600 }),
        json(200, { value: [{ id: 'user-1' }] }), json(200, { value: [{ id: 'user-1' }] }),
        json(200, { value: [holiday], '@odata.nextLink': next }),
      ])

      // Keeping only the first page would drop the stored absences of the pages after it.
      expect(await reader.read('workspace-1', member, window)).toEqual({ status: 'failed', entries: [] })
      expect(requests).toHaveLength(4)
    }
  })

  test('reads nothing for another Workspace, without a registration, or while it cannot be read', async () => {
    const { reader, requests } = createReader([])
    expect(await reader.read('workspace-2', member, window)).toBeUndefined()
    expect(await new MicrosoftGraphOutlookCalendarReader({ read: async () => undefined }).read('workspace-1', member, window)).toBeUndefined()
    expect(await new MicrosoftGraphOutlookCalendarReader({ read: async () => { throw new Error('unavailable') } }).read('workspace-1', member, window)).toBeUndefined()
    expect(requests).toHaveLength(0)
  })
})

describe('SecretsManagerOutlookCalendarConfigSource', () => {
  test('does not call Secrets Manager once the deadline has passed', async () => {
    const source = new SecretsManagerOutlookCalendarConfigSource(new SecretsManagerClient({ region: 'ap-northeast-1' }), 'mukuroji/outlook-calendar', () => 5_000)
    await expect(source.read(5_000)).rejects.toThrow('The Outlook calendar secret cannot be read now.')
  })
})
