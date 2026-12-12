import { describe, expect, spyOn, test } from 'bun:test'
import { createLocalCalendarCredentialCipher } from './adapter-out/kms/calendar-credential-cipher'
import { calendarTimeOffEntryId } from './calendar-time-off-reading'
import { CapacityPlanningError } from './capacity-planning'
import {
  GoogleCalendarApiError,
  GoogleCalendarConnectionService,
  GoogleCalendarTimeOffReader,
  InMemoryGoogleCalendarCredentialRepository,
  googleCalendarTransactionConflict,
  type GoogleCalendarApi,
  type GoogleCalendarClientConfig,
  type GoogleCalendarCredentialRecord,
  type GoogleCalendarCredentialSaveOptions,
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
  const timeOffRepository = new InMemoryMemberTimeOffRepository()
  const repository = new InMemoryGoogleCalendarCredentialRepository(timeOffRepository)
  const cipher = createLocalCalendarCredentialCipher(new Uint8Array(32).fill(3))
  const timeOff = new MemberTimeOffService(timeOffRepository)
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
  /** Encrypts a value as the service stores it for member-1. */
  const cipherEncrypt = async (value: string) => await cipher.encrypt(value, 'workspace-1', 'member-1')
  return { api, calls, cipher, cipherEncrypt, repository, reader, service, timeOff }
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

    expect(await service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, Date.now() + 1_000)).toEqual({ connected: true, accountName: 'one@gmail.com', generation: 3 })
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
    expect(stored).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', disconnected: true, revision: stored.revision })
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
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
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
    const holder: { service?: GoogleCalendarConnectionService, later?: Promise<{ connected: boolean, accountName?: string, generation?: number }> } = {}
    let answerLater: (() => void) | undefined
    const laterAnswered = new Promise<void>((resolve) => { answerLater = resolve })
    let reachLater: (() => void) | undefined
    const laterReached = new Promise<void>((resolve) => { reachLater = resolve })
    let exchanges = 0
    const fixture = createFixture({
      exchangeCode: async (_config, input) => {
        exchanges += 1
        fixture.calls.push(`exchange:${input.code}`)
        if (exchanges === 1 && holder.service) {
          // The member disconnects, then starts again in another tab, whose attempt reaches Google.
          await holder.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
          holder.later = holder.service.complete('workspace-1', 'member-1', { state: await begin(holder.service), code: 'code-later' }, Date.now() + 1_000)
          // Waits until the later attempt reaches Google, or ends before it.
          await Promise.race([laterReached, holder.later.then(() => undefined, () => undefined)])
          return { refreshToken: 'refresh-late', accessToken: 'access-late' }
        }
        // The later attempt waits at Google until the superseded one has failed.
        reachLater?.()
        await laterAnswered
        return { refreshToken: 'refresh-later', accessToken: 'access-later' }
      },
    })
    holder.service = fixture.service

    try {
      await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000))
        .rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionSuperseded' })
      expect(fixture.calls).toContain('exchange:code-later')
      expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
    } finally {
      answerLater?.()
    }
    expect(await holder.later).toEqual({ connected: true, accountName: 'one@gmail.com', generation: 6 })
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })
  test('does not revoke the removed token when the member connects again while the disconnect finishes', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const save = fixture.repository.save.bind(fixture.repository)
    let reconnected = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      if (reconnected || !record.disconnected) return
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
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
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
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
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

  test('keeps the current account and its events when a replacement loses to another tab', async () => {
    const holder: { service?: GoogleCalendarConnectionService } = {}
    const fixture = createFixture({
      exchangeCode: async () => {
        // Another tab starts a connection while Google answers, and never completes it.
        if (holder.service) await begin(holder.service)
        return { refreshToken: 'refresh-2', accessToken: 'access-2' }
      },
    })
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', credential: { refreshToken: await fixture.cipherEncrypt('refresh-1'), accountName: 'one@gmail.com', connectedAt: '2026-07-31T00:00:00.000Z', generation: 1 }, revision: 1 }, 0)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: 1 })
    holder.service = fixture.service

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionSuperseded' })

    expect(await generationOf(fixture.repository)).toBe(1)
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['old'])
    // The current account is still read and stored.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('again')], startedAt: '2026-08-01T00:00:30.000Z', generation: 1 })
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['again'])
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('connects nothing and keeps the shared grant when the old account\'s events cannot be read to drop them', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: oldGeneration })
    const plan = spyOn(fixture.timeOff, 'planForgetGeneration').mockRejectedValue(new Error('unavailable'))

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)).rejects.toThrow('unavailable')
    plan.mockRestore()

    // The old account stays connected with its events; the same Google account may have been
    // chosen again, so the grant it shares is not revoked.
    expect(await generationOf(fixture.repository)).toBe(oldGeneration)
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['old'])
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('saves the new account and the dropped events together, building the drop again when a read lands in between', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    const plan = fixture.timeOff.planForgetGeneration.bind(fixture.timeOff)
    let landed = false
    spyOn(fixture.timeOff, 'planForgetGeneration').mockImplementation(async (...args) => {
      const write = await plan(...args)
      if (!landed) {
        landed = true
        // A read of the old account is stored after the drop was built and before it is saved.
        await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:10.000Z', generation: oldGeneration })
      }
      return write
    })

    expect(await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)).toMatchObject({ connected: true })

    expect(await generationOf(fixture.repository)).toBeGreaterThan(oldGeneration ?? 0)
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })
  test('keeps a new token while any account stays connected, since its title cannot tell accounts apart', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    spyOn(fixture.api, 'exchangeCode').mockResolvedValue({ refreshToken: 'refresh-2', accessToken: 'access-1' })
    spyOn(fixture.api, 'readAccountName').mockResolvedValue('two@gmail.com')
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (record.credential && record.credential.generation !== oldGeneration) throw new Error('unavailable')
      await save(record, expectedRevision, options)
    })

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)).rejects.toThrow('unavailable')

    expect(await generationOf(fixture.repository)).toBe(oldGeneration)
    // The renamed title may still be the same Google account, whose grant the new token shares.
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })
  test('revokes the token of a first connection whose save failed without saving it', async () => {
    const fixture = createFixture()
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (record.credential) throw new Error('unavailable')
      await save(record, expectedRevision, options)
    })

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)).rejects.toThrow('unavailable')

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('answers a connection as connected, and keeps its token, when its save was written but the answer was lost', async () => {
    const fixture = createFixture()
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      if (record.credential) throw new Error('timeout')
    })

    const result = await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)

    const generation = await generationOf(fixture.repository)
    expect(generation).toBeDefined()
    expect(result).toEqual({ connected: true, accountName: 'one@gmail.com', generation })
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('fails a connection whose answer was lost when another write followed it, and keeps its token', async () => {
    const fixture = createFixture()
    const save = fixture.repository.save.bind(fixture.repository)
    let followed = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      if (!record.credential || record.pending || followed) return
      // Another tab starts connecting again right after the account is saved.
      followed = true
      await fixture.service.begin('workspace-1', 'member-1')
      throw new Error('timeout')
    })

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)).rejects.toThrow('timeout')

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeDefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('connects after a transaction cancelled by another transaction on the same items', async () => {
    const fixture = createFixture()
    const save = fixture.repository.save.bind(fixture.repository)
    let cancelled = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (record.credential && !cancelled) {
        cancelled = true
        throw googleCalendarTransactionConflict()
      }
      await save(record, expectedRevision, options)
    })

    const result = await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)

    expect(result).toMatchObject({ connected: true })
    expect(cancelled).toBe(true)
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('disconnects after a transaction cancelled by another transaction on the same items', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const save = fixture.repository.save.bind(fixture.repository)
    let cancelled = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (record.disconnected && !cancelled) {
        cancelled = true
        throw googleCalendarTransactionConflict()
      }
      await save(record, expectedRevision, options)
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect(cancelled).toBe(true)
    expect((await fixture.repository.get('workspace-1', 'member-1')).disconnected).toBe(true)
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('gives the revocation of a removed token its own time after a slow disconnect, within the disconnect\'s deadline', async () => {
    const start = Date.parse('2026-08-01T00:00:00.000Z')
    let now = start
    const deadlines: number[] = []
    const fixture = createFixture({ revoke: async (_token, deadline) => { deadlines.push(deadline) } }, { now: () => new Date(now) })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, start + 7_000)
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      // The save takes longer than the revocation's own time.
      now += 4_000
    })

    await fixture.service.disconnect('workspace-1', 'member-1', start + 15_000)
    now = start
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, start + 7_000)
    // Here the request's own deadline is the nearer one.
    await fixture.service.disconnect('workspace-1', 'member-1', start + 13_000)

    expect(deadlines).toEqual([start + 4_000 + 3_000, start + 13_000])
  })

  test('logs the request\'s correlation ID when the removed token cannot be revoked', async () => {
    const fixture = createFixture({ revoke: async () => { throw new GoogleCalendarApiError('failed', 'down') } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000, { correlationId: 'request-20' })
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ message: 'The Google Calendar token could not be revoked.', correlationId: 'request-20', error: 'GoogleCalendarApiError' }))
    } finally {
      warn.mockRestore()
    }
  })

  test('keeps the account and its token when its events cannot be dropped at the disconnect', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    spyOn(fixture.timeOff, 'planForgetGeneration').mockRejectedValue(new Error('unavailable'))

    await expect(fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)).rejects.toThrow('unavailable')

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeDefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('drops the events of the removed account in the same write as the disconnect', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const entry = { id: 'old', source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } }
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry], startedAt: '2026-07-31T23:00:00.000Z', generation: await generationOf(fixture.repository) })
    const save = fixture.repository.save.bind(fixture.repository)
    const timeOffWrites: boolean[] = []
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (record.disconnected) timeOffWrites.push(options?.timeOff !== undefined)
      await save(record, expectedRevision, options)
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect(timeOffWrites).toEqual([true])
    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('revokes the removed token when the disconnect was saved but its answer was lost', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      if (record.disconnected) throw new Error('timeout')
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual(['revoke:refresh-1'])
  })

  test('revokes the removed token when the disconnect\'s answer was lost and another disconnect followed it', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const save = fixture.repository.save.bind(fixture.repository)
    let lost = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      if (lost || !record.disconnected) return
      lost = true
      // The first disconnect is saved but its answer is lost; another tab disconnects again first.
      await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
      throw new Error('timeout')
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual(['revoke:refresh-1'])
  })

  test('fails a disconnect whose answer was lost when the record does not show it was saved', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    spyOn(fixture.repository, 'save').mockRejectedValue(new Error('timeout'))

    await expect(fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)).rejects.toThrow('timeout')

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeDefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })
  test('revokes the removed token when another disconnect lands before it reaches Google', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const save = fixture.repository.save.bind(fixture.repository)
    let again = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      if (again || !record.disconnected) return
      again = true
      // The member presses disconnect again, in another tab, while the first one finishes.
      await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
    })

    await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)

    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual(['revoke:refresh-1'])
  })

  test('finishes a disconnect without revoking when the record cannot be read again before the revocation', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const get = fixture.repository.get.bind(fixture.repository)
    let reads = 0
    spyOn(fixture.repository, 'get').mockImplementation(async (workspaceId: string, memberId: string) => {
      reads += 1
      // The disconnect's own read succeeds; the read before the revocation fails.
      if (reads > 1) throw new Error('unavailable')
      return await get(workspaceId, memberId)
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await fixture.service.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
    } finally {
      warn.mockRestore()
    }

    expect((await get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
  })

  test('revokes a token Google issued when the connection fails before it could be saved', async () => {
    const unnamed = createFixture({ readAccountName: async () => { throw new GoogleCalendarApiError('failed', 'down') } })
    await expect(unnamed.service.complete('workspace-1', 'member-1', { state: await begin(unnamed.service), code: 'code-1' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 502, code: 'GoogleCalendarConnectionFailed' })
    expect(unnamed.calls).toContain('revoke:refresh-1')

    const unchecked = createFixture()
    await expect(unchecked.service.complete('workspace-1', 'member-1', { state: await begin(unchecked.service), code: 'code-1' }, Date.now() + 1_000, {
      activeMember: async () => { throw new Error('members unavailable') },
    })).rejects.toThrow('members unavailable')
    expect(unchecked.calls).toContain('revoke:refresh-1')
    expect((await unchecked.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
  })

  test('revokes the token of a connection that failed before saving when the member disconnected while Google answered', async () => {
    const holder: { service?: GoogleCalendarConnectionService } = {}
    const fixture = createFixture({
      readAccountName: async () => {
        // The disconnect has no token to revoke yet, so only this attempt can revoke it.
        await holder.service?.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
        throw new GoogleCalendarApiError('failed', 'down')
      },
    })
    holder.service = fixture.service

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 502, code: 'GoogleCalendarConnectionFailed' })

    expect(fixture.calls).toContain('revoke:refresh-1')
    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
  })

  test('keeps the token of a connection that failed before saving when another tab started connecting after a disconnect', async () => {
    const holder: { service?: GoogleCalendarConnectionService } = {}
    const fixture = createFixture({
      readAccountName: async () => {
        await holder.service?.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
        await begin(fixture.service)
        throw new GoogleCalendarApiError('failed', 'down')
      },
    })
    holder.service = fixture.service

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000))
      .rejects.toMatchObject({ status: 502 })

    expect(fixture.calls).not.toContain('revoke:refresh-1')
  })

  test('gives the revocation its own time when Google used up the connection\'s deadline', async () => {
    const deadlines: number[] = []
    const fixture = createFixture({
      readAccountName: async () => { throw new GoogleCalendarApiError('failed', 'deadline') },
      revoke: async (_token, deadline) => { deadlines.push(deadline) },
    })
    const start = Date.parse('2026-08-01T00:00:00.000Z')

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, start))
      .rejects.toMatchObject({ status: 502 })

    expect(deadlines).toEqual([start + 3_000])
  })

  test('starts the revocation\'s own time after the record read that allows it', async () => {
    const start = Date.parse('2026-08-01T00:00:00.000Z')
    let now = start
    const deadlines: number[] = []
    const fixture = createFixture({
      readAccountName: async () => { throw new GoogleCalendarApiError('failed', 'deadline') },
      revoke: async (_token, deadline) => { deadlines.push(deadline) },
    }, { now: () => new Date(now) })
    const state = await begin(fixture.service)
    const get = fixture.repository.get.bind(fixture.repository)
    let reads = 0
    spyOn(fixture.repository, 'get').mockImplementation(async (workspaceId: string, memberId: string) => {
      const record = await get(workspaceId, memberId)
      // The read before the revocation is slow: it takes longer than the revocation's own time.
      reads += 1
      if (reads > 1) now += 5_000
      return record
    })

    await expect(fixture.service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, start))
      .rejects.toMatchObject({ status: 502 })

    expect(deadlines).toEqual([start + 5_000 + 3_000])
  })

  test('answers a superseded connection as superseded even when the record cannot be read to decide the revocation', async () => {
    const holder: { service?: GoogleCalendarConnectionService } = {}
    const fixture = createFixture({
      exchangeCode: async () => {
        await holder.service?.disconnect('workspace-1', 'member-1', Date.now() + 1_000)
        return { refreshToken: 'refresh-late', accessToken: 'access-late' }
      },
    })
    holder.service = fixture.service
    const state = await begin(fixture.service)
    const get = fixture.repository.get.bind(fixture.repository)
    const save = fixture.repository.save.bind(fixture.repository)
    let superseded = false
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      try {
        await save(record, expectedRevision, options)
      } catch (error) {
        if (record.credential) superseded = true
        throw error
      }
    })
    spyOn(fixture.repository, 'get').mockImplementation(async (workspaceId: string, memberId: string) => {
      if (superseded) throw new Error('unavailable')
      return await get(workspaceId, memberId)
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await expect(fixture.service.complete('workspace-1', 'member-1', { state, code: 'code-1' }, Date.now() + 1_000))
        .rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionSuperseded' })
    } finally {
      warn.mockRestore()
    }
    expect(fixture.calls).not.toContain('revoke:refresh-late')
  })

  test('drops the old account\'s events once the new account is saved, even when the new account\'s first read is never stored', async () => {
    const fixture = createFixture()
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const oldGeneration = await generationOf(fixture.repository)
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: oldGeneration })
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      await save(record, expectedRevision, options)
      // A read of the old account that passed its last check before the save is stored right after it.
      if (record.credential && record.credential.generation !== oldGeneration) {
        await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:10.000Z', generation: oldGeneration })
      }
    })

    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000)
    // And one that is stored only now is refused.
    await fixture.timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:30.000Z', generation: oldGeneration })

    expect((await fixture.timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })
  test('keeps no token of a member who lost access while Google answered', async () => {
    const fixture = createFixture()

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000, { activeMember: async () => undefined }))
      .rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })

    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('writes the account only with the member condition, and keeps no token when it fails at the write', async () => {
    const fixture = createFixture()
    const condition = { check: { ConditionCheck: { TableName: 'access', Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#member-1' }, ConditionExpression: 'version = :version' } } }
    const save = fixture.repository.save.bind(fixture.repository)
    const conditions: unknown[] = []
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (record.credential) {
        conditions.push(options?.memberCondition)
        // The member was deactivated after the condition was read.
        throw new CapacityPlanningError(403, 'GoogleCalendarConnectionForbidden', 'gone')
      }
      await save(record, expectedRevision, options)
    })

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000, { activeMember: async () => ({ condition }) }))
      .rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })

    expect(conditions).toEqual([condition])
    expect((await fixture.repository.get('workspace-1', 'member-1')).credential).toBeUndefined()
    expect(fixture.calls).toContain('revoke:refresh-1')
  })

  test('keeps the shared grant when the member condition fails while the same account stays connected', async () => {
    const fixture = createFixture()
    await fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-1' }, Date.now() + 1_000)
    const save = fixture.repository.save.bind(fixture.repository)
    spyOn(fixture.repository, 'save').mockImplementation(async (record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions) => {
      if (options?.memberCondition) throw new CapacityPlanningError(403, 'GoogleCalendarConnectionForbidden', 'gone')
      await save(record, expectedRevision, options)
    })
    const condition = { check: { ConditionCheck: { TableName: 'access', Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#member-1' }, ConditionExpression: 'version = :version' } } }

    await expect(fixture.service.complete('workspace-1', 'member-1', { state: await begin(fixture.service), code: 'code-2' }, Date.now() + 1_000, { activeMember: async () => ({ condition }) }))
      .rejects.toMatchObject({ status: 403 })

    expect(fixture.calls.filter((call) => call.startsWith('revoke:'))).toEqual([])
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

  test('reports a token that cannot be decrypted as a failed read of that account, with its generation', async () => {
    const { calls, cipher, reader, service } = createFixture()
    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-1' }, Date.now() + 1_000)
    spyOn(cipher, 'decrypt').mockRejectedValue(new Error('kms down'))
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      expect(await reader.read('workspace-1', member, { ...window, correlationId: 'request-10' })).toEqual({ status: 'failed', accountName: 'one@gmail.com', entries: [], generation: 3 })
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ message: 'The Google Calendar token could not be decrypted to read.', correlationId: 'request-10', error: 'Error' }))
    } finally {
      warn.mockRestore()
    }
    expect(calls.filter((call) => call.startsWith('refresh:'))).toEqual([])
  })

  test('reports a failed read of the account, with its generation, when the connection cannot be read again after Google answered', async () => {
    const { reader, repository, service } = createFixture()
    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-1' }, Date.now() + 1_000)
    const get = repository.get.bind(repository)
    let reads = 0
    spyOn(repository, 'get').mockImplementation(async (workspaceId: string, memberId: string) => {
      reads += 1
      if (reads > 1) throw new Error('unavailable')
      return await get(workspaceId, memberId)
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      expect(await reader.read('workspace-1', member, { ...window, correlationId: 'request-11' })).toEqual({ status: 'failed', accountName: 'one@gmail.com', entries: [], generation: 3 })
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ message: 'The Google Calendar connection could not be read again after a read.', correlationId: 'request-11', error: 'Error' }))
    } finally {
      warn.mockRestore()
    }
  })

  test('stores nothing, and logs the request, when the OAuth client cannot be read now', async () => {
    const { api, calls, cipher, repository, service } = createFixture()
    await service.complete('workspace-1', 'member-1', { state: await begin(service), code: 'code-1' }, Date.now() + 1_000)
    const unreadable = new GoogleCalendarTimeOffReader({ config: { read: async () => { throw new Error('secrets down') } }, repository, cipher, api })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      expect(await unreadable.read('workspace-1', member, { ...window, correlationId: 'request-12' })).toBeUndefined()
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ message: 'The Google Calendar secret cannot be read now.', correlationId: 'request-12', error: 'Error' }))
    } finally {
      warn.mockRestore()
    }
    expect(calls.some((call) => call.startsWith('refresh:'))).toBe(false)
  })

  test('stores nothing when the connection cannot be read before the read starts', async () => {
    const { calls, reader, repository } = createFixture()
    spyOn(repository, 'get').mockRejectedValue(new Error('unavailable'))
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      expect(await reader.read('workspace-1', member, { ...window, correlationId: 'request-9' })).toBeUndefined()
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ message: 'The Google Calendar connection could not be read.', correlationId: 'request-9', error: 'Error' }))
    } finally {
      warn.mockRestore()
    }
    expect(calls.some((call) => call.startsWith('refresh:'))).toBe(false)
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

describe('InMemoryGoogleCalendarCredentialRepository', () => {
  test('saves the account and its time-off write together, so a write over the same revision cannot land in between', async () => {
    const timeOffRepository = new InMemoryMemberTimeOffRepository()
    const repository = new InMemoryGoogleCalendarCredentialRepository(timeOffRepository)
    const timeOff = new MemberTimeOffService(timeOffRepository)
    await repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', revision: 1 }, 0)
    await timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', {
      status: 'connected',
      entries: [{ id: 'old', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
    })
    const write = await timeOff.planForgetGeneration('workspace-1', 'member-1', 'google-calendar', 1)
    const credential = { refreshToken: 'encrypted', accountName: 'one@gmail.com', connectedAt: '2026-08-01T00:00:00.000Z', generation: 2 }
    const pending = { stateDigest: 'a'.repeat(64), codeVerifier: 'encrypted', expiresAt: '2026-08-01T00:10:00.000Z' }

    const results = await Promise.allSettled([
      repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 2 }, 1, write ? { timeOff: write } : {}),
      repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', pending, revision: 2 }, 1),
    ])

    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(await repository.get('workspace-1', 'member-1')).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 2 })
    expect((await timeOff.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })

  test('saves neither the account nor the time-off write when the time-off record changed', async () => {
    const timeOffRepository = new InMemoryMemberTimeOffRepository()
    const repository = new InMemoryGoogleCalendarCredentialRepository(timeOffRepository)
    const timeOff = new MemberTimeOffService(timeOffRepository)
    await repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', revision: 1 }, 0)
    await timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [] })
    const write = await timeOff.planForgetGeneration('workspace-1', 'member-1', 'google-calendar', 1)
    await timeOff.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [] })
    const credential = { refreshToken: 'encrypted', accountName: 'one@gmail.com', connectedAt: '2026-08-01T00:00:00.000Z', generation: 2 }

    await expect(repository.save({ workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 2 }, 1, write ? { timeOff: write } : {}))
      .rejects.toMatchObject({ code: 'CalendarTimeOffRevisionConflict' })

    expect(await repository.get('workspace-1', 'member-1')).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', revision: 1 })
  })
})
