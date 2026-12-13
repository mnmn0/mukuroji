import { createHash } from 'node:crypto'
import type {
  AutomationProjectTemplateWorkItem,
  CreateProjectFromPrecedentRequest,
  ProjectCharter,
  ProjectPrecedentResponse,
  ProjectPrecedentStep,
  UpdateProjectCharterInput,
  WorkItemScheduleCalendarPolicy,
} from '@mukuroji/contracts'
import { calculateWorkItemScheduleDurationDays } from '../../work-items'

/** Most Work Items one copy creates, so it finishes within one request. */
export const PRECEDENT_COPY_MAX_WORK_ITEMS = 200

/** Why a precedent copy was refused. */
export type PrecedentCopyErrorCode =
  /**
   * The request names steps the past Project does not have, or too many Work Items, or the past
   * Project is not closed.
   */
  | 'InvalidPrecedentCopy'
  /**
   * The Idempotency-Key was already used for a copy with other input, or the past Project or its
   * calendar changed since the copy started; only a copy with a new key can go on.
   */
  | 'PrecedentCopyConflict'
  /** The caller's Workspace role changed while copying; a retry with the same key resumes the copy. */
  | 'PrecedentCopyAuthorizationChanged'
  /**
   * The past Project's Work Items or their hierarchy could not be read whole, so a step could lose
   * children; the copy is refused before anything is written.
   */
  | 'PrecedentProcedureIncomplete'

/** A precedent copy the caller has to change before sending again. */
export class PrecedentCopyError extends Error {
  /** Stable code of the refusal. */
  readonly code: PrecedentCopyErrorCode

  /**
   * Creates the error.
   *
   * @param code - Stable code of the refusal.
   * @param message - Safe message for the caller.
   */
  constructor(code: PrecedentCopyErrorCode, message: string) {
    super(message)
    this.name = 'PrecedentCopyError'
    this.code = code
  }
}

/** A Project of the Workspace as the copy sees it. */
export type PrecedentCopyProject = {
  /** Project ID. */
  id: string
  /** Project name. */
  name: string
  /** Whether the Project was archived; an archived copy still holds its key. */
  archived?: boolean
}

/** The charter fields a copy writes into the new Project. */
export type PrecedentCopyCharter = {
  /** What the new Project delivers. */
  description?: string
  /** Purpose carried over from the past Project. */
  purpose?: string
  /** First day of the laid-out steps. */
  plannedStartDate: string
  /** Last day of the laid-out steps. */
  plannedEndDate?: string
  /** Tags carried over from the past Project. */
  tags: string[]
}

/**
 * Builds the charter update that finishes a copy. A new Project has no saved charter until the
 * copy finishes, so a saved one means someone saved it while the copy was unfinished: that
 * charter is kept exactly as saved, even a field they cleared, and the update only adds the
 * precedent link. A charter nobody saved takes the copy's fields, even when the Project's
 * lifecycle moved meanwhile, since that shares the revision but saves no charter.
 *
 * @param stored - Charter stored now, and whether anyone saved it.
 * @param copy - Fields the copy sets.
 * @returns The charter of the update.
 */
export function mergePrecedentCopyCharter(
  stored: { charter: ProjectCharter, saved: boolean },
  copy: PrecedentCopyCharter,
): UpdateProjectCharterInput['charter'] {
  if (!stored.saved) return { ...copy, tags: [...copy.tags], repositoryUrls: [] }
  const { charter } = stored
  return {
    ...(charter.code === undefined ? {} : { code: charter.code }),
    ...(charter.description === undefined ? {} : { description: charter.description }),
    ...(charter.purpose === undefined ? {} : { purpose: charter.purpose }),
    ...(charter.owner === undefined ? {} : { ownerUserId: charter.owner.userId }),
    ...(charter.sponsor === undefined ? {} : { sponsorUserId: charter.sponsor.userId }),
    ...(charter.plannedStartDate === undefined ? {} : { plannedStartDate: charter.plannedStartDate }),
    ...(charter.plannedEndDate === undefined ? {} : { plannedEndDate: charter.plannedEndDate }),
    tags: [...charter.tags],
    repositoryUrls: [...charter.repositoryUrls],
  }
}

/** Work Items laid out for the new Project, as the Work Item writer understands them. */
export type PrecedentCopyPlan<Planned> = {
  /** Work Items in the writer's own shape. */
  workItems: readonly Planned[]
  /** Last scheduled day, when any. */
  endDate?: string
}

/**
 * How whole a read of the past Project's Work Items was.
 *
 * `beyondNewCopyLimit` means the Team's WBS could be read only with room for the Work Items a
 * copy adds, which lets an unfinished copy resume but does not start a new one.
 */
export type PrecedentWorkItemsCompleteness = 'complete' | 'beyondNewCopyLimit' | 'incomplete'

/**
 * Reads and writes the precedent copy needs. Each one runs as the caller, so the adapters keep
 * the same authorization, audit, and transaction rules as the routes they come from.
 */
export type PrecedentCopyPorts<Planned> = {
  /**
   * Reads whether the past Project is closed, refusing a Project the caller may not read. It reads
   * the Project alone, so a finished copy can be answered without reading its Work Items or links.
   */
  readPrecedentProject: () => Promise<{ closed: boolean }>
  /**
   * Reads the past Project's procedure with every placed Work Item, refusing a Project the caller
   * may not read.
   */
  readProcedure: () => Promise<ProjectPrecedentResponse>
  /**
   * Tells whether the past Project's Work Items and their hierarchy were read whole, so every
   * step keeps all of its children. Links and other records left out do not count.
   */
  readWorkItemsCompleteness: () => Promise<PrecedentWorkItemsCompleteness>
  /** Reads the working calendar of the Team, which the new Project's Work Items are laid out with. */
  readCalendarPolicy: () => Promise<WorkItemScheduleCalendarPolicy>
  /**
   * Reads the calendars the past Work Items were scheduled with, so the working days each took
   * then are counted with the calendar it had then.
   */
  readSourceCalendarPolicies: () => Promise<PrecedentSourceCalendars>
  /** Lays the template out from the start date. */
  planWorkItems: (
    template: readonly AutomationProjectTemplateWorkItem[],
    startDate: string,
    calendarPolicy: WorkItemScheduleCalendarPolicy,
  ) => PrecedentCopyPlan<Planned>
  /** Checks the planned Work Items can be created, before anything is written. */
  preflightWorkItems: (workItems: readonly Planned[]) => Promise<void>
  /** Lists the Projects of the Workspace whose ID starts with the prefix, archived ones included, read consistently. */
  listProjectsWithIdPrefix: (prefix: string) => Promise<PrecedentCopyProject[]>
  /** Creates the proposed Project with a fixed ID, or returns it when it already exists. */
  createProposedProject: (projectId: string, name: string) => Promise<PrecedentCopyProject>
  /**
   * Reads the charter revision, the precedent it names, if any, and whether the Project is
   * archived, all from one strongly consistent read.
   */
  readCharter: (projectId: string) => Promise<{ revision: number, precedentProjectId?: string, archived?: boolean }>
  /**
   * Saves the precedent link, with the copy's charter fields when nobody saved the charter yet;
   * a charter saved while the copy was unfinished is kept as it is.
   */
  saveCharter: (projectId: string, expectedRevision: number, charter: PrecedentCopyCharter) => Promise<void>
  /** Creates the planned Work Items, resuming the ones an earlier attempt created. */
  createWorkItems: (projectId: string, workItems: readonly Planned[]) => Promise<number>
  /** Refreshes derived views of the new Project; failures do not fail the copy. */
  afterCopy: (projectId: string) => Promise<void>
}

/** Calendars of the past Project: one for each Work Item that had a schedule, and the Project's own. */
export type PrecedentSourceCalendars = {
  /** Calendar of each past Work Item's schedule, by Work Item ID. */
  byWorkItemId: ReadonlyMap<string, WorkItemScheduleCalendarPolicy>
  /** Calendar of the past Project, for a Work Item the map does not name. */
  project: WorkItemScheduleCalendarPolicy
}

/** What the copy is about and who asks for it. */
export type PrecedentCopyInput = {
  /** Workspace directory ID. */
  workspaceId: string
  /** Team that owns both Projects. */
  teamId: string
  /** The past Project. */
  projectId: string
  /** Member who asks for the copy. */
  callerKey: string
  /** Idempotency-Key of the request. */
  idempotencyKey: string
  /** Validated request. */
  request: CreateProjectFromPrecedentRequest
}

/** The proposed Project the copy created or resumed. */
export type PrecedentCopyResult = {
  /** The new Project. */
  project: PrecedentCopyProject
  /** Work Items it holds from the copy. */
  workItemCount: number
}

/**
 * Creates a proposed Project with the chosen steps of a past Project, or finishes the copy an
 * earlier attempt with the same Idempotency-Key and input started.
 *
 * The new Project ID binds the key to the input: the same key and input always resume the same
 * Project, and the same key with other input is refused before anything is written. Two
 * concurrent requests with one key and different input can at worst make two separate copies,
 * each consistent with its own input. Concurrent requests with one key and the same input finish
 * one copy: once one of them writes the charter, the placements and the charter save of the others
 * fail, and they answer with that copy instead of undoing what members changed since.
 *
 * @param ports - Reads and writes as the caller.
 * @param input - Scope, caller, key, and request.
 * @returns The new Project and its Work Item count.
 * @throws PrecedentCopyError When a step is unknown, the copy is too large, or the key was used for other input.
 */
export async function copyProjectPrecedent<Planned>(
  ports: PrecedentCopyPorts<Planned>,
  input: PrecedentCopyInput,
): Promise<PrecedentCopyResult> {
  const { request } = input
  // Reading the past Project authorizes it, so nothing else is read before it.
  const precedent = await ports.readPrecedentProject()
  // Only a closed Project is a precedent (ADR 0136); reading a procedure has no such limit.
  if (!precedent.closed) {
    throw new PrecedentCopyError('InvalidPrecedentCopy', 'Only a closed Project can be copied.')
  }
  const { keyPrefix, requestPrefix } = createPrecedentCopyKey(input)
  // A copy this key and request already finished needs nothing more from the past Project, so it
  // is answered before the procedure is read: neither a failing link read nor a Team that grew
  // past the WBS limit since then keeps it from coming back.
  const done = await findFinishedCopy(ports, input, keyPrefix, requestPrefix)
  if (done) return done
  const procedure = await ports.readProcedure()
  // The Project may have been reopened between the two reads.
  if (!procedure.closed) {
    throw new PrecedentCopyError('InvalidPrecedentCopy', 'Only a closed Project can be copied.')
  }
  const completeness = await ports.readWorkItemsCompleteness()
  /** Refuses a copy that cannot read the past Project's steps whole. */
  const refuseIncomplete = () => new PrecedentCopyError(
    'PrecedentProcedureIncomplete',
    'The past Project has more Work Items than a copy can read. Its steps cannot be copied.',
  )
  if (completeness === 'incomplete') throw refuseIncomplete()
  const known = new Set(procedure.steps.map((step) => step.workItemId))
  if (request.stepWorkItemIds.some((id) => !known.has(id))) {
    throw new PrecedentCopyError('InvalidPrecedentCopy', 'Every chosen step must be a step of the past Project.')
  }
  const chosen = procedure.steps.filter((step) => request.stepWorkItemIds.includes(step.workItemId))
  // Counted before any date is worked out, so too many steps get this answer rather than a date
  // range error from a long step or from the layout.
  if (countPrecedentStepWorkItems(chosen) > PRECEDENT_COPY_MAX_WORK_ITEMS) {
    throw new PrecedentCopyError(
      'InvalidPrecedentCopy',
      `A copy can create at most ${PRECEDENT_COPY_MAX_WORK_ITEMS} Work Items. Choose fewer steps.`,
    )
  }
  const [calendarPolicy, sourceCalendars] = await Promise.all([ports.readCalendarPolicy(), ports.readSourceCalendarPolicies()])
  const template = layOutPrecedentSteps(
    chosen,
    (workItemId) => sourceCalendars.byWorkItemId.get(workItemId) ?? sourceCalendars.project,
  )
  const plan = ports.planWorkItems(template, request.startDate, calendarPolicy)

  const { copyId } = createPrecedentCopyId(input, {
    template,
    calendarPolicy,
    ...(procedure.purpose ? { purpose: procedure.purpose } : {}),
    tags: procedure.tags,
  })
  const earlier = await ports.listProjectsWithIdPrefix(keyPrefix)
  if (earlier.some((project) => project.id !== copyId || project.archived)) throw archivedCopyConflict()
  // A copy that already created its Project resumes as it is; only a new copy checks first that
  // every Work Item can be created, so nothing is written for a plan that cannot finish.
  if (earlier.length === 0) {
    // The room past the usual WBS limit is only for the Work Items an unfinished copy added.
    if (completeness === 'beyondNewCopyLimit') throw refuseIncomplete()
    await ports.preflightWorkItems(plan.workItems)
  }
  const project = await ports.createProposedProject(copyId, request.name)
  // The charter naming the precedent is written last, so it records that the copy finished: a
  // resend of a finished copy returns it without placing the Work Items again, which would undo
  // what members changed since.
  const stored = await ports.readCharter(project.id)
  // Archived after the Projects were listed: the key stays taken, as for a copy listed archived.
  if (stored.archived) throw archivedCopyConflict()
  if (stored.precedentProjectId === input.projectId) {
    return { project, workItemCount: plan.workItems.length }
  }
  /** Tells whether an attempt with the same key finished the copy, which only it names in the charter. */
  const finishedElsewhere = async () => (await ports.readCharter(project.id)).precedentProjectId === input.projectId
  const finished = { project, workItemCount: plan.workItems.length }
  let workItemCount: number
  try {
    workItemCount = await ports.createWorkItems(project.id, plan.workItems)
  } catch (error) {
    // Placements stop once the charter names the precedent, so a concurrent attempt with the same
    // key that finished first makes this one fail: answer with that finished copy instead.
    if (await finishedElsewhere()) return finished
    throw error
  }
  // Read again: creating the Work Items does not change the charter, but a member may have.
  const charter = await ports.readCharter(project.id)
  // A concurrent attempt finished meanwhile; writing the charter again would undo members' edits.
  if (charter.precedentProjectId === input.projectId) return finished
  try {
    await ports.saveCharter(project.id, charter.revision, {
      ...(request.description ? { description: request.description } : {}),
      ...(procedure.purpose ? { purpose: procedure.purpose } : {}),
      plannedStartDate: request.startDate,
      ...(plan.endDate ? { plannedEndDate: plan.endDate } : {}),
      tags: procedure.tags,
    })
  } catch (error) {
    // The save is guarded by the revision read above, so a concurrent finish makes it fail.
    if (await finishedElsewhere()) return finished
    throw error
  }
  await ports.afterCopy(project.id)
  return { project, workItemCount }
}

/**
 * Builds the refusal of a key already used for a copy with other input or an archived copy.
 *
 * @returns The conflict to throw.
 */
function archivedCopyConflict() {
  return new PrecedentCopyError(
    'PrecedentCopyConflict',
    'This Idempotency-Key was already used for a copy with other input or an archived copy, or the past Project changed since. Start a new copy.',
  )
}

/**
 * Finds the copy this key and request already finished, without reading the past Project's WBS.
 *
 * Only a lone, unarchived copy whose ID carries this request and whose charter names the
 * precedent counts; any other copy with the key leaves the request to the usual checks.
 *
 * @param ports - Reads as the caller.
 * @param input - Scope, caller, key, and request.
 * @param keyPrefix - Prefix every copy with this key shares.
 * @param requestPrefix - Prefix of the copies of this request with this key.
 * @returns The finished copy, or nothing.
 */
async function findFinishedCopy<Planned>(
  ports: PrecedentCopyPorts<Planned>,
  input: PrecedentCopyInput,
  keyPrefix: string,
  requestPrefix: string,
): Promise<PrecedentCopyResult | undefined> {
  const earlier = await ports.listProjectsWithIdPrefix(keyPrefix)
  const [project] = earlier
  if (earlier.length !== 1 || !project || project.archived || !project.id.startsWith(requestPrefix)) return undefined
  // The lifecycle comes from the same read as the marker, so a copy archived since the Projects
  // were listed is not answered as finished.
  const charter = await ports.readCharter(project.id)
  if (charter.archived || charter.precedentProjectId !== input.projectId) return undefined
  const workItemCount = readPrecedentCopyWorkItemCount(project.id, requestPrefix)
  return workItemCount === undefined ? undefined : { project, workItemCount }
}

/**
 * Counts the Work Items the chosen steps lay out, without working out any date: each step, and
 * each Work Item done under a step that has children, as {@link layOutPrecedentSteps} lays them.
 *
 * @param steps - Chosen steps.
 * @returns How many Work Items copying them creates.
 */
function countPrecedentStepWorkItems(steps: readonly ProjectPrecedentStep[]): number {
  return steps.reduce((count, step) => {
    const hasChildren = step.done.some((workItem) => workItem.workItemId !== step.workItemId)
    return count + 1 + (hasChildren ? step.done.length : 0)
  }, 0)
}

/**
 * Counts the Work Items a template creates, its children included.
 *
 * @param template - Template Work Items.
 * @returns How many Work Items laying it out creates.
 */
function countTemplateWorkItems(template: readonly AutomationProjectTemplateWorkItem[]): number {
  return template.reduce((count, item) => count + 1 + countTemplateWorkItems(item.children ?? []), 0)
}

/** What the copy read from the past Project and the calendar, which a retry has to read again unchanged. */
export type PrecedentCopySource = {
  /** Steps laid out as a template. */
  template: readonly AutomationProjectTemplateWorkItem[]
  /** Working calendar the layout counted days with. */
  calendarPolicy: WorkItemScheduleCalendarPolicy
  /** Purpose carried over to the charter. */
  purpose?: string
  /** Tags carried over to the charter. */
  tags: readonly string[]
}

/**
 * Derives the new Project ID from the key's scope and the fingerprint of the request and of
 * everything the copy read. A retry that would lay out other Work Items or write another charter
 * gets another ID and is refused, so an unfinished copy is never finished with a different plan.
 *
 * @param input - Scope, caller, key, and request.
 * @param source - Layout, calendar, and charter fields read from the past Project.
 * @returns The prefix every copy with this key shares, and the ID of this copy.
 */
export function createPrecedentCopyId(
  input: PrecedentCopyInput,
  source: PrecedentCopySource,
): { keyPrefix: string, requestPrefix: string, copyId: string } {
  const { calendarPolicy } = source
  const { keyPrefix, requestPrefix } = createPrecedentCopyKey(input)
  const fingerprint = digestPrecedentCopyValue([
    source.template,
    [calendarPolicy.timeZone, [...calendarPolicy.workingWeekdays].sort(), [...calendarPolicy.holidays].sort()],
    source.purpose ?? null,
    source.tags,
  ])
  // The copy's Work Item count ends the ID, so a finished copy answers with what it created
  // however its Work Items were moved, archived, or added to since.
  const workItemCount = String(countTemplateWorkItems(source.template)).padStart(PRECEDENT_COPY_COUNT_DIGITS, '0')
  return { keyPrefix, requestPrefix, copyId: `${requestPrefix}${fingerprint}${workItemCount}` }
}

/** Digits of the Work Item count at the end of a copy ID; a copy creates at most 200. */
const PRECEDENT_COPY_COUNT_DIGITS = 3

/** Hex characters of each digest in a copy ID. */
const PRECEDENT_COPY_DIGEST_LENGTH = 16

/**
 * Reads the Work Item count a copy ID ends with.
 *
 * @param copyId - ID of a copy of this request.
 * @param requestPrefix - Prefix of the copies of this request with this key.
 * @returns How many Work Items the copy created, or undefined for an ID of another shape.
 */
function readPrecedentCopyWorkItemCount(copyId: string, requestPrefix: string): number | undefined {
  const digits = copyId.slice(requestPrefix.length + PRECEDENT_COPY_DIGEST_LENGTH)
  return /^\d{3}$/.test(digits) ? Number(digits) : undefined
}

/**
 * Derives the prefixes of the copy IDs from the key's scope and from the request alone, so a
 * copy of this request can be found without reading the past Project.
 *
 * @param input - Scope, caller, key, and request.
 * @returns The prefix every copy with this key shares, and the prefix of this request's copies.
 */
export function createPrecedentCopyKey(input: PrecedentCopyInput): { keyPrefix: string, requestPrefix: string } {
  const keyPrefix = `prc_${digestPrecedentCopyValue([input.workspaceId, input.teamId, input.projectId, input.callerKey, input.idempotencyKey])}`
  const { request } = input
  const requestDigest = digestPrecedentCopyValue([
    request.name,
    request.startDate,
    request.stepWorkItemIds,
    request.description ?? null,
  ])
  return { keyPrefix, requestPrefix: `${keyPrefix}${requestDigest}` }
}

/**
 * Hashes a value into a short hex digest for the copy keys.
 *
 * @param value - JSON-serializable value.
 * @returns The first 16 hex characters of its SHA-256.
 */
function digestPrecedentCopyValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, PRECEDENT_COPY_DIGEST_LENGTH)
}

/**
 * Lays the chosen steps out one after another, each taking the working days it took then.
 *
 * Working days are counted with the calendar each past Work Item had, and the template keeps
 * only the counts, so the new Project lays them out on its own calendar. A step or Work Item
 * without both actual dates takes one working day. A Work Item starts as many working days into
 * its step as passed before it started then, counted with the step's calendar, so one that
 * started on a day off starts on the next working day.
 *
 * @param steps - Chosen steps in the order they were carried out.
 * @param calendarOf - Calendar a past Work Item was scheduled with.
 * @returns The template WBS of the new Project.
 */
export function layOutPrecedentSteps(
  steps: readonly ProjectPrecedentStep[],
  calendarOf: (workItemId: string) => WorkItemScheduleCalendarPolicy,
): AutomationProjectTemplateWorkItem[] {
  /** Counts the working days of an inclusive range under a calendar, at least one. */
  const workingDays = (start: string | undefined, end: string | undefined, calendarPolicy: WorkItemScheduleCalendarPolicy) =>
    start && end && start <= end ? Math.max(1, calculateWorkItemScheduleDurationDays(start, end, calendarPolicy)) : 1
  /** Counts the working days from `start` up to but not including `date` under a calendar. */
  const workingDaysBefore = (start: string, date: string, calendarPolicy: WorkItemScheduleCalendarPolicy) =>
    start < date ? calculateWorkItemScheduleDurationDays(start, previousIsoDate(date), calendarPolicy) : 0
  let offset = 0
  return steps.map((step) => {
    const hasChildren = step.done.some((workItem) => workItem.workItemId !== step.workItemId)
    const children = hasChildren
      ? step.done.map((workItem): AutomationProjectTemplateWorkItem => ({
          title: workItem.title,
          startOffsetWorkingDays: step.actualStartDate && workItem.actualStartDate && step.actualStartDate <= workItem.actualStartDate
            ? workingDaysBefore(step.actualStartDate, workItem.actualStartDate, calendarOf(step.workItemId))
            : 0,
          durationWorkingDays: workingDays(workItem.actualStartDate, workItem.actualEndDate, calendarOf(workItem.workItemId)),
        }))
      : []
    const duration = Math.max(
      workingDays(step.actualStartDate, step.actualEndDate, calendarOf(step.workItemId)),
      ...children.map((child) => child.startOffsetWorkingDays + child.durationWorkingDays),
    )
    const item: AutomationProjectTemplateWorkItem = {
      title: step.title,
      startOffsetWorkingDays: offset,
      durationWorkingDays: duration,
      ...(children.length > 0
        ? { children: children.map((child) => ({ ...child, startOffsetWorkingDays: offset + child.startOffsetWorkingDays })) }
        : {}),
    }
    offset += duration
    return item
  })
}

/**
 * Returns the calendar date before a `YYYY-MM-DD` date.
 *
 * @param date - ISO date.
 * @returns The previous ISO date.
 */
function previousIsoDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10)
}
