import {
  parseProjectRetrospectiveInput,
  toProjectRetrospectiveLabel,
  type ProjectRetrospective,
  type ProjectRetrospectiveConfirmer,
  type ProjectRetrospectiveEvidenceRef,
  type ProjectRetrospectiveResponse,
  type ProjectRetrospectiveViewerCapabilities,
} from '@mukuroji/contracts'
import { ProjectDataError } from '../../directory'

/** Team and Project of one retrospective request, after the route authorized it. */
export type ProjectRetrospectiveScope = {
  /** Workspace directory ID. */
  workspaceId: string
  /** Team that owns the Project. */
  teamId: string
  /** Project whose retrospective is read or saved. */
  projectId: string
}

/** Input of one retrospective save, as the persistence port receives it. */
export type SaveProjectRetrospectiveStoreInput<TCallerCheck, TAudit> = ProjectRetrospectiveScope & {
  /** Retrospective read before the change, or `null` when there was none. */
  previous: ProjectRetrospective | null
  /** Retrospective to store. */
  next: ProjectRetrospective
  /** Server-built conditions that fail the write when the caller lost access. */
  callerAuthorization: readonly TCallerCheck[]
  /** Audit context of the request, recorded in the same transaction. */
  auditContext: TAudit
}

/** Persistence port of Project retrospectives (ADR 0130). */
export type ProjectRetrospectiveStore<TCallerCheck, TAudit> = {
  /**
   * Reads one Project's retrospective with a strongly consistent read.
   *
   * @param scope - Team and Project.
   * @returns The retrospective, or `null` when none was saved.
   */
  get(scope: ProjectRetrospectiveScope): Promise<ProjectRetrospective | null>
  /**
   * Reads every retrospective of the Team's Projects, eventually consistent.
   *
   * @param workspaceId - Workspace directory ID.
   * @param teamId - Team whose Projects are read.
   * @returns Every stored retrospective in any order.
   */
  listTeam(workspaceId: string, teamId: string): Promise<ProjectRetrospective[]>
  /**
   * Stores a retrospective when the stored one still has the previous revision.
   *
   * @param input - Save input.
   * @returns The stored retrospective.
   */
  save(input: SaveProjectRetrospectiveStoreInput<TCallerCheck, TAudit>): Promise<ProjectRetrospective>
}

/** Titles of the records a retrospective names, read by the route with the caller's access. */
export type ProjectRetrospectiveReferences = {
  /** Title of each cited record, keyed by `<kind>:<id>`. */
  evidenceLabels: ReadonlyMap<string, string>
  /** Title of each unfinished Work Item, keyed by Work Item ID. */
  workItemTitles: ReadonlyMap<string, string>
}

/**
 * Checks that every record a retrospective names belongs to the Project and reads its title.
 *
 * @param request - Cited records, unfinished Work Items, and their destination Projects.
 * @returns The titles.
 * @throws ProjectDataError 400 when a record is missing, hidden, or in another Project.
 */
export type ProjectRetrospectiveReferenceResolver = (request: {
  /** Every cited record, without duplicates. */
  evidence: ProjectRetrospectiveEvidenceRef[]
  /** Every unfinished Work Item whose row is new or changed since the stored retrospective. */
  workItemIds: string[]
  /** Every Project a new or changed row moves a Work Item to, without duplicates. */
  destinationProjectIds: string[]
}) => Promise<ProjectRetrospectiveReferences>

/** Commit-time inputs of a retrospective save. */
export type SaveProjectRetrospectiveMutation<TCallerCheck, TAudit> = {
  /** Save time as an ISO timestamp. */
  now: string
  /** Server-built conditions that fail the write when the caller lost access. */
  callerAuthorization: readonly TCallerCheck[]
  /** Audit context of the request. */
  auditContext: TAudit
  /** Caller, recorded as the confirmer when the save confirms the retrospective. */
  confirmer: ProjectRetrospectiveConfirmer
  /** Checks the named records and reads their titles. */
  resolveReferences: ProjectRetrospectiveReferenceResolver
}

/**
 * Reads a Project's retrospective.
 *
 * @param store - Retrospective persistence.
 * @param scope - Authorized Team and Project.
 * @param viewer - What the caller may do, decided by the route.
 * @returns The response, with `null` before anyone saved a retrospective.
 */
export async function readProjectRetrospectiveUseCase<TCallerCheck, TAudit>(
  store: ProjectRetrospectiveStore<TCallerCheck, TAudit>,
  scope: ProjectRetrospectiveScope,
  viewer: ProjectRetrospectiveViewerCapabilities,
): Promise<ProjectRetrospectiveResponse> {
  return { teamId: scope.teamId, projectId: scope.projectId, retrospective: await store.get(scope), viewer }
}

/**
 * Replaces a Project's retrospective. A save that confirms it records the caller and the time;
 * a save that does not returns it to a draft.
 *
 * @param store - Retrospective persistence.
 * @param scope - Authorized Team and Project.
 * @param body - Untrusted body with `expectedRevision` and `retrospective`.
 * @param mutation - Save time, caller fences, audit context, confirmer, and reference resolver.
 * @returns The stored retrospective.
 * @throws ProjectDataError 400 for an invalid body or reference, and 409 for a stale revision.
 */
export async function saveProjectRetrospectiveUseCase<TCallerCheck, TAudit>(
  store: ProjectRetrospectiveStore<TCallerCheck, TAudit>,
  scope: ProjectRetrospectiveScope,
  body: unknown,
  mutation: SaveProjectRetrospectiveMutation<TCallerCheck, TAudit>,
): Promise<ProjectRetrospective> {
  const expectedRevision = isRecord(body) ? body.expectedRevision : undefined
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new ProjectDataError(400, 'InvalidProjectRetrospective', 'expectedRevision must be a non-negative integer.')
  }
  const parsed = parseProjectRetrospectiveInput(isRecord(body) ? body.retrospective : undefined)
  if (!parsed.ok) throw new ProjectDataError(400, 'InvalidProjectRetrospective', parsed.message)
  const input = parsed.value
  if (input.unfinishedWorkItems.some((item) => item.destinationProjectId === scope.projectId)) {
    throw new ProjectDataError(400, 'InvalidProjectRetrospective', 'A Work Item cannot move to the Project being closed.')
  }
  const previous = await store.get(scope)
  if ((previous?.revision ?? 0) !== expectedRevision) {
    throw new ProjectDataError(409, 'ProjectRetrospectiveConflict', 'The retrospective changed. Reload and try again.')
  }
  const evidence = uniqueEvidence(input.lessons.flatMap((lesson) => lesson.evidence))
  // A row saved before keeps its snapshot while its decision is unchanged: once the Work Item was
  // moved or cancelled as recorded, it is no longer an unfinished item of this Project to resolve.
  const kept = new Map((previous?.unfinishedWorkItems ?? []).map((item) => [item.workItemId, item]))
  const keptTitle = (item: (typeof input.unfinishedWorkItems)[number]) => {
    const stored = kept.get(item.workItemId)
    return stored && stored.disposition === item.disposition && stored.destinationProjectId === item.destinationProjectId
      ? stored.title
      : undefined
  }
  const changed = input.unfinishedWorkItems.filter((item) => keptTitle(item) === undefined)
  const references = await mutation.resolveReferences({
    evidence,
    workItemIds: changed.map((item) => item.workItemId),
    destinationProjectIds: [...new Set(changed.flatMap((item) =>
      item.destinationProjectId === undefined ? [] : [item.destinationProjectId]))],
  })
  const next: ProjectRetrospective = {
    teamId: scope.teamId,
    projectId: scope.projectId,
    status: input.confirmed ? 'confirmed' : 'draft',
    summary: input.summary,
    lessons: input.lessons.map((lesson) => ({
      ...lesson,
      evidence: lesson.evidence.map((ref) => ({ ...ref, label: requireLabel(references.evidenceLabels, `${ref.kind}:${ref.id}`, ref.id) })),
    })),
    unfinishedWorkItems: input.unfinishedWorkItems.map((item) => ({
      ...item,
      title: keptTitle(item) ?? requireLabel(references.workItemTitles, item.workItemId, item.workItemId),
    })),
    revision: expectedRevision + 1,
    updatedAt: mutation.now,
    ...(input.confirmed ? { confirmedAt: mutation.now, confirmedBy: mutation.confirmer } : {}),
  }
  return await store.save({
    ...scope,
    previous,
    next,
    callerAuthorization: mutation.callerAuthorization,
    auditContext: mutation.auditContext,
  })
}

/**
 * Drops repeated citations of the same record across lessons.
 *
 * @param refs - Every citation.
 * @returns Each record once, in first-cited order.
 */
function uniqueEvidence(refs: readonly ProjectRetrospectiveEvidenceRef[]): ProjectRetrospectiveEvidenceRef[] {
  const seen = new Map<string, ProjectRetrospectiveEvidenceRef>()
  for (const ref of refs) seen.set(`${ref.kind}:${ref.id}`, seen.get(`${ref.kind}:${ref.id}`) ?? ref)
  return [...seen.values()]
}

/**
 * Reads a title the resolver must have returned and turns it into the stored snapshot.
 *
 * @param labels - Titles from the resolver.
 * @param key - Record key.
 * @param recordId - Record ID, kept when the title has nothing printable.
 * @returns The snapshot label.
 * @throws ProjectDataError 400 when the resolver did not resolve the record.
 */
function requireLabel(labels: ReadonlyMap<string, string>, key: string, recordId: string): string {
  const title = labels.get(key)
  if (title === undefined) throw new ProjectDataError(400, 'InvalidProjectRetrospective', 'A named record is not part of this Project.')
  return toProjectRetrospectiveLabel(title) || recordId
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
