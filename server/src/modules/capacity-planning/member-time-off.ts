import { GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type {
  CalendarConnectionStatus,
  CalendarTimeOffConnection,
  CalendarTimeOffDetection,
  CalendarTimeOffEntry,
  CalendarTimeOffSource,
  CalendarTimeOffSpan,
  MyCalendarTimeOff,
  SetCalendarTimeOffExclusionInput,
} from '@mukuroji/contracts'
import { CALENDAR_TIME_OFF_KEYWORDS, CALENDAR_TIME_OFF_SOURCES, isCalendarTimeOffSource } from '@mukuroji/contracts'
import { CapacityPlanningError, type MemberTimeOffReader } from './capacity-planning'

const RECORD_PREFIX = 'TIME_OFF#MEMBER#'
/** Sort key of the Workspace's place among never-read members, outside the member records' prefix. */
const UNREAD_CURSOR_KEY = 'TIME_OFF#UNREAD_CURSOR'
/**
 * Most events kept per member. A read window of a few months stays far below it, and even 300
 * events with the longest titles keep the item under DynamoDB's 400 KB limit.
 */
const MAX_ENTRIES = 300
/** Longest title kept; longer titles are cut. */
const MAX_TITLE_LENGTH = 256
/** Times a read retries a write that lost a revision race. */
const MAX_WRITE_ATTEMPTS = 3
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u

/** Connection state stored for one calendar of one member. */
export type StoredCalendarConnection = {
  /** Calendar provider. */
  source: CalendarTimeOffSource
  /** Connection state at the last read. */
  status: Exclude<CalendarConnectionStatus, 'not-connected'>
  /** Last successful read in ISO 8601. */
  readAt?: string
  /** When the read that wrote this state started, in ISO 8601; an older read cannot replace it. */
  readStartedAt?: string
  /** Account the events were read from. */
  accountName?: string
  /**
   * Generation of the connection the read used, for calendars connected per member (Google
   * Calendar); a read of an older generation cannot replace it.
   */
  generation?: number
}

/** An event read as time off, as stored; exclusion is kept apart so a new read keeps it. */
export type StoredCalendarTimeOffEntry = Omit<CalendarTimeOffEntry, 'excluded'>

/** One member's calendar time off, stored once per Workspace member. */
export type MemberTimeOffRecord = {
  /** Owning Workspace. */
  workspaceId: string
  /** Workspace member. */
  memberId: string
  /** Events read as time off from every calendar. */
  entries: StoredCalendarTimeOffEntry[]
  /** Identifiers of the events the member excluded. */
  excludedIds: string[]
  /** Connection state of each calendar that was read. */
  connections: StoredCalendarConnection[]
  /**
   * When each calendar was last forgotten, in ISO 8601. A read that started before it is dropped,
   * so a read in flight at a disconnect cannot store the calendar again.
   */
  forgottenAt?: Partial<Record<CalendarTimeOffSource, string>>
  /**
   * Highest connection generation forgotten for each calendar connected per member. A read of that
   * generation or an older one is dropped, however its timing falls against the disconnect.
   */
  forgottenGeneration?: Partial<Record<CalendarTimeOffSource, number>>
  /** Optimistic concurrency revision; zero means never saved. */
  revision: number
  /** Last update timestamp. */
  updatedAt?: string
}

/** Durable store of member calendar time off. */
export interface MemberTimeOffRepository {
  /** Reads one member's record, or an empty record. */
  get(workspaceId: string, memberId: string): Promise<MemberTimeOffRecord>
  /** Reads every member record of the Workspace. */
  list(workspaceId: string): Promise<MemberTimeOffRecord[]>
  /** Saves a record when its stored revision still equals `expectedRevision`. */
  save(record: MemberTimeOffRecord, expectedRevision: number): Promise<void>
  /** Reads the last never-read member a scheduled run of the Workspace reached, if any. */
  getUnreadCursor(workspaceId: string): Promise<string | undefined>
  /** Remembers the last never-read member a scheduled run of the Workspace reached. */
  saveUnreadCursor(workspaceId: string, memberId: string): Promise<void>
}

/** A write of one member's time-off record, saved only over the revision it was built from. */
export type MemberTimeOffWrite = {
  /** Next record; its `revision` is the one stored with it. */
  record: MemberTimeOffRecord
  /** Revision of the stored record the write was built from; zero means none is stored. */
  expectedRevision: number
}

/** What one calendar read returned for a member. */
export type CalendarTimeOffReadResult = {
  /** Connection state after the read. */
  status: StoredCalendarConnection['status']
  /** Account the events were read from. */
  accountName?: string
  /** Events read as time off; ignored unless the read succeeded. */
  entries: StoredCalendarTimeOffEntry[]
  /**
   * When the read started, in ISO 8601. A read that started before the stored one is dropped, so a
   * slow scheduled read cannot overwrite a newer on-demand read of the same calendar.
   */
  startedAt?: string
  /**
   * Generation of the connection the read used, for calendars connected per member (Google
   * Calendar). A read of a forgotten generation, or of one older than the stored read's, is dropped;
   * a read of a newer generation replaces what an older one stored even when it fails.
   */
  generation?: number
}

/**
 * Decides whether a calendar event is time off: an out-of-office status, or a title that holds
 * one of the {@link CALENDAR_TIME_OFF_KEYWORDS}.
 *
 * @param event - The event's title and whether the calendar marks it out of office.
 * @returns Why the event counts, or `undefined` when it does not.
 */
export function detectCalendarTimeOff(event: { title: string; outOfOffice: boolean }): CalendarTimeOffDetection | undefined {
  if (event.outOfOffice) return 'out-of-office'
  return CALENDAR_TIME_OFF_KEYWORDS.some((keyword) => event.title.includes(keyword)) ? 'keyword' : undefined
}

/** Reads, excludes, and replaces member calendar time off. */
export class MemberTimeOffService implements MemberTimeOffReader {
  /** Durable record store. */
  private readonly repository: MemberTimeOffRepository
  /** Timestamp provider. */
  private readonly now: () => Date

  /**
   * Creates the service.
   *
   * @param repository - Durable record store.
   * @param options - Optional clock.
   */
  constructor(repository: MemberTimeOffRepository, options?: { now?: () => Date }) {
    this.repository = repository
    this.now = options?.now ?? (() => new Date())
  }

  /**
   * Reads the member's own calendars and time off, titles included.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @returns Connections in fixed order and entries ordered by start.
   */
  async getMine(workspaceId: string, memberId: string): Promise<MyCalendarTimeOff> {
    return toMyCalendarTimeOff(await this.repository.get(workspaceId, memberId))
  }

  /**
   * Reads the member's own calendars and time off, together with the newest forgotten connection
   * generation of each calendar from the same read.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @returns The member's calendars and time off as {@link getMine} answers them, and the
   *   generations forgotten, such as by a disconnect, by calendar.
   */
  async getMineWithForgotten(
    workspaceId: string,
    memberId: string,
  ): Promise<{ mine: MyCalendarTimeOff, forgottenGeneration: Partial<Record<CalendarTimeOffSource, number>> }> {
    const record = await this.repository.get(workspaceId, memberId)
    return { mine: toMyCalendarTimeOff(record), forgottenGeneration: { ...record.forgottenGeneration } }
  }

  /**
   * Reads the newest connection generation of a calendar whose reads are forgotten, such as by a
   * disconnect.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member whose calendar it is.
   * @param source - Calendar connected per member, such as Google Calendar.
   * @returns The newest forgotten generation, or `undefined` when none was forgotten.
   */
  async readForgottenGeneration(workspaceId: string, memberId: string, source: CalendarTimeOffSource): Promise<number | undefined> {
    return (await this.repository.get(workspaceId, memberId)).forgottenGeneration?.[source]
  }

  /**
   * Excludes one event from time off, or includes it again.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member, who owns the event.
   * @param entryId - Event occurrence identifier.
   * @param input - New exclusion and the revision it is based on.
   * @returns The member's calendars and time off after the change.
   * @throws CapacityPlanningError 404 for an unknown event, 409 for a stale revision.
   */
  async setExclusion(
    workspaceId: string,
    memberId: string,
    entryId: string,
    input: SetCalendarTimeOffExclusionInput,
  ): Promise<MyCalendarTimeOff> {
    const record = await this.repository.get(workspaceId, memberId)
    if (!record.entries.some((entry) => entry.id === entryId)) {
      throw new CapacityPlanningError(404, 'CalendarTimeOffNotFound', 'The time off was not found.')
    }
    if (record.revision !== input.expectedRevision) {
      throw new CapacityPlanningError(409, 'CalendarTimeOffRevisionConflict', 'The time off was changed by another request.')
    }
    const excludedIds = new Set(record.excludedIds)
    if (input.excluded) excludedIds.add(entryId)
    else excludedIds.delete(entryId)
    const next: MemberTimeOffRecord = {
      ...record,
      excludedIds: [...excludedIds].sort(),
      revision: record.revision + 1,
      updatedAt: this.now().toISOString(),
    }
    await this.repository.save(next, record.revision)
    return toMyCalendarTimeOff(next)
  }

  /**
   * Replaces the time off read from one calendar. A failed read keeps the earlier events and
   * records only the new state; exclusions of events that no longer exist are dropped. A read
   * whose events would not fit beside the other calendar's is stored as a failed read, and a read
   * that started before the stored one is dropped.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member whose calendar was read.
   * @param source - Calendar that was read.
   * @param result - Connection state and events.
   * @returns The saved record.
   */
  async replaceSource(
    workspaceId: string,
    memberId: string,
    source: CalendarTimeOffSource,
    result: CalendarTimeOffReadResult,
  ): Promise<MemberTimeOffRecord> {
    const read = result.status === 'connected' ? normalizeEntries(source, result.entries) : undefined
    for (let attempt = 1; ; attempt += 1) {
      const record = await this.repository.get(workspaceId, memberId)
      const timestamp = this.now().toISOString()
      const stored = record.connections.find((connection) => connection.source === source)
      if (isStaleGeneration(result.generation, stored?.generation, record.forgottenGeneration?.[source])) return record
      // A read of a newer connection does not build on what an older connection stored: it neither
      // keeps the older account's events nor waits behind the older connection's read times.
      const previous = result.generation !== undefined && stored?.generation !== result.generation ? undefined : stored
      if (result.startedAt && previous?.readStartedAt && previous.readStartedAt > result.startedAt) return record
      const forgottenAt = record.forgottenAt?.[source]
      if (forgottenAt && (!result.startedAt || result.startedAt < forgottenAt)) return record
      const others = record.entries.filter((entry) => entry.source !== source)
      // A read that would not fit is refused as a failed read, so no stored absence is dropped.
      const entries = read && others.length + read.length <= MAX_ENTRIES ? read : undefined
      const status = read && !entries ? 'failed' : result.status
      const connection: StoredCalendarConnection = {
        source,
        status,
        ...(entries ? { readAt: timestamp } : previous?.readAt ? { readAt: previous.readAt } : {}),
        ...((result.accountName ?? previous?.accountName) ? { accountName: result.accountName ?? previous?.accountName } : {}),
        ...((result.startedAt ?? previous?.readStartedAt) ? { readStartedAt: result.startedAt ?? previous?.readStartedAt } : {}),
        // A result without a generation, such as a read that threw before it knew the account, keeps
        // the stored one, so a later read of the same account still builds on the stored events.
        ...((result.generation ?? previous?.generation) !== undefined ? { generation: result.generation ?? previous?.generation } : {}),
      }
      const nextEntries = entries
        ? [...others, ...entries]
        : previous === stored ? record.entries : others
      const ids = new Set(nextEntries.map((entry) => entry.id))
      const next: MemberTimeOffRecord = {
        ...record,
        entries: nextEntries.sort(compareEntries),
        excludedIds: record.excludedIds.filter((id) => ids.has(id)),
        connections: [...record.connections.filter((item) => item.source !== source), connection]
          .sort((left, right) => sourceOrder(left.source) - sourceOrder(right.source)),
        revision: record.revision + 1,
        updatedAt: timestamp,
      }
      try {
        await this.repository.save(next, record.revision)
        return next
      } catch (error) {
        if (!(error instanceof CapacityPlanningError && error.status === 409) || attempt >= MAX_WRITE_ATTEMPTS) throw error
      }
    }
  }

  /**
   * Forgets one calendar of a member, such as after the member disconnects it, and remembers when,
   * so that a read already in flight cannot store the calendar again.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member whose calendar is forgotten.
   * @param source - Calendar to forget.
   * @param when - `notConnectedSince`: when a read that found the calendar not connected started,
   *   in ISO 8601; nothing is written when nothing is stored. `disconnectedAt`: when the calendar was
   *   disconnected, if not now. Either way, data stored by a read that started after the time is
   *   kept, and a disconnect always records the time.
   */
  async forgetSource(
    workspaceId: string,
    memberId: string,
    source: CalendarTimeOffSource,
    when: { notConnectedSince?: string, disconnectedAt?: string } = {},
  ): Promise<void> {
    // Fixed before the first attempt: a retry after a conflict must not move the fence past a read
    // that a newer connection stored in between.
    const forgottenAt = when.notConnectedSince ?? when.disconnectedAt ?? this.now().toISOString()
    for (let attempt = 1; ; attempt += 1) {
      const record = await this.repository.get(workspaceId, memberId)
      const previous = record.connections.find((connection) => connection.source === source)
      // A read that started after the calendar was found disconnected belongs to a new connection.
      if (previous?.readStartedAt && previous.readStartedAt > forgottenAt) return
      const stored = previous !== undefined || record.entries.some((entry) => entry.source === source)
      const fenced = (record.forgottenAt?.[source] ?? '') >= forgottenAt
      // A read that found the calendar not connected only drops what is stored: the disconnect
      // already fenced reads in flight, and a member who never connected needs no write each run.
      if (!stored && (fenced || when.notConnectedSince !== undefined)) return
      const entries = record.entries.filter((entry) => entry.source !== source)
      const ids = new Set(entries.map((entry) => entry.id))
      const next: MemberTimeOffRecord = {
        ...record,
        entries,
        excludedIds: record.excludedIds.filter((id) => ids.has(id)),
        connections: record.connections.filter((connection) => connection.source !== source),
        forgottenAt: { ...record.forgottenAt, ...(fenced ? {} : { [source]: forgottenAt }) },
        revision: record.revision + 1,
        updatedAt: this.now().toISOString(),
      }
      try {
        await this.repository.save(next, record.revision)
        return
      } catch (error) {
        if (!(error instanceof CapacityPlanningError && error.status === 409) || attempt >= MAX_WRITE_ATTEMPTS) throw error
      }
    }
  }

  /**
   * Forgets the reads of one calendar's older connections, such as after the member disconnects it
   * or connects another account, and fences those connections so that a read of theirs still in
   * flight is dropped whenever it finishes. A read of a newer connection is kept.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member whose calendar is forgotten.
   * @param source - Calendar connected per member, such as Google Calendar.
   * @param generationThrough - Newest connection generation to forget; every older one is forgotten too.
   */
  async forgetGeneration(
    workspaceId: string,
    memberId: string,
    source: CalendarTimeOffSource,
    generationThrough: number,
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const write = await this.planForgetGeneration(workspaceId, memberId, source, generationThrough)
      if (!write) return
      try {
        await this.repository.save(write.record, write.expectedRevision)
        return
      } catch (error) {
        if (!(error instanceof CapacityPlanningError && error.status === 409) || attempt >= MAX_WRITE_ATTEMPTS) throw error
      }
    }
  }

  /**
   * Builds the write of {@link forgetGeneration} without saving it, so a caller can save it in the
   * same transaction as another write, such as the account that replaces the forgotten ones.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member whose calendar is forgotten.
   * @param source - Calendar connected per member, such as Google Calendar.
   * @param generationThrough - Newest connection generation to forget; every older one is forgotten too.
   * @returns The next record and the revision it must be saved over, or `undefined` when nothing
   * needs to be written.
   */
  async planForgetGeneration(
    workspaceId: string,
    memberId: string,
    source: CalendarTimeOffSource,
    generationThrough: number,
  ): Promise<MemberTimeOffWrite | undefined> {
    const record = await this.repository.get(workspaceId, memberId)
    const stored = record.connections.find((connection) => connection.source === source)
    const keepStored = stored?.generation !== undefined && stored.generation > generationThrough
    const hasStored = stored !== undefined || record.entries.some((entry) => entry.source === source)
    const fenced = (record.forgottenGeneration?.[source] ?? -1) >= generationThrough
    if (fenced && (keepStored || !hasStored)) return undefined
    // Generation zero is a member who never connected the calendar: no read of theirs can carry it,
    // so with nothing stored there is nothing to forget or fence, and no record is written.
    if (generationThrough <= 0 && !hasStored) return undefined
    const entries = keepStored ? record.entries : record.entries.filter((entry) => entry.source !== source)
    const ids = new Set(entries.map((entry) => entry.id))
    return {
      record: {
        ...record,
        entries,
        excludedIds: record.excludedIds.filter((id) => ids.has(id)),
        connections: keepStored ? record.connections : record.connections.filter((connection) => connection.source !== source),
        forgottenGeneration: { ...record.forgottenGeneration, ...(fenced ? {} : { [source]: generationThrough }) },
        revision: record.revision + 1,
        updatedAt: this.now().toISOString(),
      },
      expectedRevision: record.revision,
    }
  }

  /**
   * Lists every member's counted time off: events read as time off that the member did not
   * exclude.
   *
   * @param workspaceId - Workspace identifier.
   * @returns Spans by member identifier.
   */
  async listSpans(workspaceId: string): Promise<ReadonlyMap<string, readonly CalendarTimeOffSpan[]>> {
    const records = await this.repository.list(workspaceId)
    return new Map(records.map((record) => [record.memberId, countedSpans(record)]))
  }

  /**
   * Lists when each member's calendars were last read, so a bounded run can read the stalest first.
   *
   * @param workspaceId - Workspace identifier.
   * @returns The latest read start of each member with a calendar stored; members without one,
   * including those whose every calendar was disconnected, are absent and count as never read.
   */
  async listReadStarts(workspaceId: string): Promise<ReadonlyMap<string, string>> {
    const records = await this.repository.list(workspaceId)
    // A disconnect keeps the record for its fence but leaves no calendar, and a later read that
    // finds nothing connected writes nothing, so such a member would stay stalest in every run.
    // Every calendar of a member is read in the same turn, so the latest read is when the member
    // was last read. A calendar that cannot be read now, such as one whose OAuth client the
    // Workspace removed, keeps an old time and would otherwise hold the member at the front.
    return new Map(records.filter((record) => record.connections.length > 0).map((record) => [
      record.memberId,
      record.connections.map((connection) => connection.readStartedAt ?? '').sort().at(-1) ?? '',
    ]))
  }

  /**
   * Reads the last never-read member a scheduled run reached, so the next run starts after it.
   *
   * @param workspaceId - Workspace identifier.
   * @returns The member identifier, or `undefined` when no run has reached one.
   */
  async getUnreadCursor(workspaceId: string): Promise<string | undefined> {
    return await this.repository.getUnreadCursor(workspaceId)
  }

  /**
   * Remembers the last never-read member a scheduled run reached.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member identifier.
   */
  async saveUnreadCursor(workspaceId: string, memberId: string): Promise<void> {
    await this.repository.saveUnreadCursor(workspaceId, memberId)
  }

  /**
   * Lists one member's counted time off.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member to read.
   * @returns Spans of the events the member did not exclude.
   */
  async listMemberSpans(workspaceId: string, memberId: string): Promise<readonly CalendarTimeOffSpan[]> {
    return countedSpans(await this.repository.get(workspaceId, memberId))
  }
}

/** Keeps the spans of a record's events that were not excluded. */
function countedSpans(record: MemberTimeOffRecord): CalendarTimeOffSpan[] {
  const excluded = new Set(record.excludedIds)
  return record.entries.filter((entry) => !excluded.has(entry.id)).map((entry) => structuredClone(entry.span))
}

/**
 * Builds the member's view of their record.
 *
 * @param record - Stored record.
 * @returns Every calendar in fixed order, and the entries with their exclusion.
 */
export function toMyCalendarTimeOff(record: MemberTimeOffRecord): MyCalendarTimeOff {
  const excluded = new Set(record.excludedIds)
  return {
    connections: CALENDAR_TIME_OFF_SOURCES.map((source) => toConnection(source, record.connections)),
    entries: record.entries.map((entry) => ({ ...structuredClone(entry), excluded: excluded.has(entry.id) })),
    revision: record.revision,
  }
}

/** Describes one calendar from the stored connections. */
function toConnection(source: CalendarTimeOffSource, connections: readonly StoredCalendarConnection[]): CalendarTimeOffConnection {
  const stored = connections.find((connection) => connection.source === source)
  return {
    source,
    mode: source === 'outlook-calendar' ? 'organization' : 'member',
    status: stored?.status ?? 'not-connected',
    ...(stored?.readAt ? { readAt: stored.readAt } : {}),
    ...(stored?.accountName ? { accountName: stored.accountName } : {}),
  }
}

/** Validates read events, keeps those of the calendar, and cuts long titles. */
function normalizeEntries(source: CalendarTimeOffSource, entries: readonly StoredCalendarTimeOffEntry[]): StoredCalendarTimeOffEntry[] {
  const byId = new Map<string, StoredCalendarTimeOffEntry>()
  for (const entry of entries) {
    if (entry.source !== source || !entry.id || !isValidSpan(entry.span)) continue
    byId.set(entry.id, { ...entry, title: entry.title.slice(0, MAX_TITLE_LENGTH), span: structuredClone(entry.span) })
  }
  return [...byId.values()]
}

/** Orders entries by their start, then by identifier. */
function compareEntries(left: StoredCalendarTimeOffEntry, right: StoredCalendarTimeOffEntry): number {
  return spanStart(left.span).localeCompare(spanStart(right.span)) || left.id.localeCompare(right.id)
}

/**
 * Returns a sortable start of a span: the date of an all-day span, the instant of a timed one in
 * UTC, so events read with different offsets sort by when they start.
 *
 * @param span - All-day or timed span.
 * @returns The date, or the UTC instant as an ISO string.
 */
function spanStart(span: CalendarTimeOffSpan): string {
  return span.kind === 'all-day' ? span.fromDate : new Date(Date.parse(span.startAt)).toISOString()
}

/** Returns a calendar's position in the fixed order. */
function sourceOrder(source: CalendarTimeOffSource): number {
  return CALENDAR_TIME_OFF_SOURCES.indexOf(source)
}

/** Checks that a span has ordered, well-formed bounds. */
function isValidSpan(value: unknown): value is CalendarTimeOffSpan {
  if (!isRecord(value)) return false
  if (value.kind === 'all-day') {
    return typeof value.fromDate === 'string' && typeof value.toDate === 'string' &&
      isCalendarDate(value.fromDate) && isCalendarDate(value.toDate) && value.fromDate <= value.toDate
  }
  if (value.kind === 'timed') {
    if (typeof value.startAt !== 'string' || typeof value.endAt !== 'string') return false
    const start = Date.parse(value.startAt)
    const end = Date.parse(value.endAt)
    return Number.isFinite(start) && Number.isFinite(end) && start < end
  }
  return false
}

/**
 * Checks that a value is a `YYYY-MM-DD` date that exists in the calendar.
 *
 * @param value - Date text.
 * @returns Whether the date is well formed and real.
 */
function isCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

/** In-memory member time-off store for tests and local runs. */
export class InMemoryMemberTimeOffRepository implements MemberTimeOffRepository {
  /** Records by Workspace and member. */
  private readonly records = new Map<string, MemberTimeOffRecord>()
  /** Last never-read member reached, by Workspace. */
  private readonly unreadCursors = new Map<string, string>()

  /** Reads the last never-read member a run of the Workspace reached. */
  async getUnreadCursor(workspaceId: string): Promise<string | undefined> {
    return this.unreadCursors.get(workspaceId)
  }

  /** Remembers the last never-read member a run of the Workspace reached. */
  async saveUnreadCursor(workspaceId: string, memberId: string): Promise<void> {
    this.unreadCursors.set(workspaceId, memberId)
  }

  /** Reads one member's record, or an empty record. */
  async get(workspaceId: string, memberId: string): Promise<MemberTimeOffRecord> {
    const record = this.records.get(recordId(workspaceId, memberId))
    return record ? structuredClone(record) : emptyRecord(workspaceId, memberId)
  }

  /** Reads every member record of the Workspace. */
  async list(workspaceId: string): Promise<MemberTimeOffRecord[]> {
    return [...this.records.values()].filter((record) => record.workspaceId === workspaceId).map((record) => structuredClone(record))
  }

  /** Saves a record with a revision condition. */
  async save(record: MemberTimeOffRecord, expectedRevision: number): Promise<void> {
    this.saveNow(record, expectedRevision)
  }

  /**
   * Saves a record with a revision condition without waiting, so a store that saves it together
   * with another write can apply both with nothing in between.
   *
   * @param record - Next record.
   * @param expectedRevision - Revision the write was built from.
   * @throws CapacityPlanningError 409 `CalendarTimeOffRevisionConflict` when the stored revision differs.
   */
  saveNow(record: MemberTimeOffRecord, expectedRevision: number): void {
    const next = structuredClone(record)
    if ((this.records.get(recordId(record.workspaceId, record.memberId))?.revision ?? 0) !== expectedRevision) throw calendarTimeOffRevisionConflict()
    this.records.set(recordId(record.workspaceId, record.memberId), next)
  }
}

/** Member time-off store in the capacity planning table, one item per member. */
export class DynamoDbMemberTimeOffRepository implements MemberTimeOffRepository {
  /** Capacity planning table name. */
  private readonly tableName: string
  /** Configured DocumentClient. */
  private readonly documentClient: DynamoDBDocumentClient

  /**
   * Creates the store.
   *
   * @param tableName - Capacity planning table.
   * @param documentClient - Configured DocumentClient.
   */
  constructor(tableName: string, documentClient: DynamoDBDocumentClient) {
    this.tableName = tableName
    this.documentClient = documentClient
  }

  /** Reads one member's record, or an empty record. */
  async get(workspaceId: string, memberId: string): Promise<MemberTimeOffRecord> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: `${RECORD_PREFIX}${memberId}` },
      ConsistentRead: true,
    }))
    return response.Item ? readRecord(response.Item, workspaceId, memberId) : emptyRecord(workspaceId, memberId)
  }

  /** Reads the last never-read member a run of the Workspace reached. */
  async getUnreadCursor(workspaceId: string): Promise<string | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: UNREAD_CURSOR_KEY },
      ConsistentRead: true,
    }))
    const memberId = response.Item?.memberId
    return typeof memberId === 'string' ? memberId : undefined
  }

  /** Remembers the last never-read member a run of the Workspace reached; the last run wins. */
  async saveUnreadCursor(workspaceId: string, memberId: string): Promise<void> {
    await this.documentClient.send(new PutCommand({
      TableName: this.tableName,
      Item: { workspaceId, recordKey: UNREAD_CURSOR_KEY, memberId, updatedAt: new Date().toISOString() },
    }))
  }

  /** Reads every member record of the Workspace, following pagination. */
  async list(workspaceId: string): Promise<MemberTimeOffRecord[]> {
    const records: MemberTimeOffRecord[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': RECORD_PREFIX },
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of response.Items ?? []) {
        const recordKey = item.recordKey
        if (typeof recordKey !== 'string' || !recordKey.startsWith(RECORD_PREFIX)) continue
        records.push(readRecord(item, workspaceId, recordKey.slice(RECORD_PREFIX.length)))
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)
    return records
  }

  /** Saves a record with a revision condition. */
  async save(record: MemberTimeOffRecord, expectedRevision: number): Promise<void> {
    try {
      await this.documentClient.send(new PutCommand(memberTimeOffPut(this.tableName, { record, expectedRevision })))
    } catch (error) {
      if (isRecord(error) && error.name === 'ConditionalCheckFailedException') throw calendarTimeOffRevisionConflict()
      throw error
    }
  }
}

/**
 * Builds the conditional put of a member's time-off record, for this store or for a transaction
 * that saves it with another item of the same table.
 *
 * @param tableName - Capacity planning table.
 * @param write - Record and the revision it must be saved over.
 * @returns The put input.
 */
export function memberTimeOffPut(tableName: string, write: MemberTimeOffWrite) {
  return {
    TableName: tableName,
    Item: { ...write.record, recordKey: `${RECORD_PREFIX}${write.record.memberId}` },
    ...(write.expectedRevision === 0
      ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
      : {
          ConditionExpression: 'revision = :expectedRevision',
          ExpressionAttributeValues: { ':expectedRevision': write.expectedRevision },
        }),
  }
}

/** Builds the record of a member with no time off read yet. */
function emptyRecord(workspaceId: string, memberId: string): MemberTimeOffRecord {
  return { workspaceId, memberId, entries: [], excludedIds: [], connections: [], revision: 0 }
}

/** Returns the in-memory key of a member record. */
function recordId(workspaceId: string, memberId: string): string {
  return `${workspaceId}\u0000${memberId}`
}

/**
 * Returns the error of a lost revision race on a member's time-off record.
 *
 * @returns A 409 capacity-planning error with code `CalendarTimeOffRevisionConflict`.
 */
export function calendarTimeOffRevisionConflict(): CapacityPlanningError {
  return new CapacityPlanningError(409, 'CalendarTimeOffRevisionConflict', 'The time off was changed by another request.')
}

/**
 * Decides whether a read belongs to a connection that was forgotten or replaced.
 *
 * @param generation - Generation of the connection the read used, if the calendar has generations.
 * @param storedGeneration - Generation of the read stored now, if any.
 * @param forgottenGeneration - Newest generation forgotten, if any.
 * @returns Whether the read must be dropped.
 */
function isStaleGeneration(generation: number | undefined, storedGeneration: number | undefined, forgottenGeneration: number | undefined): boolean {
  if (generation === undefined) return false
  return (forgottenGeneration !== undefined && generation <= forgottenGeneration) ||
    (storedGeneration !== undefined && generation < storedGeneration)
}

/**
 * Reads a stored item, refusing it when any part is malformed so that no absence is dropped silently.
 *
 * @param item - DynamoDB item.
 * @param workspaceId - Workspace of the partition.
 * @param memberId - Member of the record key.
 * @returns The record.
 * @throws CapacityPlanningError 500 `CalendarTimeOffCorrupt` when any field is malformed.
 */
function readRecord(item: Record<string, unknown>, workspaceId: string, memberId: string): MemberTimeOffRecord {
  const { revision, entries, connections, excludedIds, forgottenAt, forgottenGeneration, updatedAt } = item
  if (
    (forgottenAt !== undefined && !isForgottenAt(forgottenAt)) ||
    (forgottenGeneration !== undefined && !isForgottenGeneration(forgottenGeneration)) ||
    typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
    !Array.isArray(entries) || !entries.every(isStoredEntry) ||
    !Array.isArray(connections) || !connections.every(isStoredConnection) ||
    !Array.isArray(excludedIds) || !excludedIds.every((id) => typeof id === 'string') ||
    (updatedAt !== undefined && typeof updatedAt !== 'string')
  ) {
    throw new CapacityPlanningError(500, 'CalendarTimeOffCorrupt', 'Stored time off is invalid.')
  }
  return {
    workspaceId,
    memberId,
    entries,
    excludedIds,
    connections,
    ...(forgottenAt === undefined ? {} : { forgottenAt }),
    ...(forgottenGeneration === undefined ? {} : { forgottenGeneration }),
    revision,
    ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
  }
}

/** Checks a stored entry. */
function isStoredEntry(value: unknown): value is StoredCalendarTimeOffEntry {
  return isRecord(value) &&
    typeof value.id === 'string' &&
    isCalendarTimeOffSource(value.source) &&
    typeof value.title === 'string' &&
    (value.detectedBy === 'out-of-office' || value.detectedBy === 'keyword') &&
    isValidSpan(value.span)
}

/** Checks a stored connection. */
function isStoredConnection(value: unknown): value is StoredCalendarConnection {
  return isRecord(value) &&
    isCalendarTimeOffSource(value.source) &&
    (value.status === 'connected' || value.status === 'needs-reauth' || value.status === 'failed') &&
    (value.readAt === undefined || typeof value.readAt === 'string') &&
    (value.readStartedAt === undefined || isUtcInstant(value.readStartedAt)) &&
    (value.accountName === undefined || typeof value.accountName === 'string') &&
    (value.generation === undefined || isGeneration(value.generation))
}

/**
 * Checks the stored forget times: canonical UTC instants keyed by calendar. They are compared as
 * strings, so any other form would make every read look older and drop it silently.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isForgottenAt(value: unknown): value is Partial<Record<CalendarTimeOffSource, string>> {
  return isRecord(value) && Object.entries(value).every(([source, at]) => isCalendarTimeOffSource(source) && isUtcInstant(at))
}

/**
 * Checks the stored forgotten generations keyed by calendar.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isForgottenGeneration(value: unknown): value is Partial<Record<CalendarTimeOffSource, number>> {
  return isRecord(value) && Object.entries(value).every(([source, generation]) => isCalendarTimeOffSource(source) && isGeneration(generation))
}

/**
 * Checks a connection generation: a non-negative safe integer.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Checks an instant in the form `Date.prototype.toISOString` writes, the only form whose string
 * order is time order.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isUtcInstant(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

/** Checks for a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
