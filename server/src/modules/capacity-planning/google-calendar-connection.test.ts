import { describe, expect, spyOn, test } from 'bun:test'
import { createLocalCalendarCredentialCipher } from './adapter-out/kms/calendar-credential-cipher'
import { calendarTimeOffEntryId } from './calendar-time-off-reading'
import {
  GoogleCalendarApiError,
  GoogleCalendarConnectionService,
  GoogleCalendarTimeOffReader,
  InMemoryGoogleCalendarCredentialRepository,
  type GoogleCalendarApi,
  type GoogleCalendarClientConfig,
} from './google-calendar-connection'
import { InMemoryMemberTimeOffRepository, MemberTimeOffService } from './member-time-off'

const config: GoogleCalendarClientConfig = {
  clientId: 'client.apps.googleusercontent.com',
  clientSecret: 'secret-value',
  redirectUri: 'https://app.example.com/api/public/calendar-time-off/google/callback',
  workspaceId: 'workspace-1',
}
const window = { from: new Date('2026-07-01T00:00:00.000Z'), to: new Date('2026-11-01T00:00:00.000Z') }

/** Builds the connection service, reader, and recorded Google calls over in-memory stores. */
function createFixture(overrides: Partial<GoogleCalendarApi> = {}, options: { config?: GoogleCalendarClientConfig, now?: () => Date } = {}) {
  const calls: string[] = []
  const repository = new InMemoryGoogleCalendarCredentialRepository()
  const cipher = createLocalCalendarCredentialCipher(new Uint8Array(32).fill(3))
  const timeOff = new MemberTimeOffService(new InMemoryMemberTimeOffRepository())
  let random = 0
  const api: GoogleCalendarApi = {
    authorizationUrl: (_config, input) => `https://accounts.example/auth?state=${input.state}&code_challenge=${input.codeChallenge}`,
    exchangeCode: async (_config, input) => {
      calls.push(`exchange:${input.code}:${input.codeVerifier}`)
      return { refreshToken: 'refresh-1', accessToken: 'access-1' }
    },
    refreshAccessToken: async (_config, refreshToken) => {
      calls.push(`refresh:${refreshToken}`)
      return { accessToken: 'access-2', expiresInSeconds: 3600 }
    },
    readAccountName: async () => 'one@gmail.com',
    listEvents: async () => [
      { id: 'g1', summary: '休暇', start: { date: '2026-08-03' }, end: { date: '2026-08-04' } },
      { id: 'g2', summary: '定例', start: { date: '2026-08-03' }, end: { date: '2026-08-04' } },
    ],
    revoke: async (token) => {
      calls.push(`revoke:${token}`)
    },
    ...overrides,
  }
  const configSource = { read: async () => 'config' in options ? options.config : config }
  const service = new GoogleCalendarConnectionService({
    config: configSource,
    repository,
    cipher,
    api,
    timeOff,
    now: options.now ?? (() => new Date('2026-08-01T00:00:00.000Z')),
    randomBytes: (size) => Buffer.alloc(size, ++random),
  })
  const reader = new GoogleCalendarTimeOffReader({ config: configSource, repository, cipher, api })
  return { api, calls, repository, reader, service, timeOff }
}

/**
 * Reads the generation of the member's connected account, as a read of it would carry.
 *
 * @param repository - Connection store.
 * @returns The generation, or `undefined` when nothing is connected.
 */
async function generationOf(repository: InMemoryGoogleCalendarCredentialRepository): Promise<number | undefined> {
  return (await repository.get('workspace-1', 'member-1')).credential?.generation
}

/** Starts a connection and returns the state Google would send back. */
async function begin(service: GoogleCalendarConnectionService): Promise<string> {
  const { authorizationUrl } = await service.begin('workspace-1', 'member-1')
  return new URL(authorizationUrl).searchParams.get('state') ?? ''
}

describe('GoogleCalendarConnectionService', () => {
  test('stores only the state digest and an encrypted verifier, then the encrypted refresh token', async () => {
    const { calls, repository, service } = createFixture()
    const state = await begin(service)
    const pending = (await repository.get('workspace-1', 'member-1')).pending

    expect(pending?.stateDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(JSON.stringify(pending)).not.toContain(state)
    expect(pending?.expiresAt).toBe('2026-08-01T00:10:00.000Z')

    expect(await service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, Date.now() + 1_000)).toEqual({ connected: true })
    const stored = await repository.get('workspace-1', 'member-1')
    expect(stored.pending).toBeUndefined()
    expect(stored.credential).toMatchObject({ accountName: 'one@gmail.com', connectedAt: '2026-08-01T00:00:00.000Z' })
    expect(stored.credential?.refreshToken).toStartWith('local-v1.')
    expect(stored.credential?.refreshToken).not.toContain('refresh-1')
    expect(calls).toEqual([`exchange:code-1:${Buffer.alloc(48, 2).toString('base64url')}`])
  })

  test('refuses a replayed, foreign, expired, or replaced state', async () => {
    const { service } = createFixture()
    const state = await begin(service)
    await service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, Date.now() + 1_000)
    await expect(service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, Date.now() + 1_000)).rejects.toMatchObject({ code: 'GoogleCalendarConnectionExpired' })

    const next = await begin(service)
    await expect(service.complete('workspace-1', 'member-2', { state: next, code: 'code-1' }, Date.now() + 1_000)).rejects.toMatchObject({ code: 'GoogleCalendarConnectionExpired' })
    const replacing = await begin(service)
    await expect(service.complete('workspace-1', 'member-1', { state: next, code: 'code-1' }, Date.now() + 1_000)).rejects.toMatchObject({ code: 'GoogleCalendarConnectionExpired' })
    expect(replacing).not.toBe(next)

    let now = Date.parse('2026-08-01T00:00:00.000Z')
    const late = createFixture({}, { now: () => new Date(now) })
    const lateState = await begin(late.service)
    now += 10 * 60_000
    await expect(late.service.complete('workspace-1', 'member-1', { state: lateState, code: 'code-1' }, Date.now() + 1_000)).rejects.toMatchObject({ code: 'GoogleCalendarConnectionExpired' })
  })

  test('uses the state up when the member cancels or Google refuses the code', async () => {
    const cancelled = createFixture()
    const state = await begin(cancelled.service)
    expect(await cancelled.service.complete('workspace-1', 'member-1', { state }, Date.now() + 1_000)).toEqual({ connected: false })
    expect((await cancelled.repository.get('workspace-1', 'member-1')).pending).toBeUndefined()
    expect(cancelled.calls).toEqual([])

    const refused = createFixture({ exchangeCode: async () => { throw new GoogleCalendarApiError('needs-reauth', 'refused') } })
    const refusedState = await begin(refused.service)
    await expect(refused.service.complete('workspace-1', 'member-1', { state: refusedState, code: 'bad' }, Date.now() + 1_000))
      .rejects.toMatchObject({ code: 'GoogleCalendarConnectionFailed', status: 502 })
    await expect(refused.service.complete('workspace-1', 'member-1', { state: refusedState, code: 'bad' }, Date.now() + 1_000))
      .rejects.toMatchObject({ code: 'GoogleCalendarConnectionExpired' })
  })

  test('connects only in the Workspace the OAuth client is registered for', async () => {
    const other = createFixture({}, { config: { ...config, workspaceId: 'workspace-2' } })
    const missing = createFixture({}, { config: undefined })

    expect(await other.service.isConnectable('workspace-1')).toBe(false)
    expect(await missing.service.isConnectable('workspace-1')).toBe(false)
    expect(await createFixture().service.isConnectable('workspace-1')).toBe(true)
    await expect(other.service.begin('workspace-1', 'member-1')).rejects.toMatchObject({ code: 'GoogleCalendarNotConfigured', status: 409 })
  })

  test('disconnects even when Google cannot revoke, and drops the Google events', async () => {
    const { repository, service, timeOff } = createFixture({ revoke: async () => { throw new GoogleCalendarApiError('failed', 'down') } })
    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-1' }, Date.now() + 1_000)
    await timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', {
      status: 'connected',
      entries: [{ id: 'g', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
    })

    await service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    const stored = await repository.get('workspace-1', 'member-1')
    expect(stored).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', revision: stored.revision })
    expect(stored.revision).toBeGreaterThan(0)
    const mine = await timeOff.getMine('workspace-1', 'member-1')
    expect(mine.entries).toEqual([])
    expect(mine.connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected' })
  })

  test('drops the events of the account a new connection replaces', async () => {
    const { repository, service, timeOff } = createFixture()
    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-1' }, Date.now() + 1_000)
    await timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', {
      status: 'connected',
      entries: [{ id: 'old', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
      startedAt: '2026-07-31T23:00:00.000Z',
      generation: await generationOf(repository),
    })

    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-2' }, Date.now() + 1_000)

    expect((await repository.get('workspace-1', 'member-1')).credential).toBeDefined()
    expect((await timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })

  test('keeps the new account\'s events read before the replacement finished cleaning up', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: await generationOf(fixture.repository) })
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record, expectedRevision) => {
      await save(record, expectedRevision)
      // The replacement is saved, but its answer is slow: a scheduled read of the new account finishes.
      if (record.credential && expectedRevision > 1) {
        await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('new')], startedAt: '2026-08-01T00:00:30.000Z', generation: record.credential.generation })
      }
    })

    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)

    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['new'])
  })

  test('leaves the current account\'s events alone when a superseded replacement finishes late', async () => {
    const holder: { service?: GoogleCalendarConnectionService, timeOff?: MemberTimeOffService, repository?: InMemoryGoogleCalendarCredentialRepository } = {}
    let exchanges = 0
    const fixture = createFixture({
      exchangeCode: async () => {
        exchanges += 1
        // The first replacement waits at Google while a later one completes and is read.
        if (exchanges === 2 && holder.service && holder.timeOff) {
          await holder.service.complete('workspace-1', 'member-1', { state: await begin(holder.service), code: 'code-3' }, Date.now() + 1_000)
          await holder.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', {
            status: 'connected',
            entries: [{ id: 'current', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-04', toDate: '2026-08-04' } }],
            startedAt: new Date(Date.now() + 60_000).toISOString(),
            generation: holder.repository ? await generationOf(holder.repository) : undefined,
          })
        }
        return { refreshToken: `refresh-${exchanges}`, accessToken: 'access' }
      },
    })
    holder.service = fixture.service
    holder.timeOff = fixture.timeOff
    holder.repository = fixture.repository
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const earlierState = await begin(fixture.service)

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: earlierState, code: 'code-2' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 409 })

    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((entry) => entry.id)).toEqual(['current'])
    // Revoking would end the whole Google grant, which the current connection may share.
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('does not connect the member again when they disconnect while Google is answering, and revokes the new token', async () => {
    const holder: { service?: GoogleCalendarConnectionService } = {}
    const fixture = createFixture({
      exchangeCode: async () => {
        await holder.service?.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
        return { refreshToken: 'refresh-late', accessToken: 'access-late' }
      },
    })
    holder.service = fixture.service
    const state = await begin(fixture.service)

    await expect(fixture.service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionSuperseded' })

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-late')
  })

  test('does not revoke the grant when another attempt is exchanging its code as a superseded one fails', async () => {
    const holder: { service?: GoogleCalendarConnectionService } = {}
    const fixture = createFixture({
      exchangeCode: async () => {
        // The member disconnects, then starts again in another tab; that attempt is now at Google.
        await holder.service?.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
        await holder.service?.complete('workspace-1', 'member-1', { state: await begin(holder.service) }, Date.now() + 1_000)
        return { refreshToken: 'refresh-late', accessToken: 'access-late' }
      },
    })
    holder.service = fixture.service

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionSuperseded' })

    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('does not revoke the removed token when the member connects again while the disconnect finishes', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const forget = fixture.timeOff.forgetGeneration.bind(fixture.timeOff)
    let reconnected = false
    spyOn(fixture.timeOff, 'forgetGeneration').mockImplementation(async (...args) => {
      await forget(...args)
      if (reconnected) return
      reconnected = true
      // Another tab connects the same account before the disconnect reaches Google.
      await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeDefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('keeps the events of an account connected again while the disconnect was being saved', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: await generationOf(fixture.repository) })
    const save = fixture.repository.save.bind(fixture.repository)
    let raced = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record, expectedRevision) => {
      await save(record, expectedRevision)
      if (raced || record.credential || record.pending) return
      raced = true
      // The emptied record is saved, but its answer is slow: another tab connects and reads.
      await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)
      await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('new')], startedAt: '2026-08-01T00:00:30.000Z', generation: await generationOf(fixture.repository) })
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['new'])
  })

  test('drops a late read of the removed account when another tab only starts connecting during the disconnect', async () => {
    const fixture = createFixture()
    const entry = { id: 'old', source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } }
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const removedGeneration = await generationOf(fixture.repository)
    const save = fixture.repository.save.bind(fixture.repository)
    let raced = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record, expectedRevision) => {
      await save(record, expectedRevision)
      if (raced || record.credential || record.pending) return
      raced = true
      // Another tab starts a connection, which holds no token until Google answers.
      await begin(fixture.service)
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
    // A read with the removed token, started after the disconnect began, finishes late.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry], startedAt: '2026-08-01T00:00:10.000Z', generation: removedGeneration })

    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })

  test('drops a read of the replaced account that passed its last check just before the replacement was saved', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)

    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)
    // The old account's read started after the new account's connection time and is stored only now.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:30.000Z', generation: oldGeneration })
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])

    // A read of the new account is stored, and an old account's read after it is still dropped.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('new')], startedAt: '2026-08-01T00:00:20.000Z', generation: await generationOf(fixture.repository) })
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:40.000Z', generation: oldGeneration })
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['new'])
  })

  test('connects nothing and keeps the shared grant when the old account\'s events cannot be dropped', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: oldGeneration })
    const forget = spyOn(fixture.timeOff, 'forgetGeneration').mockRejectedValue(new Error('unavailable'))

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)).rejects.toThrow('unavailable')
    forget.mockRestore()

    // The old account stays connected and keeps its events. The same Google account was chosen
    // again, so its grant, which the connected account shares, is not revoked.
    expect(await generationOf(fixture.repository)).toBe(oldGeneration)
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['old'])
  })

  test('revokes another account\'s new token when the old account\'s events cannot be dropped', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    spyOn(fixture.api, 'exchangeCode').mockResolvedValue({ refreshToken: 'refresh-2', accessToken: 'access-1' })
    spyOn(fixture.api, 'readAccountName').mockResolvedValue('two@gmail.com')
    spyOn(fixture.timeOff, 'forgetGeneration').mockRejectedValue(new Error('unavailable'))

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)).rejects.toThrow('unavailable')

    expect(await generationOf(fixture.repository)).toBe(oldGeneration)
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual(['revoke:refresh-2'])
  })

  test('keeps the token of a failed replacement when another attempt connected the same account meanwhile', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    spyOn(fixture.api, 'exchangeCode').mockResolvedValue({ refreshToken: 'refresh-2', accessToken: 'access-1' })
    spyOn(fixture.api, 'readAccountName').mockResolvedValue('two@gmail.com')
    spyOn(fixture.timeOff, 'forgetGeneration').mockImplementation(async () => {
      // Another attempt connects the same new account while this one fences, and then this fence fails.
      const current = await fixture.repository.get('workspace-1', 'member-1')
      await fixture.repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', credential: { refreshToken: 'stored', accountName: 'two@gmail.com', connectedAt: '2026-08-01T00:00:00.000Z', generation: current.revision + 1 }, revision: current.revision + 1 }, current.revision)
      throw new Error('unavailable')
    })

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)).rejects.toThrow('unavailable')

    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('drops the old account\'s events before the new account is saved, even when the new account\'s first read is never stored', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: oldGeneration })
    const save = fixture.repository.save.bind(fixture.repository)
    let entriesWhenSaved: string[] | undefined
    spyOn(fixture.repository, 'save').mockImplementation(async (record, expectedRevision) => {
      if (record.credential && record.credential.generation !== oldGeneration) {
        entriesWhenSaved = (await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)
      }
      await save(record, expectedRevision)
    })

    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)
    // A read of the old account that passed its last check before the save is stored only now.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:30.000Z', generation: oldGeneration })

    expect(entriesWhenSaved).toEqual([])
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })

  test('keeps no token of a member who lost access while Google answered', async () => {
    const fixture = createFixture()

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000, { mayConnect: async () => false }))
      .rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('keeps no token when the access check fails', async () => {
    const fixture = createFixture()

    let checks = 0
    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000, {
      mayConnect: async () => {
        checks += 1
        if (checks > 1) throw new Error('members unavailable')
        return true
      },
    })).rejects.toThrow('members unavailable')

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('removes the account of a member who lost access even when another tab starts connecting meanwhile, keeping the shared grant', async () => {
    const fixture = createFixture()
    let checks = 0

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000, {
      mayConnect: async () => {
        checks += 1
        if (checks === 1) return true
        // Another tab starts a connection, which keeps the saved account and changes the revision.
        await begin(fixture.service)
        return false
      },
    })).rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })

    const record = await fixture.repository.get('workspace-1', 'member-1')
    expect(record.credential).toBeUndefined()
    expect(record.pending).toBeDefined()
    // The started connection may share the grant, so the token is not revoked.
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('removes the account of a member who lost access while it was saved', async () => {
    const fixture = createFixture()
    let checks = 0

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000, {
      mayConnect: async () => {
        checks += 1
        return checks === 1
      },
    })).rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('fences the removed account\'s reads when the member connects again after a disconnect whose fence failed', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: oldGeneration })
    const forget = spyOn(fixture.timeOff, 'forgetGeneration').mockRejectedValueOnce(new Error('unavailable'))
    await expect(fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)).rejects.toThrow('unavailable')
    forget.mockRestore()

    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)
    // A read of the removed account that passed its last check before the disconnect is stored only now.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:30.000Z', generation: oldGeneration })

    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })
})

describe('GoogleCalendarTimeOffReader', () => {
  const member = { memberId: 'member-1', email: 'one@example.com' }

  test('reports a member who has not connected as not connected, without calling Google', async () => {
    const { calls, reader } = createFixture()
    expect(await reader.read('workspace-1', member, window)).toEqual({ status: 'not-connected', generationThrough: 0 })
    expect(calls).toEqual([])
  })

  test('reads time off with the member\'s own refresh token', async () => {
    const { calls, reader, service } = createFixture()
    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-1' }, Date.now() + 1_000)

    expect(await reader.read('workspace-1', member, window)).toEqual({
      status: 'connected',
      generation: 3,
      accountName: 'one@gmail.com',
      entries: [{
        id: calendarTimeOffEntryId('google-calendar', 'g1'), source: 'google-calendar', title: '休暇', detectedBy: 'keyword',
        span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' },
      }],
    })
    expect(calls.at(-1)).toBe('refresh:refresh-1')
  })

  test('writes nothing when the member connects another account or disconnects while Google answers', async () => {
    for (const change of ['reconnect', 'disconnect'] as const) {
      const holder: { service?: GoogleCalendarConnectionService } = {}
      let listing = false
      const fixture = createFixture({
        listEvents: async () => {
          if (!listing) {
            listing = true
            if (change === 'disconnect') await holder.service?.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
            else if (holder.service) await holder.service.complete('workspace-1', 'member-1', { state: await begin(holder.service), code: 'code-2' }, Date.now() + 1_000)
          }
          return [{ id: 'g1', summary: '休暇', start: { date: '2026-08-03' }, end: { date: '2026-08-04' } }]
        },
      }, { now: (() => { let tick = 0; return () => new Date(Date.UTC(2026, 7, 1, 0, 0, tick++)) })() })
      holder.service = fixture.service
      await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)

      expect(await fixture.reader.read('workspace-1', member, window)).toBeUndefined()
    }
  })

  test('maps a revoked grant to needs-reauth and a failing page to failed', async () => {
    const revoked = createFixture({ refreshAccessToken: async () => { throw new GoogleCalendarApiError('needs-reauth', 'invalid_grant') } })
    await revoked.service.complete('workspace-1', 'member-1', { state: await begin(revoked.service), code: 'code-1' }, Date.now() + 1_000)
    expect(await revoked.reader.read('workspace-1', member, window)).toEqual({ status: 'needs-reauth', accountName: 'one@gmail.com', entries: [], generation: 3 })

    const failing = createFixture({ listEvents: async () => { throw new GoogleCalendarApiError('failed', '500') } })
    await failing.service.complete('workspace-1', 'member-1', { state: await begin(failing.service), code: 'code-1' }, Date.now() + 1_000)
    expect(await failing.reader.read('workspace-1', member, window)).toEqual({ status: 'failed', accountName: 'one@gmail.com', entries: [], generation: 3 })
  })

  test('asks the member to reconnect when the OAuth client no longer serves the Workspace', async () => {
    const connected = createFixture()
    await connected.service.complete('workspace-1', 'member-1', { state: await begin(connected.service), code: 'code-1' }, Date.now() + 1_000)
    const moved = new GoogleCalendarTimeOffReader({
      config: { read: async () => ({ ...config, workspaceId: 'workspace-2' }) },
      repository: connected.repository,
      cipher: createLocalCalendarCredentialCipher(new Uint8Array(32).fill(3)),
      api: connected.api,
    })

    expect(await moved.read('workspace-1', member, window)).toEqual({ status: 'needs-reauth', accountName: 'one@gmail.com', entries: [], generation: 3 })
  })
})
