import {
  WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT,
  WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH,
  type WorkItemAcceptanceCriterion,
  type WorkItemAcceptanceCriterionMarker,
} from '@mukuroji/contracts'

/** Fields of one acceptance criterion on input. */
const INPUT_FIELDS = new Set(['id', 'text', 'satisfied', 'reconfirm'])

/** Fields of one stored acceptance criterion. */
const STORED_FIELDS = new Set(['id', 'text', 'satisfied', 'satisfiedBy'])

/** Who may be recorded as having marked a criterion met. */
const MARKERS: ReadonlySet<string> = new Set<WorkItemAcceptanceCriterionMarker>(['person', 'agent', 'automation'])

/** Fields of one acceptance criterion mark. */
const MARK_FIELDS = new Set(['id', 'satisfied'])

/** Shape of server-generated criterion identifiers. */
const CRITERION_ID_PATTERN = /^[0-9a-f]{32}$/u

/**
 * Rejected acceptance criteria input.
 */
export class WorkItemAcceptanceCriteriaError extends Error {
  /** Stable machine-readable error code. */
  readonly code = 'InvalidAcceptanceCriteria'

  /**
   * Creates the error with a client-facing message.
   *
   * @param message - Explanation of the rejected input.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WorkItemAcceptanceCriteriaError'
  }
}

/** Context needed to validate a replacement acceptance criteria list. */
export type AcceptanceCriteriaNormalizationContext = {
  /** Criteria currently stored on the Work Item; empty for a new Work Item. */
  readonly existing: readonly WorkItemAcceptanceCriterion[]
  /** Creates an identifier for a new criterion. */
  readonly createCriterionId: () => string
  /** Who makes the change; recorded on each criterion the change marks met. */
  readonly marker: WorkItemAcceptanceCriterionMarker
}

/**
 * Validates and normalizes a complete replacement list of acceptance criteria.
 *
 * Existing criteria are matched by `id`, so clients cannot invent identifiers; an entry without an
 * ID is a new criterion and receives a new one. A criterion that becomes met, or one sent with
 * `reconfirm`, records the caller as its marker; one that stays met keeps its marker.
 *
 * @param value - Untrusted `acceptanceCriteria` request value.
 * @param context - Current criteria and the identifier factory.
 * @returns Normalized criteria in request order.
 * @throws WorkItemAcceptanceCriteriaError when the list is invalid.
 */
export function normalizeAcceptanceCriteria(
  value: unknown,
  context: AcceptanceCriteriaNormalizationContext,
): WorkItemAcceptanceCriterion[] {
  if (!Array.isArray(value)) {
    throw new WorkItemAcceptanceCriteriaError('Acceptance criteria must be an array.')
  }
  if (value.length > WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT) {
    throw new WorkItemAcceptanceCriteriaError(
      `A Work Item can have at most ${WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT} acceptance criteria.`,
    )
  }
  const existingIds = new Set(context.existing.map((criterion) => criterion.id))
  const seen = new Set<string>()
  return value.map((candidate): WorkItemAcceptanceCriterion => {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new WorkItemAcceptanceCriteriaError('Each acceptance criterion must be an object.')
    }
    const unknownField = Object.keys(candidate).find((key) => !INPUT_FIELDS.has(key))
    if (unknownField !== undefined) {
      throw new WorkItemAcceptanceCriteriaError(`Unsupported acceptance criterion field: ${unknownField}.`)
    }
    const requestedId: unknown = Reflect.get(candidate, 'id')
    if (requestedId !== undefined && (typeof requestedId !== 'string' || !existingIds.has(requestedId))) {
      throw new WorkItemAcceptanceCriteriaError('An acceptance criterion ID must name a criterion of this Work Item. Omit it for a new criterion.')
    }
    const id = typeof requestedId === 'string' ? requestedId : context.createCriterionId()
    if (seen.has(id)) {
      throw new WorkItemAcceptanceCriteriaError('Each acceptance criterion can appear only once.')
    }
    seen.add(id)
    const satisfied: unknown = Reflect.get(candidate, 'satisfied')
    if (satisfied !== undefined && typeof satisfied !== 'boolean') {
      throw new WorkItemAcceptanceCriteriaError('An acceptance criterion `satisfied` must be a boolean.')
    }
    const reconfirm: unknown = Reflect.get(candidate, 'reconfirm')
    if (reconfirm !== undefined && (reconfirm !== true || satisfied !== true)) {
      throw new WorkItemAcceptanceCriteriaError('An acceptance criterion `reconfirm` must be true and needs `satisfied: true`.')
    }
    return markCriterion(
      { id, text: readCriterionText(Reflect.get(candidate, 'text')), satisfied: satisfied === true },
      context.existing.find((criterion) => criterion.id === id),
      context.marker,
      reconfirm === true,
    )
  })
}

/**
 * Records who marked a criterion met.
 *
 * @param criterion - Criterion after the change, without a marker.
 * @param previous - The same criterion before the change, if it existed.
 * @param marker - Who makes the change.
 * @param remarked - Whether the change marks the criterion met explicitly, even if it already was.
 * @returns The criterion with the caller as marker when it becomes met, is marked again, or has its
 * text changed; the previous marker when it stays met with the same text; and no marker when it is
 * not met.
 */
function markCriterion(
  criterion: Omit<WorkItemAcceptanceCriterion, 'satisfiedBy'>,
  previous: WorkItemAcceptanceCriterion | undefined,
  marker: WorkItemAcceptanceCriterionMarker,
  remarked: boolean,
): WorkItemAcceptanceCriterion {
  if (!criterion.satisfied) return criterion
  // A changed text is a new requirement, so the earlier confirmation does not carry over to it.
  if (!remarked && previous?.satisfied && previous.text === criterion.text) {
    return previous.satisfiedBy === undefined ? criterion : { ...criterion, satisfiedBy: previous.satisfiedBy }
  }
  return { ...criterion, satisfiedBy: marker }
}

/**
 * Applies marks that set existing criteria met or unmet, keeping every other criterion as stored.
 * A mark that sets a criterion met records the caller as its marker, also when it already was met.
 *
 * @param value - Untrusted `acceptanceCriteriaMarks` request value.
 * @param existing - Criteria currently stored on the Work Item.
 * @param marker - Who makes the change.
 * @returns The stored criteria with the marks applied.
 * @throws WorkItemAcceptanceCriteriaError when a mark is malformed, repeated, or names no criterion.
 */
export function applyAcceptanceCriteriaMarks(
  value: unknown,
  existing: readonly WorkItemAcceptanceCriterion[],
  marker: WorkItemAcceptanceCriterionMarker,
): WorkItemAcceptanceCriterion[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT) {
    throw new WorkItemAcceptanceCriteriaError(
      `Acceptance criteria marks must be an array of 1 to ${WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT} entries.`,
    )
  }
  const marks = new Map<string, boolean>()
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new WorkItemAcceptanceCriteriaError('Each acceptance criterion mark must be an object.')
    }
    const unknownField = Object.keys(candidate).find((key) => !MARK_FIELDS.has(key))
    if (unknownField !== undefined) {
      throw new WorkItemAcceptanceCriteriaError(`Unsupported acceptance criterion mark field: ${unknownField}.`)
    }
    const id: unknown = Reflect.get(candidate, 'id')
    const satisfied: unknown = Reflect.get(candidate, 'satisfied')
    if (typeof id !== 'string' || !existing.some((criterion) => criterion.id === id)) {
      throw new WorkItemAcceptanceCriteriaError('An acceptance criterion mark must name a criterion of this Work Item.')
    }
    if (typeof satisfied !== 'boolean') {
      throw new WorkItemAcceptanceCriteriaError('An acceptance criterion mark needs a boolean `satisfied`.')
    }
    if (marks.has(id)) {
      throw new WorkItemAcceptanceCriteriaError('Each acceptance criterion can be marked only once.')
    }
    marks.set(id, satisfied)
  }
  return existing.map((criterion) => {
    const mark = marks.get(criterion.id)
    if (mark === undefined) return criterion
    const { satisfiedBy: _previousMarker, ...unmarked } = criterion
    return markCriterion({ ...unmarked, satisfied: mark }, criterion, marker, true)
  })
}

/**
 * Checks that a replacement list only changes whether existing criteria are met: the same
 * criteria, in the same order, with the same text.
 *
 * @param next - Normalized replacement criteria.
 * @param existing - Criteria stored before the change.
 * @returns Whether only `satisfied` values differ.
 */
export function changesOnlyCriterionSatisfaction(
  next: readonly WorkItemAcceptanceCriterion[],
  existing: readonly WorkItemAcceptanceCriterion[],
): boolean {
  return next.length === existing.length &&
    next.every((criterion, index) => criterion.id === existing[index]?.id && criterion.text === existing[index]?.text)
}

/**
 * Checks whether a stored value is a valid, non-empty acceptance criteria list.
 *
 * @param value - Stored attribute value.
 * @returns Whether the value is a well-formed list with unique IDs.
 */
export function isStoredAcceptanceCriterionList(value: unknown): value is WorkItemAcceptanceCriterion[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT ||
    !value.every(isStoredAcceptanceCriterion)
  ) {
    return false
  }
  return new Set(value.map((criterion) => criterion.id)).size === value.length
}

/**
 * Checks one stored acceptance criterion.
 *
 * @param value - Stored list entry.
 * @returns Whether the entry is well formed.
 */
function isStoredAcceptanceCriterion(value: unknown): value is WorkItemAcceptanceCriterion {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (Object.keys(value).some((key) => !STORED_FIELDS.has(key))) return false
  const id: unknown = Reflect.get(value, 'id')
  const text: unknown = Reflect.get(value, 'text')
  const satisfied: unknown = Reflect.get(value, 'satisfied')
  const satisfiedBy: unknown = Reflect.get(value, 'satisfiedBy')
  return typeof id === 'string' &&
    CRITERION_ID_PATTERN.test(id) &&
    isCriterionText(text) &&
    typeof satisfied === 'boolean' &&
    (satisfiedBy === undefined || (satisfied && typeof satisfiedBy === 'string' && MARKERS.has(satisfiedBy)))
}

/**
 * Reads the text of one criterion.
 *
 * @param value - Untrusted text.
 * @returns Trimmed text.
 * @throws WorkItemAcceptanceCriteriaError when the text is missing or too long.
 */
function readCriterionText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : undefined
  if (text === undefined || !isCriterionText(text)) {
    throw new WorkItemAcceptanceCriteriaError(
      `An acceptance criterion needs text of 1 to ${WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH} characters.`,
    )
  }
  return text
}

/**
 * Checks the text of one criterion.
 *
 * @param value - Candidate text.
 * @returns Whether it is non-blank, within the length limit, and trimmed.
 */
function isCriterionText(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH &&
    value === value.trim()
}
