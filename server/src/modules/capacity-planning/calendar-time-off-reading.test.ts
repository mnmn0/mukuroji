import { describe, expect, spyOn, test } from 'bun:test'
import {
  calendarReadWindow,
  calendarTimeOffEntryId,
  CalendarTimeOffRefresher,
  mapGoogleCalendarEvent,
  mapOutlookCalendarEvent,
  type CalendarTimeOffSourceReader,
} from './calendar-time-off-reading'
import { InMemoryMemberTimeOffRepository, MemberTimeOffService } from './member-time-off'

describe('calendarReadWindow', () => {
  test('covers five weeks back and seventeen weeks ahead at UTC day bounds', () => {
    const window = calendarReadWindow(new Date('2026-08-10T15:30:00.000Z'))
    expect(window.from.toISOString()).toBe('2026-07-06T00:00:00.000Z')
    expect(window.to.toISOString()).toBe('2026-12-08T00:00:00.000Z')
  })
})

describe('mapGoogleCalendarEvent', () => {
  test('reads all-day out-of-office events with an exclusive end date', () => {
    expect(mapGoogleCalendarEvent({
      id: 'g1', status: 'confirmed', summary: '不在', eventType: 'outOfOffice',
      start: { date: '2026-08-03' }, end: { date: '2026-08-05' },
    })).toEqual({
      id: calendarTimeOffEntryId('google-calendar', 'g1'), source: 'google-calendar', title: '不在', detectedBy: 'out-of-office',
      span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-04' },
    })
  })

  test('reads timed events by keyword and skips ordinary, cancelled, and malformed events', () => {
    expect(mapGoogleCalendarEvent({
      id: 'g2', summary: '午後 有休', start: { dateTime: '2026-08-03T13:00:00+09:00' }, end: { dateTime: '2026-08-03T18:00:00+09:00' },
    })?.span).toEqual({ kind: 'timed', startAt: '2026-08-03T04:00:00.000Z', endAt: '2026-08-03T09:00:00.000Z' })
    expect(mapGoogleCalendarEvent({ id: 'g3', summary: '定例', start: { date: '2026-08-03' }, end: { date: '2026-08-04' } })).toBeUndefined()
    expect(mapGoogleCalendarEvent({ id: 'g4', status: 'cancelled', summary: '休暇', start: { date: '2026-08-03' }, end: { date: '2026-08-04' } })).toBeUndefined()
    expect(mapGoogleCalendarEvent({ id: 'g5', summary: '休暇', start: { date: '2026-08-03' }, end: { date: '2026-08-03' } })).toBeUndefined()
    expect(mapGoogleCalendarEvent({ summary: '休暇', start: { date: '2026-08-03' }, end: { date: '2026-08-04' } })).toBeUndefined()
  })
})

describe('mapOutlookCalendarEvent', () => {
  test('reads all-day and timed events returned in UTC', () => {
    expect(mapOutlookCalendarEvent({
      id: 'AAMk/+=', subject: '夏季休暇', showAs: 'busy', isAllDay: true,
      start: { dateTime: '2026-08-10T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-08-15T00:00:00.0000000', timeZone: 'UTC' },
    })).toMatchObject({ id: calendarTimeOffEntryId('outlook-calendar', 'AAMk/+='), detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-10', toDate: '2026-08-14' } })
    // 3 August in Tokyo starts at 15:00 UTC on 2 August; 3 August in New York starts at 04:00 UTC.
    expect(mapOutlookCalendarEvent({
      id: 'tokyo', subject: '休暇', isAllDay: true,
      start: { dateTime: '2026-08-02T15:00:00.0000000' }, end: { dateTime: '2026-08-03T15:00:00.0000000' },
    })?.span).toEqual({ kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' })
    expect(mapOutlookCalendarEvent({
      id: 'new-york', subject: '休暇', isAllDay: true,
      start: { dateTime: '2026-08-03T04:00:00.0000000' }, end: { dateTime: '2026-08-05T04:00:00.0000000' },
    })?.span).toEqual({ kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-04' })
    expect(mapOutlookCalendarEvent({
      id: 'o2', subject: '通院', showAs: 'oof', isAllDay: false,
      start: { dateTime: '2026-08-03T01:00:00.0000000' }, end: { dateTime: '2026-08-03T03:30:00.0000000' },
    })?.span).toEqual({ kind: 'timed', startAt: '2026-08-03T01:00:00.000Z', endAt: '2026-08-03T03:30:00.000Z' })
  })

  test('reads the dates of an all-day event in the time zone it was created in', () => {
    // 3 August in Tonga (UTC+13) starts at 11:00 UTC on 2 August, which rounding alone reads as 2 August.
    const tonga = { subject: '休暇', isAllDay: true, start: { dateTime: '2026-08-02T11:00:00.0000000' }, end: { dateTime: '2026-08-03T11:00:00.0000000' } }
    expect(mapOutlookCalendarEvent({ ...tonga, id: 'tonga', originalStartTimeZone: 'Tonga Standard Time' })?.span)
      .toEqual({ kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' })
    expect(mapOutlookCalendarEvent({ ...tonga, id: 'tonga-iana', originalStartTimeZone: 'Pacific/Tongatapu' })?.span)
      .toEqual({ kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' })
    // A zone the runtime does not know falls back to rounding.
    expect(mapOutlookCalendarEvent({ ...tonga, id: 'tonga-unknown', originalStartTimeZone: 'Nowhere Standard Time' })?.span)
      .toEqual({ kind: 'all-day', fromDate: '2026-08-02', toDate: '2026-08-02' })
    expect(mapOutlookCalendarEvent({
      id: 'tokyo-windows', subject: '休暇', isAllDay: true, originalStartTimeZone: 'Tokyo Standard Time',
      start: { dateTime: '2026-08-02T15:00:00.0000000' }, end: { dateTime: '2026-08-03T15:00:00.0000000' },
    })?.span).toEqual({ kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' })
  })

  test('skips cancelled, ordinary, and malformed events', () => {
    const base = { subject: '休暇', isAllDay: false, start: { dateTime: '2026-08-03T01:00:00' }, end: { dateTime: '2026-08-03T02:00:00' } }
    expect(mapOutlookCalendarEvent({ ...base, id: 'o3', isCancelled: true })).toBeUndefined()
    expect(mapOutlookCalendarEvent({ ...base, id: 'o4', subject: '定例', showAs: 'busy' })).toBeUndefined()
    expect(mapOutlookCalendarEvent({ ...base, id: 'o5', start: { dateTime: '2026-08-03T01:00:00Z' } })).toBeUndefined()
  })

  test('gives the same event the same identifier and different calendars different ones', () => {
    expect(calendarTimeOffEntryId('outlook-calendar', 'x')).toBe(calendarTimeOffEntryId('outlook-calendar', 'x'))
    expect(calendarTimeOffEntryId('outlook-calendar', 'x')).not.toBe(calendarTimeOffEntryId('google-calendar', 'x'))
    expect(calendarTimeOffEntryId('outlook-calendar', 'x')).toMatch(/^[0-9a-f]{32}$/u)
  })
})

describe('CalendarTimeOffRefresher', () => {
  test('takes never-read and stalest members in turn and leaves the rest when it must stop', async () => {
    let clock = Date.parse('2026-08-01T00:00:00.000Z')
    const now = () => new Date(clock)
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const read: string[] = []
    const reader: CalendarTimeOffSourceReader = {
      source: 'outlook-calendar',
      read: async (_workspaceId, member) => {
        read.push(member.memberId)
        clock += 1_000
        return { status: 'connected', entries: [] }
      },
    }
    const refresher = new CalendarTimeOffRefresher([reader], service, { now })
    await refresher.refreshMember('workspace-1', { memberId: 'b', email: 'b@example.com' })
    read.length = 0

    const result = await refresher.refreshMembers('workspace-1', [
      { memberId: 'b', email: 'b@example.com' },
      { memberId: 'a', email: 'a@example.com' },
      { memberId: 'c', email: 'c@example.com' },
    ], { deadline: clock + 1_500 })

    expect(read).toEqual(['a', 'b'])
    expect(result).toEqual({ read: 2, failed: 0, deferred: 1 })
  })

  test('starts each run after the last never-read member the previous run reached', async () => {
    let clock = Date.parse('2026-08-01T00:00:00.000Z')
    const now = () => new Date(clock)
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const read: string[] = []
    const reader: CalendarTimeOffSourceReader = {
      source: 'google-calendar',
      read: async (_workspaceId, member) => {
        read.push(member.memberId)
        clock += 1_000
        // c connected, but its first read was never stored; a has no calendar.
        return member.memberId === 'a' ? 'not-connected' : { status: 'connected', entries: [] }
      },
    }
    const members = [{ memberId: 'a', email: 'a@example.com' }, { memberId: 'b', email: 'b@example.com' }, { memberId: 'c', email: 'c@example.com' }]
    await new CalendarTimeOffRefresher([reader], service, { now }).refreshMember('workspace-1', members[1] ?? { memberId: 'b', email: 'b@example.com' })
    read.length = 0

    await new CalendarTimeOffRefresher([reader], service, { now }).refreshMembers('workspace-1', members, { deadline: clock + 1_500 })
    await new CalendarTimeOffRefresher([reader], service, { now }).refreshMembers('workspace-1', members, { deadline: clock + 1_500 })

    expect(read).toEqual(['a', 'b', 'c', 'b'])
  })

  test('reads from the first never-read member when the saved place cannot be read, and fails after the run either way', async () => {
    const repository = new InMemoryMemberTimeOffRepository()
    const service = new MemberTimeOffService(repository)
    const read: string[] = []
    const reader: CalendarTimeOffSourceReader = {
      source: 'google-calendar',
      read: async (_workspaceId, member) => {
        read.push(member.memberId)
        return 'not-connected'
      },
    }
    const members = [{ memberId: 'a', email: 'a@example.com' }, { memberId: 'b', email: 'b@example.com' }]
    await repository.saveUnreadCursor('workspace-1', 'a')
    spyOn(repository, 'getUnreadCursor').mockRejectedValue(new Error('unavailable'))
    const saves = spyOn(repository, 'saveUnreadCursor')
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await expect(new CalendarTimeOffRefresher([reader], service).refreshMembers('workspace-1', members)).rejects.toThrow('unavailable')
      expect(read).toEqual(['a', 'b'])
      // Where the run stopped is still saved for the next run.
      expect(saves).toHaveBeenCalledWith('workspace-1', 'b')

      saves.mockRejectedValue(new Error('cursor unavailable'))
      read.length = 0
      await expect(new CalendarTimeOffRefresher([reader], service).refreshMembers('workspace-1', members)).rejects.toThrow('cursor unavailable')
      // Every member was still read before the run failed.
      expect(read).toEqual(['a', 'b'])
    } finally {
      warn.mockRestore()
    }
  })

  test('keeps reading connected members when many members have no calendar', async () => {
    let clock = Date.parse('2026-08-01T00:00:00.000Z')
    const now = () => new Date(clock)
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const read: string[] = []
    const reader: CalendarTimeOffSourceReader = {
      source: 'google-calendar',
      read: async (_workspaceId, member) => {
        read.push(member.memberId)
        clock += 1_000
        return member.memberId.startsWith('connected') ? { status: 'connected', entries: [] } : 'not-connected'
      },
    }
    const refresher = new CalendarTimeOffRefresher([reader], service, { now })
    const connected = ['connected-1', 'connected-2'].map((memberId) => ({ memberId, email: `${memberId}@example.com` }))
    for (const member of connected) await refresher.refreshMember('workspace-1', member)
    const unconnected = Array.from({ length: 5 }, (_, index) => ({ memberId: `none-${index}`, email: `none-${index}@example.com` }))

    // Each run has time for two members; the members without a calendar never get a record.
    read.length = 0
    await refresher.refreshMembers('workspace-1', [...unconnected, ...connected], { deadline: clock + 1_500 })
    await refresher.refreshMembers('workspace-1', [...unconnected, ...connected], { deadline: clock + 1_500 })

    expect(read.filter((memberId) => memberId.startsWith('connected'))).toEqual(['connected-1', 'connected-2'])
  })

  test('does not keep members whose calendars were disconnected ahead of connected members', async () => {
    let clock = Date.parse('2026-08-01T00:00:00.000Z')
    const now = () => new Date(clock)
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const read: string[] = []
    const reader: CalendarTimeOffSourceReader = {
      source: 'google-calendar',
      read: async (_workspaceId, member) => {
        read.push(member.memberId)
        clock += 1_000
        return member.memberId.startsWith('connected') ? { status: 'connected', entries: [] } : 'not-connected'
      },
    }
    const refresher = new CalendarTimeOffRefresher([reader], service, { now })
    const members = ['gone-1', 'gone-2', 'connected-1', 'connected-2'].map((memberId) => ({ memberId, email: `${memberId}@example.com` }))
    // The disconnected members keep a record with no calendar in it.
    for (const member of members.slice(0, 2)) {
      await service.replaceSource('workspace-1', member.memberId, 'google-calendar', { status: 'connected', entries: [], startedAt: now().toISOString() })
      clock += 1_000
      await service.forgetSource('workspace-1', member.memberId, 'google-calendar')
    }
    for (const member of members.slice(2)) await refresher.refreshMember('workspace-1', member)

    // Each run has time for two members.
    read.length = 0
    await refresher.refreshMembers('workspace-1', members, { deadline: clock + 1_500 })
    await refresher.refreshMembers('workspace-1', members, { deadline: clock + 1_500 })

    expect(read.filter((memberId) => memberId.startsWith('connected'))).toEqual(['connected-1', 'connected-2'])
  })

  test('does not keep members with a calendar that cannot be read now ahead of the others', async () => {
    let clock = Date.parse('2026-08-01T00:00:00.000Z')
    const now = () => new Date(clock)
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const read: string[] = []
    const tick = () => { clock += 1_000 }
    // The Workspace removed its Outlook client: Outlook reads are unknown and write nothing.
    const outlook: CalendarTimeOffSourceReader = { source: 'outlook-calendar', read: async () => undefined }
    const google: CalendarTimeOffSourceReader = {
      source: 'google-calendar',
      read: async (_workspaceId, member) => {
        read.push(member.memberId)
        tick()
        return { status: 'connected', entries: [] }
      },
    }
    const refresher = new CalendarTimeOffRefresher([outlook, google], service, { now })
    const members = ['both-1', 'both-2', 'google-1', 'google-2'].map((memberId) => ({ memberId, email: `${memberId}@example.com` }))
    // Members who also used Outlook keep its old read time.
    for (const member of members.slice(0, 2)) {
      await service.replaceSource('workspace-1', member.memberId, 'outlook-calendar', { status: 'connected', entries: [], startedAt: '2026-07-01T00:00:00.000Z' })
    }
    for (const member of members) await refresher.refreshMember('workspace-1', member)

    // Each run has time for two members.
    read.length = 0
    await refresher.refreshMembers('workspace-1', members, { deadline: clock + 1_500 })
    await refresher.refreshMembers('workspace-1', members, { deadline: clock + 1_500 })

    expect(read).toEqual(['both-1', 'both-2', 'google-1', 'google-2'])
  })

  test('reads only the named calendars when asked', async () => {
    const now = () => new Date('2026-08-01T00:00:00.000Z')
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const read: string[] = []
    const reader = (source: CalendarTimeOffSourceReader['source']): CalendarTimeOffSourceReader => ({
      source,
      read: async () => {
        read.push(source)
        return { status: 'connected', entries: [] }
      },
    })
    const refresher = new CalendarTimeOffRefresher([reader('outlook-calendar'), reader('google-calendar')], service, { now })

    expect(await refresher.refreshMember('workspace-1', { memberId: 'm', email: 'm@example.com' }, { sources: ['google-calendar'] })).toEqual({ read: 1, failed: 0 })
    expect(read).toEqual(['google-calendar'])
  })

  test('drops a calendar stored by a read that overlapped its disconnect', async () => {
    const now = () => new Date('2026-08-01T00:00:00.000Z')
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    await service.replaceSource('workspace-1', 'm', 'google-calendar', {
      status: 'connected',
      entries: [{ id: 'g', source: 'google-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
    })
    const revision = (await service.getMine('workspace-1', 'm')).revision
    const refresher = new CalendarTimeOffRefresher([{ source: 'google-calendar', read: async () => 'not-connected' }], service, { now })

    expect(await refresher.refreshMember('workspace-1', { memberId: 'm', email: 'm@example.com' })).toEqual({ read: 0, failed: 0 })
    const mine = await service.getMine('workspace-1', 'm')
    expect(mine.entries).toEqual([])
    expect(mine.connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected' })
    // A member with nothing stored for the calendar is not written again.
    await refresher.refreshMember('workspace-1', { memberId: 'm', email: 'm@example.com' })
    expect((await service.getMine('workspace-1', 'm')).revision).toBe(revision + 1)
  })

  test('drops only the generations a reader saw as gone, keeping an account connected since', async () => {
    const now = () => new Date('2026-08-01T00:00:00.000Z')
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const entry = (id: string) => ({ id, source: 'google-calendar' as const, title: '休暇', detectedBy: 'keyword' as const, span: { kind: 'all-day' as const, fromDate: '2026-08-03', toDate: '2026-08-03' } })
    const refresher = new CalendarTimeOffRefresher([{ source: 'google-calendar', read: async () => ({ status: 'not-connected', generationThrough: 4 }) }], service, { now })

    // A read of the removed account is dropped.
    await service.replaceSource('workspace-1', 'm', 'google-calendar', { status: 'connected', entries: [entry('old')], startedAt: '2026-07-31T23:00:00.000Z', generation: 3 })
    await refresher.refreshMember('workspace-1', { memberId: 'm', email: 'm@example.com' })
    expect((await service.getMine('workspace-1', 'm')).entries).toEqual([])

    // A read of an account connected after the record was seen empty, stored first, stays.
    await service.replaceSource('workspace-1', 'm', 'google-calendar', { status: 'connected', entries: [entry('new')], startedAt: '2026-07-31T22:00:00.000Z', generation: 5 })
    await refresher.refreshMember('workspace-1', { memberId: 'm', email: 'm@example.com' })
    expect((await service.getMine('workspace-1', 'm')).entries.map((item) => item.id)).toEqual(['new'])
  })

  test('counts a read stored as failed because it did not fit as failed', async () => {
    const now = () => new Date('2026-08-01T00:00:00.000Z')
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const entries = Array.from({ length: 301 }, (_, index) => ({
      id: `e${index}`, source: 'outlook-calendar' as const, title: '休暇', detectedBy: 'keyword' as const,
      span: { kind: 'all-day' as const, fromDate: '2026-08-03', toDate: '2026-08-03' },
    }))
    const refresher = new CalendarTimeOffRefresher([{ source: 'outlook-calendar', read: async () => ({ status: 'connected', entries }) }], service, { now })

    expect(await refresher.refreshMember('workspace-1', { memberId: 'm', email: 'm@example.com' })).toEqual({ read: 0, failed: 1 })
  })

  test('stores each connected calendar, skips unconnected ones, and records a thrown read as failed', async () => {
    const now = () => new Date('2026-08-01T00:00:00.000Z')
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const windows: string[] = []
    const outlook: CalendarTimeOffSourceReader = {
      source: 'outlook-calendar',
      read: async (_workspaceId, member, window) => {
        windows.push(`${member.email} ${window.from.toISOString()}`)
        return {
          status: 'connected',
          accountName: member.email,
          entries: [{ id: 'a', source: 'outlook-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
        }
      },
    }
    const google: CalendarTimeOffSourceReader = {
      source: 'google-calendar',
      read: async (_workspaceId, member) => {
        if (member.memberId === 'member-2') throw new Error('boom')
        return undefined
      },
    }
    const refresher = new CalendarTimeOffRefresher([outlook, google], service, { now })

    const result = await refresher.refreshMembers('workspace-1', [
      { memberId: 'member-1', email: 'one@example.com' },
      { memberId: 'member-2', email: 'two@example.com' },
    ])

    expect(result).toEqual({ read: 2, failed: 1, deferred: 0 })
    expect(windows).toEqual(['one@example.com 2026-06-27T00:00:00.000Z', 'two@example.com 2026-06-27T00:00:00.000Z'])
    expect((await service.getMine('workspace-1', 'member-1')).connections).toEqual([
      { source: 'outlook-calendar', mode: 'organization', status: 'connected', readAt: '2026-08-01T00:00:00.000Z', accountName: 'one@example.com' },
      { source: 'google-calendar', mode: 'member', status: 'not-connected' },
    ])
    expect((await service.getMine('workspace-1', 'member-2')).connections[1]).toMatchObject({ status: 'failed' })
  })

  test('stops reading and drops a finished read when the member loses access during the run', async () => {
    const now = () => new Date('2026-08-01T00:00:00.000Z')
    const service = new MemberTimeOffService(new InMemoryMemberTimeOffRepository(), { now })
    const reads: string[] = []
    let active = true
    const reader = (source: 'outlook-calendar' | 'google-calendar') => ({
      source,
      read: async (_workspaceId: string, member: { memberId: string }) => {
        reads.push(`${source} ${member.memberId}`)
        // Access ends while the first provider answers.
        if (member.memberId === 'leaving') active = false
        return {
          status: 'connected' as const,
          entries: [{
            id: `${source}-1`, source, title: '休暇', detectedBy: 'keyword' as const,
            span: { kind: 'all-day' as const, fromDate: '2026-08-03', toDate: '2026-08-03' },
          }],
        }
      },
    })
    const refresher = new CalendarTimeOffRefresher([reader('outlook-calendar'), reader('google-calendar')], service, { now })

    const result = await refresher.refreshMembers('workspace-1', [
      { memberId: 'leaving', email: 'leaving@example.com' },
      { memberId: 'staying', email: 'staying@example.com' },
    ], { memberMayRead: async (member) => member.memberId === 'staying' || active })

    expect(reads).toEqual(['outlook-calendar leaving', 'outlook-calendar staying', 'google-calendar staying'])
    expect(result).toEqual({ read: 2, failed: 0, deferred: 0 })
    expect((await service.getMine('workspace-1', 'leaving')).entries).toEqual([])
    expect((await service.getMine('workspace-1', 'staying')).entries).toHaveLength(2)
  })
})
