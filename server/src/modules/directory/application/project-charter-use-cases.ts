import type { ProjectCharter, ProjectCharterPerson, ProjectCharterState } from '@mukuroji/contracts'
import {
  createProjectCharter,
  decideProjectLifecycleTransition,
  readProjectCharterUpdate,
  readProjectLifecycleTransition,
  type StoredProjectLifecycleState,
} from '../domain/project-charter'
import { ProjectDataError } from '../project-data-error'

/** Identifies one Team-owned Project inside a Workspace. */
export type ProjectCharterScope = {
  /** Workspace directory that owns the Project. */
  workspaceId: string
  /** Team that owns the Project. */
  teamId: string
  /** Project identifier. */
  projectId: string
}

/**
 * Commit-time proof that the caller is still authorized as it was when the route checked it.
 *
 * The fences fail the write when the caller's membership, Project role, or Enterprise grants
 * change between the authorization check and the commit.
 */
export type ProjectCharterCallerAuthorization<TFence> = {
  /** Member key whose membership the fences pin, when the caller is a Workspace member. */
  memberKey?: string
  /** Opaque condition checks committed with the write. */
  fences: readonly TFence[]
}

/**
 * Charter persistence required by the use cases.
 *
 * `TFence` is an opaque commit-time proof built by the person resolver or the caller
 * authorization and checked by the store in the same transaction; `TAudit` is the audit context
 * the inbound adapter captured.
 */
export type ProjectCharterStore<TFence, TAudit> = {
  /** Strongly reads the charter and lifecycle state. */
  getProjectCharter(workspaceId: string, teamId: string, projectId: string): Promise<ProjectCharterState>
  /** Replaces the charter in one transaction that also checks every person fence. */
  updateProjectCharter(
    workspaceId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
    charter: ProjectCharter,
    auditContext: TAudit,
    personFences: TFence[],
    authorizationFences: TFence[],
  ): Promise<ProjectCharterState>
  /** Stores an already decided lifecycle state, guarded by the same revision. */
  transitionProjectLifecycle(
    workspaceId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
    state: StoredProjectLifecycleState,
    auditContext: TAudit,
    authorizationFences: TFence[],
  ): Promise<ProjectCharterState>
}

/** A charter person resolved to an active Workspace member. */
export type ResolvedProjectCharterPerson<TFence> = {
  /** Display snapshot stored on the charter. */
  person: ProjectCharterPerson
  /** Proof that the member is still active when the charter write commits. */
  fence?: TFence
}

/** Ports used by the charter update use case. */
export type UpdateProjectCharterPorts<TFence, TAudit> = {
  /** Charter persistence. */
  store: ProjectCharterStore<TFence, TAudit>
  /**
   * Resolves a member key to an active Workspace member.
   * Rejects with `ProjectCharterPersonInactive` when the member is not active.
   */
  resolvePerson(workspaceId: string, userId: string): Promise<ResolvedProjectCharterPerson<TFence>>
  /** Best-effort projection of the committed charter into Workspace search. */
  projectSearchDocument(workspaceId: string, state: ProjectCharterState): Promise<void>
  /** Fences of the caller's authorization, committed with the charter. */
  callerAuthorization: ProjectCharterCallerAuthorization<TFence>
}

/**
 * Validates and stores a complete charter replacement.
 *
 * The owner and sponsor are resolved to active members, and their membership fences commit with
 * the charter, so a deactivation that lands after the read cannot be saved as owner or sponsor.
 * The caller's authorization fences commit with it too, so a revoked grant cannot still write.
 *
 * @param ports - Persistence, person resolution, search projection, and caller fences.
 * @param scope - Project whose charter is replaced; the caller already authorized it.
 * @param body - Untrusted request body.
 * @param auditContext - Builds the audit context of the request.
 * @param precedent - Past Project a new Project is created from; omitted, the stored precedent is
 *   kept. With `keepStoredPeople`, an owner or sponsor that is already the stored one keeps its
 *   stored snapshot instead of being resolved again, so linking a precedent to a charter members
 *   saved does not re-check people nobody named in this write.
 * @returns The committed charter state.
 */
export async function updateProjectCharterUseCase<TFence, TAudit>(
  ports: UpdateProjectCharterPorts<TFence, TAudit>,
  scope: ProjectCharterScope,
  body: unknown,
  auditContext: (update: Record<string, unknown>) => TAudit,
  precedent?: { projectId: string; keepStoredPeople?: boolean },
): Promise<ProjectCharterState> {
  const update = readProjectCharterUpdate(body)
  if (!update.ok) throw new ProjectDataError(400, update.code, update.message)
  // Only a Project created from a precedent names one; an ordinary edit keeps what is stored. The
  // write is compare-and-swap on the revision, so the value read here is the one being replaced.
  const stored = precedent === undefined || precedent.keepStoredPeople === true
    ? (await ports.store.getProjectCharter(scope.workspaceId, scope.teamId, scope.projectId)).charter
    : undefined
  const precedentProjectId = precedent?.projectId ?? stored?.precedentProjectId
  const kept = precedent?.keepStoredPeople === true ? stored : undefined
  /**
   * Resolves one charter person, keeping the stored snapshot when the caller asked for it.
   *
   * @param userId - Member key from the update.
   * @param storedPerson - The same role's person on the stored charter, when kept.
   * @returns The resolved person, or nothing when the update names none.
   */
  const resolve = async (
    userId: string | undefined,
    storedPerson: ProjectCharterPerson | undefined,
  ): Promise<ResolvedProjectCharterPerson<TFence> | undefined> => {
    if (userId === undefined) return undefined
    if (storedPerson !== undefined && storedPerson.userId === userId) return { person: storedPerson }
    return await ports.resolvePerson(scope.workspaceId, userId)
  }
  const [owner, sponsor] = await Promise.all([
    resolve(update.value.ownerUserId, kept?.owner),
    resolve(update.value.sponsorUserId, kept?.sponsor),
  ])
  const charter = createProjectCharter(update.value, {
    ...(owner === undefined ? {} : { owner: owner.person }),
    ...(sponsor === undefined ? {} : { sponsor: sponsor.person }),
  }, precedentProjectId)
  // One fence per member: DynamoDB rejects a transaction naming one item twice. The caller's own
  // membership fence already pins the caller as an active member, so it covers the caller as a
  // charter person too.
  const callerMemberKey = ports.callerAuthorization.memberKey === undefined
    ? undefined
    : normalizeCharterMemberKey(ports.callerAuthorization.memberKey)
  const personFences = [...new Map(
    [owner, sponsor].flatMap((resolved) => {
      if (resolved?.fence === undefined) return []
      const memberKey = normalizeCharterMemberKey(resolved.person.userId)
      return memberKey === callerMemberKey ? [] : [[memberKey, resolved.fence] as const]
    }),
  ).values()]
  const state = await ports.store.updateProjectCharter(
    scope.workspaceId,
    scope.teamId,
    scope.projectId,
    update.value.expectedRevision,
    charter,
    auditContext({
      teamId: scope.teamId,
      projectId: scope.projectId,
      ...update.value,
      ...(precedent ? { precedentProjectId: precedent.projectId } : {}),
    }),
    personFences,
    [...ports.callerAuthorization.fences],
  )
  await ports.projectSearchDocument(scope.workspaceId, state)
  return state
}

/**
 * Normalizes a member key the way Workspace membership rows are keyed.
 *
 * @param memberKey - Member key from a person or the caller.
 * @returns The key used to tell whether two fences name the same membership row.
 */
function normalizeCharterMemberKey(memberKey: string) {
  return memberKey.trim().toLowerCase()
}

/** Ports used by the lifecycle transition use case. */
export type TransitionProjectLifecyclePorts<TFence, TAudit> = {
  /** Charter persistence. */
  store: Pick<ProjectCharterStore<TFence, TAudit>, 'getProjectCharter' | 'transitionProjectLifecycle'>
  /** Rejects when the caller may not approve or reject a proposed Project. */
  requireProposalDecision(): void
  /** Fences of the caller's authorization, committed with the transition. */
  callerAuthorization: ProjectCharterCallerAuthorization<TFence>
}

/**
 * Moves a Project to another lifecycle state.
 *
 * Deciding on a `proposed` Project is the approval step and needs its own permission. The store
 * guards the write with the revision the decision was based on and with the caller's
 * authorization fences.
 *
 * @param ports - Persistence, the proposal-decision permission check, and caller fences.
 * @param scope - Project to move; the caller already authorized managing it.
 * @param body - Untrusted request body.
 * @param auditContext - Builds the audit context of the request.
 * @returns The committed charter state.
 */
export async function transitionProjectLifecycleUseCase<TFence, TAudit>(
  ports: TransitionProjectLifecyclePorts<TFence, TAudit>,
  scope: ProjectCharterScope,
  body: unknown,
  auditContext: (transition: Record<string, unknown>) => TAudit,
): Promise<ProjectCharterState> {
  const transition = readProjectLifecycleTransition(body)
  if (!transition.ok) throw new ProjectDataError(400, transition.code, transition.message)
  const current = await ports.store.getProjectCharter(scope.workspaceId, scope.teamId, scope.projectId)
  if (current.lifecycleState === 'proposed') ports.requireProposalDecision()
  const decision = decideProjectLifecycleTransition(current, transition.value)
  if (!decision.ok) throw new ProjectDataError(409, decision.code, decision.message)
  return await ports.store.transitionProjectLifecycle(
    scope.workspaceId,
    scope.teamId,
    scope.projectId,
    transition.value.expectedRevision,
    decision.to,
    auditContext({ teamId: scope.teamId, projectId: scope.projectId, ...transition.value }),
    [...ports.callerAuthorization.fences],
  )
}
