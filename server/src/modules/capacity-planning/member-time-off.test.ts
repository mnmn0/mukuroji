import { describe, expect, spyOn, test } from 'bun:test'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { StoredCalendarTimeOffEntry } from './member-time-off'
import {
  detectCalendarTimeOff,
  DynamoDbMemberTimeOffRepository,
  InMemoryMemberTimeOffRepository,
  MemberTimeOffService,
} from './member-time-off'

/**
 * Creates a stored all-day time-off event of one date.
 *
 * @param id - Event identifier.
 * @param date - The event's date.
 * @param source - Calendar the event was read from.
 * @returns The stored event.
 */
const allDay = (id: string, date: string, source: StoredCalendarTimeOffEntry['source'] = 'google-calendar'): StoredCalendarTimeOffEntry => ({
  id, source, title: `休暇 ${id}`, detectedBy: 'keyword', span: { kind: 'all-day', fromDate: date, toDate: date },
})

/** Creates a service with a fixed clock over an in-memory store. */
function createService() {
  return new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now: () => new Date('2026-08-01T00:00:00.000Z') })
}

describe('detectCalendarTimeOff', () => {
  test('counts out-of-office events and titles with a time-off keyword', () => {
    expect(detectCalendarTimeOff({ title: '外出', outOfOffice: true })).toBe('out-of-office')
    expect(detectCalendarTimeOff({ title: '夏季休暇', outOfOffice: false })).toBe('keyword')
    expect(detectCalendarTimeOff({ title: '午後 有休', outOfOffice: false })).toBe('keyword')
    expect(detectCalendarTimeOff({ title: '定例', outOfOffice: false })).toBeUndefined()
  })
})

describe('MemberTimeOffService', () => {
  test('replaces one calendar\'s events, keeps the other calendar, and drops exclusions of vanished events', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('a', '2026-08-03'), allDay('b', '2026-08-04')] })
    await service.replaceSource('workspace-1', 'member-1', 'outlook-calendar', { status: 'connected', entries: [allDay('c', '2026-08-05', 'outlook-calendar')] })
    const before = await service.getMine('workspace-1', 'member-1')
    await service.setExclusion('workspace-1', 'member-1', 'b', { excluded: true, expectedRevision: before.revision })

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('a', '2026-08-03')] })
    const after = await service.getMine('workspace-1', 'member-1')

    expect(after.entries.map((entry) => [entry.id, entry.excluded])).toEqual([['a', false], ['c', false]])
    expect((await service.listSpans('workspace-1')).get('member-1')).toHaveLength(2)
  })

  test('keeps the earlier events when a read fails and records the new state', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('a', '2026-08-03')] })

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'needs-reauth', entries: [] })
    const mine = await service.getMine('workspace-1', 'member-1')

    expect(mine.entries.map((entry) => entry.id)).toEqual(['a'])
    expect(mine.connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'needs-reauth', readAt: '2026-08-01T00:00:00.000Z' })
  })

  test('ignores events of another calendar or with malformed spans and leaves excluded events out of the spans', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', {
      status: 'connected',
      entries: [
        allDay('a', '2026-08-03'),
        allDay('other', '2026-08-03', 'outlook-calendar'),
        { ...allDay('backwards', '2026-08-03'), span: { kind: 'timed', startAt: '2026-08-03T10:00:00.000Z', endAt: '2026-08-03T09:00:00.000Z' } },
      ],
    })
    const mine = await service.getMine('workspace-1', 'member-1')
    await service.setExclusion('workspace-1', 'member-1', 'a', { excluded: true, expectedRevision: mine.revision })

    expect(mine.entries.map((entry) => entry.id)).toEqual(['a'])
    expect(await service.listMemberSpans('workspace-1', 'member-1')).toEqual([])
    await expect(service.setExclusion('workspace-1', 'member-1', 'missing', { excluded: true, expectedRevision: mine.revision + 1 }))
      .rejects.toMatchObject({ status: 404, code: 'CalendarTimeOffNotFound' })
  })

  test('lists timed events by when they start, whatever offset the calendar wrote them in', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', {
      status: 'connected',
      entries: [
        { ...allDay('utc', '2026-08-03'), span: { kind: 'timed', startAt: '2026-08-03T01:00:00Z', endAt: '2026-08-03T02:00:00Z' } },
        { ...allDay('tokyo', '2026-08-03'), span: { kind: 'timed', startAt: '2026-08-03T09:00:00+09:00', endAt: '2026-08-03T10:00:00+09:00' } },
        { ...allDay('not-a-day', '2026-02-31') },
      ],
    })

    expect((await service.getMine('workspace-1', 'member-1')).entries.map((entry) => entry.id)).toEqual(['tokyo', 'utc'])
  })

  test('refuses a read that would not fit and keeps every stored event', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'outlook-calendar', { status: 'connected', entries: [allDay('late', '2026-12-01', 'outlook-calendar')] })
    const many = Array.from({ length: 300 }, (_, index) => allDay(`g${index}`, '2026-08-03'))

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: many })
    const mine = await service.getMine('workspace-1', 'member-1')

    expect(mine.entries.map((entry) => entry.id)).toEqual(['late'])
    expect(mine.connections[1]).toMatchObject({ source: 'google-calendar', status: 'failed' })
  })

  test('drops a read that started before the stored one, so an overlapping older read cannot overwrite it', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('new', '2026-08-04')], startedAt: '2026-08-01T00:00:10.000Z' })

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('old', '2026-08-03')], startedAt: '2026-08-01T00:00:05.000Z' })
    const mine = await service.getMine('workspace-1', 'member-1')

    expect(mine.entries.map((entry) => entry.id)).toEqual(['new'])
  })

  test('forgets a disconnected calendar', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('a', '2026-08-03')] })

    await service.forgetSource('workspace-1', 'member-1', 'google-calendar')

    expect(await service.getMine('workspace-1', 'member-1')).toMatchObject({
      entries: [],
      connections: [{ source: 'outlook-calendar', status: 'not-connected' }, { source: 'google-calendar', status: 'not-connected' }],
    })
  })

  test('drops a read that was in flight when the calendar was disconnected, and keeps a read after a reconnect', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('a', '2026-08-03')], startedAt: '2026-07-31T23:59:00.000Z' })

    await service.forgetSource('workspace-1', 'member-1', 'google-calendar')
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('stale', '2026-08-03')], startedAt: '2026-07-31T23:59:30.000Z' })
    expect((await service.getMine('workspace-1', 'member-1')).entries).toEqual([])

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('new', '2026-08-04')], startedAt: '2026-08-01T00:00:30.000Z' })
    expect((await service.getMine('workspace-1', 'member-1')).entries.map((entry) => entry.id)).toEqual(['new'])
  })

  test('writes nothing when a read finds a never-connected calendar', async () => {
    const service = createService()

    await service.forgetSource('workspace-1', 'member-1', 'google-calendar', { notConnectedSince: '2026-08-01T00:00:10.000Z' })

    expect((await service.getMine('workspace-1', 'member-1')).revision).toBe(0)
  })

  test('keeps a calendar that a read started after the disconnect was seen has stored again', async () => {
    const service = createService()
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('new', '2026-08-04')], startedAt: '2026-08-01T00:00:30.000Z' })

    await service.forgetSource('workspace-1', 'member-1', 'google-calendar', { notConnectedSince: '2026-08-01T00:00:10.000Z' })

    expect((await service.getMine('workspace-1', 'member-1')).entries.map((entry) => entry.id)).toEqual(['new'])
  })

  test('keeps the fence of a disconnect fixed when it retries after a newer read stored the calendar', async () => {
    let clock = Date.parse('2026-08-01T00:00:00.000Z')
    const repository = new InMemoryMemberTimeOffRepository()
    const service = new MemberTimeOffService(repository, { now: () => new Date(clock) })
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('old', '2026-08-03')], startedAt: '2026-07-31T23:59:00.000Z' })
    const save = repository.save.bind(repository)
    let raced = false
    spyOn(repository, 'save').mockImplementation(async (record, expectedRevision) => {
      if (!raced) {
        raced = true
        // A read of the new connection, started after the disconnect, lands first; the clock moves on.
        await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [allDay('new', '2026-08-04')], startedAt: '2026-08-01T00:00:01.000Z' })
        clock += 5_000
      }
      return save(record, expectedRevision)
    })

    await service.forgetSource('workspace-1', 'member-1', 'google-calendar')

    expect((await service.getMine('workspace-1', 'member-1')).entries.map((entry) => entry.id)).toEqual(['new'])
  })
})

describe('DynamoDbMemberTimeOffRepository', () => {
  test('writes with a revision condition and maps a lost race to a conflict', async () => {
    const commands: Array<{ input: unknown }> = []
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }))
    spyOn(documentClient, 'send').mockImplementation(async (command: { input: unknown }) => {
      commands.push(command)
      if (commands.length === 2) throw Object.assign(new Error('conflict'), { name: 'ConditionalCheckFailedException' })
      return {}
    })
    const repository = new DynamoDbMemberTimeOffRepository('capacity', documentClient)
    const record = { workspaceId: 'workspace-1', memberId: 'member-1', entries: [], excludedIds: [], connections: [], revision: 1 }

    await repository.save(record, 0)
    await expect(repository.save({ ...record, revision: 2 }, 1)).rejects.toMatchObject({ status: 409 })

    expect(commands[0]?.input).toMatchObject({ ConditionExpression: 'attribute_not_exists(recordKey)', Item: { recordKey: 'TIME_OFF#MEMBER#member-1' } })
    expect(commands[1]?.input).toMatchObject({ ConditionExpression: 'revision = :expectedRevision', ExpressionAttributeValues: { ':expectedRevision': 1 } })
  })

  test('keeps the place among never-read members apart from the member records', async () => {
    const commands: Array<{ input: unknown }> = []
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }))
    spyOn(documentClient, 'send').mockImplementation(async (command: { input: unknown }) => {
      commands.push(command)
      return commands.length === 2 ? { Item: { workspaceId: 'workspace-1', recordKey: 'TIME_OFF#UNREAD_CURSOR', memberId: 'member-3' } } : {}
    })
    const repository = new DynamoDbMemberTimeOffRepository('capacity', documentClient)

    await repository.saveUnreadCursor('workspace-1', 'member-3')

    expect(await repository.getUnreadCursor('workspace-1')).toBe('member-3')
    expect(commands[0]?.input).toMatchObject({ Item: { workspaceId: 'workspace-1', recordKey: 'TIME_OFF#UNREAD_CURSOR', memberId: 'member-3' } })
    expect(commands[1]?.input).toMatchObject({ Key: { workspaceId: 'workspace-1', recordKey: 'TIME_OFF#UNREAD_CURSOR' }, ConsistentRead: true })
  })

  test('refuses a stored record with a malformed event instead of dropping it', async () => {
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }))
    const send = spyOn(documentClient, 'send')
    send.mockImplementation(async () => ({
      Item: { revision: 1, entries: [{ id: 'a', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: 'bad', toDate: 'bad' } }], excludedIds: [], connections: [] },
    }))

    await expect(new DynamoDbMemberTimeOffRepository('capacity', documentClient).get('workspace-1', 'member-1'))
      .rejects.toMatchObject({ status: 500, code: 'CalendarTimeOffCorrupt' })
    send.mockImplementation(async () => ({
      Item: { revision: 1, entries: [{ id: 'a', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-02-31', toDate: '2026-02-31' } }], excludedIds: [], connections: [] },
    }))
    await expect(new DynamoDbMemberTimeOffRepository('capacity', documentClient).get('workspace-1', 'member-1'))
      .rejects.toMatchObject({ status: 500, code: 'CalendarTimeOffCorrupt' })
  })

  test('refuses stored fences that would silently drop every read', async () => {
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }))
    const send = spyOn(documentClient, 'send')
    const repository = new DynamoDbMemberTimeOffRepository('capacity', documentClient)
    // Times are compared as strings, so only the form toISOString writes is accepted.
    for (const fence of [
      { forgottenAt: { 'google-calendar': 'zzz' } },
      { forgottenAt: { 'google-calendar': '2026-08-01T00:00:00Z' } },
      { forgottenGeneration: { 'google-calendar': -1 } },
      { forgottenGeneration: { 'google-calendar': '3' } },
      { connections: [{ source: 'google-calendar', status: 'connected', readStartedAt: 'later' }] },
      { connections: [{ source: 'google-calendar', status: 'connected', generation: 1.5 }] },
    ]) {
      send.mockImplementation(async () => ({ Item: { revision: 1, entries: [], excludedIds: [], connections: [], ...fence } }))
      await expect(repository.get('workspace-1', 'member-1')).rejects.toMatchObject({ status: 500, code: 'CalendarTimeOffCorrupt' })
    }
    send.mockImplementation(async () => ({
      Item: { revision: 1, entries: [], excludedIds: [], connections: [], forgottenAt: { 'outlook-calendar': '2026-08-01T00:00:00.000Z' }, forgottenGeneration: { 'google-calendar': 3 } },
    }))
    expect(await repository.get('workspace-1', 'member-1')).toMatchObject({ forgottenAt: { 'outlook-calendar': '2026-08-01T00:00:00.000Z' }, forgottenGeneration: { 'google-calendar': 3 } })
  })
})

describe('MemberTimeOffService.forgetGeneration', () => {
  const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-04', toDate: '2026-08-04' } })

  test('drops the forgotten account\'s events and every later read of it, and keeps a newer account\'s', async () => {
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository())
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-01T00:00:00.000Z', generation: 2 })

    await service.forgetGeneration('workspace-1', 'member-1', 'google-calendar', 2)
    expect((await service.getMine('workspace-1', 'member-1')).entries).toEqual([])
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-08-02T00:00:00.000Z', generation: 2 })
    expect((await service.getMine('workspace-1', 'member-1')).entries).toEqual([])

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('new')], startedAt: '2026-08-01T00:00:00.000Z', generation: 4 })
    // A fence for an older generation, arriving late, leaves the newer account alone.
    await service.forgetGeneration('workspace-1', 'member-1', 'google-calendar', 3)
    expect((await service.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['new'])
  })

  test('writes nothing for a member who never connected the calendar and has nothing stored for it', async () => {
    const repository = new InMemoryMemberTimeOffRepository()
    const service = new MemberTimeOffService(repository)

    expect(await service.planForgetGeneration('workspace-1', 'member-1', 'google-calendar', 0)).toBeUndefined()
    await service.forgetGeneration('workspace-1', 'member-1', 'google-calendar', 0)
    expect(await repository.list('workspace-1')).toEqual([])

    // A calendar stored without a generation is still dropped.
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('stored')], startedAt: '2026-08-01T00:00:00.000Z' })
    await service.forgetGeneration('workspace-1', 'member-1', 'google-calendar', 0)
    expect((await service.getMine('workspace-1', 'member-1')).entries).toEqual([])
  })

  test('keeps the account\'s generation and events through a failed read that knew no account', async () => {
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository())
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'connected', entries: [entry('kept')], startedAt: '2026-08-01T00:00:00.000Z', generation: 3 })

    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'failed', entries: [], startedAt: '2026-08-01T01:00:00.000Z' })
    await service.replaceSource('workspace-1', 'member-1', 'google-calendar', { status: 'failed', entries: [], startedAt: '2026-08-01T02:00:00.000Z', generation: 3 })

    expect((await service.getMine('workspace-1', 'member-1')).entries.map((item) => item.id)).toEqual(['kept'])
  })
})
