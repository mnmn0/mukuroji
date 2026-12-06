/** Whether a lesson is something to change next time or something to keep doing. */
export type ProjectRetrospectiveLessonKind = 'change' | 'keep'

/** Every lesson kind in display order. */
export const PROJECT_RETROSPECTIVE_LESSON_KINDS: readonly ProjectRetrospectiveLessonKind[] = ['change', 'keep']

/** Kind of Project record a lesson cites as its evidence. */
export type ProjectRetrospectiveEvidenceKind = 'decision' | 'raid' | 'work-item'

/** Every evidence kind. */
export const PROJECT_RETROSPECTIVE_EVIDENCE_KINDS: readonly ProjectRetrospectiveEvidenceKind[] = [
  'decision',
  'raid',
  'work-item',
]

/** Where an unfinished Work Item goes when the Project closes. */
export type ProjectRetrospectiveDisposition = 'moved' | 'left-open' | 'cancelled'

/** Every disposition in display order. */
export const PROJECT_RETROSPECTIVE_DISPOSITIONS: readonly ProjectRetrospectiveDisposition[] = [
  'left-open',
  'moved',
  'cancelled',
]

/** Whether the manager has confirmed the retrospective. */
export type ProjectRetrospectiveStatus = 'draft' | 'confirmed'

/** Longest summary a later reader sees first, in code points. */
export const PROJECT_RETROSPECTIVE_SUMMARY_MAX_LENGTH = 2_000
/** Most lessons one retrospective keeps. */
export const PROJECT_RETROSPECTIVE_LESSONS_MAX = 20
/** Longest lesson text, in code points. */
export const PROJECT_RETROSPECTIVE_LESSON_TEXT_MAX_LENGTH = 1_000
/** Most records one lesson cites. */
export const PROJECT_RETROSPECTIVE_EVIDENCE_MAX = 5
/** Longest record ID a lesson or an unfinished Work Item names. */
export const PROJECT_RETROSPECTIVE_RECORD_ID_MAX_LENGTH = 128
/** Longest record title a retrospective keeps, in code points like the longest Work Item title. */
export const PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH = 256
/** Most unfinished Work Items one retrospective gives a destination. */
export const PROJECT_RETROSPECTIVE_UNFINISHED_MAX = 100

/** Control characters other than tab, line feed, and carriage return. */
// eslint-disable-next-line no-control-regex -- these control characters are what the check rejects.
const DISALLOWED_CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u

/**
 * Turns a record title into the snapshot a retrospective stores. Source titles follow their own
 * rules, so the copy drops control characters and is cut to the label limit in code points, as a
 * Work Item title is counted; a stored row then always parses.
 *
 * @param title - Title read from the cited record.
 * @returns The label to store; empty when nothing printable remains.
 */
export function toProjectRetrospectiveLabel(title: string): string {
  const characters = [...title.replace(new RegExp(DISALLOWED_CONTROL_CHARACTER.source, 'gu'), ' ').trim()]
  return characters.slice(0, PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH).join('').trim()
}

/**
 * Counts text the way the limits above are stated, so an emoji counts once like any other letter.
 *
 * @param text - Text to count.
 * @returns Number of code points.
 */
function countCodePoints(text: string): number {
  return [...text].length
}

/** Project record a lesson cites, as a client names it. */
export type ProjectRetrospectiveEvidenceRef = {
  /** Kind of record. */
  kind: ProjectRetrospectiveEvidenceKind
  /** ID of the decision, the risk log entry, or the Work Item. */
  id: string
}

/** Cited record with the title the server read when the retrospective was saved. */
export type ProjectRetrospectiveEvidence = ProjectRetrospectiveEvidenceRef & {
  /** Title of the record when the retrospective was saved. */
  label: string
}

/** One lesson as a client sends it. */
export type ProjectRetrospectiveLessonInput = {
  /** Change next time, or keep doing. */
  kind: ProjectRetrospectiveLessonKind
  /** The lesson. */
  text: string
  /** Records the lesson rests on. */
  evidence: ProjectRetrospectiveEvidenceRef[]
}

/** One stored lesson. */
export type ProjectRetrospectiveLesson = Omit<ProjectRetrospectiveLessonInput, 'evidence'> & {
  /** Records the lesson rests on, with their titles. */
  evidence: ProjectRetrospectiveEvidence[]
}

/** Destination of one unfinished Work Item as a client sends it. */
export type ProjectRetrospectiveUnfinishedInput = {
  /** Unfinished Work Item of the Project. */
  workItemId: string
  /** Where the Work Item goes. */
  disposition: ProjectRetrospectiveDisposition
  /** Project of the same Team the Work Item moves to; only `moved` names one. */
  destinationProjectId?: string
}

/** Stored destination of one unfinished Work Item. */
export type ProjectRetrospectiveUnfinished = ProjectRetrospectiveUnfinishedInput & {
  /** Title of the Work Item when the retrospective was saved. */
  title: string
}

/** Editable fields of a retrospective, as a client sends them. */
export type ProjectRetrospectiveInput = {
  /** What a reader years later should know first. */
  summary: string
  /** Lessons in the order the manager put them. */
  lessons: ProjectRetrospectiveLessonInput[]
  /** Destinations of unfinished Work Items. */
  unfinishedWorkItems: ProjectRetrospectiveUnfinishedInput[]
  /** Whether the manager confirms the retrospective with this save. */
  confirmed: boolean
}

/** Request body of the retrospective save endpoint. */
export type SaveProjectRetrospectiveRequest = {
  /** Revision read before the change; 0 when the Project had no retrospective. */
  expectedRevision: number
  /** The whole retrospective. */
  retrospective: ProjectRetrospectiveInput
}

/** Member who confirmed a retrospective, with a display snapshot. */
export type ProjectRetrospectiveConfirmer = {
  /** Workspace member key. */
  userId: string
  /** Name or email when the retrospective was confirmed. */
  displayName: string
}

/**
 * Retrospective of one Project (ADR 0130). A Project closed without one, or with one still in
 * `draft`, is shown as a precedent "not reviewed at the time".
 */
export type ProjectRetrospective = {
  /** Team that owns the Project. */
  teamId: string
  /** Project the retrospective belongs to. */
  projectId: string
  /** Draft until the manager confirms it. */
  status: ProjectRetrospectiveStatus
  /** What a reader years later should know first. */
  summary: string
  /** Lessons in the order the manager put them. */
  lessons: ProjectRetrospectiveLesson[]
  /** Destinations of unfinished Work Items. */
  unfinishedWorkItems: ProjectRetrospectiveUnfinished[]
  /** ISO timestamp of the confirmation; only a confirmed retrospective has one. */
  confirmedAt?: string
  /** Member who confirmed it; only a confirmed retrospective has one. */
  confirmedBy?: ProjectRetrospectiveConfirmer
  /** Revision, starting at 1, that guards concurrent edits. */
  revision: number
  /** ISO timestamp of the last change. */
  updatedAt: string
}

/** Retrospective actions the requesting member may take. */
export type ProjectRetrospectiveViewerCapabilities = {
  /** Whether the member may edit and confirm the retrospective, the same people who close the Project. */
  canEdit: boolean
}

/** Response of the retrospective read and save endpoints. */
export type ProjectRetrospectiveResponse = {
  /** Team that owns the Project. */
  teamId: string
  /** Project the retrospective belongs to. */
  projectId: string
  /** The retrospective, or `null` before anyone saved one. */
  retrospective: ProjectRetrospective | null
  /** What the requesting member may do. */
  viewer: ProjectRetrospectiveViewerCapabilities
}

/** Result of parsing untrusted retrospective input. */
export type ProjectRetrospectiveInputParseResult =
  | {
      /** The input is valid. */
      ok: true
      /** Normalized input. */
      value: ProjectRetrospectiveInput
    }
  | {
      /** The input is invalid. */
      ok: false
      /** Why the input is invalid. */
      message: string
    }

/**
 * Validates and normalizes untrusted retrospective input. Text is trimmed, and an unfinished
 * Work Item may appear only once.
 *
 * @param value - Untrusted `retrospective` field of a request body.
 * @returns The normalized input, or why it is invalid.
 */
export function parseProjectRetrospectiveInput(value: unknown): ProjectRetrospectiveInputParseResult {
  try {
    return { ok: true, value: readInput(value) }
  } catch (error) {
    if (error instanceof RetrospectiveParseError) return { ok: false, message: error.message }
    throw error
  }
}

/**
 * Validates a stored or received retrospective.
 *
 * @param value - Untrusted retrospective.
 * @returns The retrospective, or `null` when it is malformed.
 */
export function parseProjectRetrospective(value: unknown): ProjectRetrospective | null {
  try {
    if (!isRecord(value)) return null
    const { teamId, projectId, status, revision, updatedAt, confirmedAt, confirmedBy } = value
    if (typeof teamId !== 'string' || typeof projectId !== 'string' || !isUtcTimestamp(updatedAt)) return null
    if (status !== 'draft' && status !== 'confirmed') return null
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null
    const input = readInput({ ...value, confirmed: status === 'confirmed' })
    const lessons = readArray(value.lessons, 'lessons', PROJECT_RETROSPECTIVE_LESSONS_MAX).map((lesson, index) => ({
      ...input.lessons[index],
      evidence: readArray(isRecord(lesson) ? lesson.evidence : undefined, 'evidence', PROJECT_RETROSPECTIVE_EVIDENCE_MAX)
        .map((evidence) => ({
          ...readEvidenceRef(evidence),
          label: readText(isRecord(evidence) ? evidence.label : undefined, 'label', PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH, false),
        })),
    }))
    const unfinishedWorkItems = readArray(value.unfinishedWorkItems, 'unfinishedWorkItems', PROJECT_RETROSPECTIVE_UNFINISHED_MAX)
      .map((item, index) => ({
        ...input.unfinishedWorkItems[index],
        title: readText(isRecord(item) ? item.title : undefined, 'title', PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH, false),
      }))
    const confirmed = status === 'confirmed'
    if (confirmedAt !== undefined && !isUtcTimestamp(confirmedAt)) return null
    if (confirmed !== (typeof confirmedAt === 'string')) return null
    if (confirmed !== isRecord(confirmedBy)) return null
    const retrospective: ProjectRetrospective = {
      teamId,
      projectId,
      status,
      summary: input.summary,
      lessons,
      unfinishedWorkItems,
      revision,
      updatedAt,
    }
    if (confirmed && typeof confirmedAt === 'string' && isRecord(confirmedBy)) {
      const { userId, displayName } = confirmedBy
      if (typeof userId !== 'string' || typeof displayName !== 'string') return null
      retrospective.confirmedAt = confirmedAt
      retrospective.confirmedBy = { userId, displayName }
    }
    return retrospective
  } catch (error) {
    if (error instanceof RetrospectiveParseError) return null
    throw error
  }
}

/**
 * Tells whether a value is a UTC ISO 8601 timestamp as `Date.prototype.toISOString` writes it.
 *
 * @param value - Untrusted value.
 * @returns Whether the value is such a timestamp.
 */
function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

/** Raised while parsing to stop at the first invalid field. */
class RetrospectiveParseError extends Error {}

/**
 * Reads the editable fields of a retrospective.
 *
 * @param value - Untrusted input.
 * @returns The normalized input.
 * @throws RetrospectiveParseError when a field is invalid.
 */
function readInput(value: unknown): ProjectRetrospectiveInput {
  if (!isRecord(value)) throw new RetrospectiveParseError('retrospective must be an object.')
  if (typeof value.confirmed !== 'boolean') throw new RetrospectiveParseError('confirmed must be a boolean.')
  const lessons = readArray(value.lessons, 'lessons', PROJECT_RETROSPECTIVE_LESSONS_MAX).map(readLesson)
  const seen = new Set<string>()
  const unfinishedWorkItems = readArray(value.unfinishedWorkItems, 'unfinishedWorkItems', PROJECT_RETROSPECTIVE_UNFINISHED_MAX)
    .map((item) => {
      const parsed = readUnfinished(item)
      if (seen.has(parsed.workItemId)) throw new RetrospectiveParseError('Each unfinished Work Item may appear only once.')
      seen.add(parsed.workItemId)
      return parsed
    })
  return {
    summary: readText(value.summary, 'summary', PROJECT_RETROSPECTIVE_SUMMARY_MAX_LENGTH, true),
    lessons,
    unfinishedWorkItems,
    confirmed: value.confirmed,
  }
}

/**
 * Reads one lesson.
 *
 * @param value - Untrusted lesson.
 * @returns The normalized lesson.
 * @throws RetrospectiveParseError when the lesson is invalid.
 */
function readLesson(value: unknown): ProjectRetrospectiveLessonInput {
  if (!isRecord(value)) throw new RetrospectiveParseError('Each lesson must be an object.')
  if (value.kind !== 'change' && value.kind !== 'keep') throw new RetrospectiveParseError('Lesson kind must be change or keep.')
  const evidence = readArray(value.evidence, 'evidence', PROJECT_RETROSPECTIVE_EVIDENCE_MAX).map(readEvidenceRef)
  const keys = new Set(evidence.map((ref) => `${ref.kind}:${ref.id}`))
  if (keys.size !== evidence.length) throw new RetrospectiveParseError('A lesson may cite each record only once.')
  return {
    kind: value.kind,
    text: readText(value.text, 'text', PROJECT_RETROSPECTIVE_LESSON_TEXT_MAX_LENGTH, false),
    evidence,
  }
}

/**
 * Reads one evidence reference.
 *
 * @param value - Untrusted reference.
 * @returns The reference.
 * @throws RetrospectiveParseError when the reference is invalid.
 */
function readEvidenceRef(value: unknown): ProjectRetrospectiveEvidenceRef {
  if (!isRecord(value)) throw new RetrospectiveParseError('Each evidence must be an object.')
  const { kind } = value
  if (kind !== 'decision' && kind !== 'raid' && kind !== 'work-item') {
    throw new RetrospectiveParseError('Evidence kind must be decision, raid, or work-item.')
  }
  return { kind, id: readId(value.id, 'evidence id') }
}

/**
 * Reads one unfinished Work Item destination.
 *
 * @param value - Untrusted destination.
 * @returns The normalized destination.
 * @throws RetrospectiveParseError when the destination is invalid.
 */
function readUnfinished(value: unknown): ProjectRetrospectiveUnfinishedInput {
  if (!isRecord(value)) throw new RetrospectiveParseError('Each unfinished Work Item must be an object.')
  const { disposition } = value
  if (disposition !== 'moved' && disposition !== 'left-open' && disposition !== 'cancelled') {
    throw new RetrospectiveParseError('disposition must be moved, left-open, or cancelled.')
  }
  const workItemId = readId(value.workItemId, 'workItemId')
  if (disposition !== 'moved') {
    if (value.destinationProjectId !== undefined) {
      throw new RetrospectiveParseError('Only a moved Work Item names a destination Project.')
    }
    return { workItemId, disposition }
  }
  return { workItemId, disposition, destinationProjectId: readId(value.destinationProjectId, 'destinationProjectId') }
}

/**
 * Reads an array of at most `max` items.
 *
 * @param value - Untrusted value.
 * @param field - Field name for the error message.
 * @param max - Most items allowed.
 * @returns The array.
 * @throws RetrospectiveParseError when the value is not an array or is too long.
 */
function readArray(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new RetrospectiveParseError(`${field} must be an array.`)
  if (value.length > max) throw new RetrospectiveParseError(`${field} may have at most ${max} items.`)
  return value
}

/**
 * Reads a record ID.
 *
 * @param value - Untrusted ID.
 * @param field - Field name for the error message.
 * @returns The ID.
 * @throws RetrospectiveParseError when the ID is empty, too long, or holds control characters.
 */
function readId(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > PROJECT_RETROSPECTIVE_RECORD_ID_MAX_LENGTH ||
    value.trim() !== value ||
    DISALLOWED_CONTROL_CHARACTER.test(value)
  ) {
    throw new RetrospectiveParseError(`${field} must be a non-empty ID of at most ${PROJECT_RETROSPECTIVE_RECORD_ID_MAX_LENGTH} characters.`)
  }
  return value
}

/**
 * Reads and trims free text.
 *
 * @param value - Untrusted text.
 * @param field - Field name for the error message.
 * @param max - Longest trimmed length in code points.
 * @param allowEmpty - Whether empty text is allowed.
 * @returns The trimmed text.
 * @throws RetrospectiveParseError when the text is invalid.
 */
function readText(value: unknown, field: string, max: number, allowEmpty: boolean): string {
  if (typeof value !== 'string') throw new RetrospectiveParseError(`${field} must be a string.`)
  const text = value.trim()
  if (!allowEmpty && text.length === 0) throw new RetrospectiveParseError(`${field} must not be empty.`)
  if (countCodePoints(text) > max) throw new RetrospectiveParseError(`${field} may have at most ${max} characters.`)
  if (DISALLOWED_CONTROL_CHARACTER.test(text)) throw new RetrospectiveParseError(`${field} must not contain control characters.`)
  return text
}

/**
 * Narrows an unknown value to a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
