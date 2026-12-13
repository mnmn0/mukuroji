import { WORK_ITEM_HIERARCHY_MAX_ITEMS } from '@mukuroji/contracts'
import type {
  PartialRead,
  PrecedentProcedureWorkItem,
  PrecedentWorkItemsRead,
  ProcedureMemberSource,
  ProcedureUpdateSource,
  ProjectPrecedentReader,
} from '../../modules/precedent-search'
import { ProjectDataError } from '../../modules/directory'
import { currentWorkItemWebLinks, type TeamIssueResponseItem, WorkItemConfigurationError } from '../../modules/work-items'
import { mapInOrderWithConcurrency } from '../shared/agent-run-access'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import {
  canAccessAssignedProject,
  hasEnterprisePermissionAtResource,
  requireTeamPermission,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { createProjectReadCheck, readSummaryWorkItems } from '../shared/team-project-read'
import { readTeamWorkItemHierarchy } from '../shared/work-item-hierarchy'
import { listPlanningUpdatesAsPrincipal } from './planning-routes'
import { hasEnterpriseProjectRead, isHiddenOrMissing } from './precedent-search-reader'

/** Work Item links read at the same time for one procedure. */
const LINK_READ_CONCURRENCY = 8

/** Caller's Team context at viewer level. */
type TeamContext = Awaited<ReturnType<typeof requireTeamPermission>>

/** Options of {@link createProjectPrecedentReader}. */
export type ProjectPrecedentReaderOptions = {
  /**
   * Work Items the Team may have past the usual hierarchy limit and still have its WBS read; a
   * read that needs them says so.
   */
  hierarchyAllowance?: number
}

/**
 * Creates the reads a past Project's procedure needs, bound to one caller and Project (#865).
 *
 * `requireProject` authorizes the caller: a Team the caller cannot read answers 403; a Project
 * outside the Team and a Project the caller may not see both answer 404, so the response does not
 * reveal which Projects exist. The other reads use the Team context it resolved.
 *
 * @param principal - Caller.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param options - How far past the usual hierarchy limit the WBS may still be read.
 * @returns Reads limited to what the caller may see.
 */
export function createProjectPrecedentReader(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
  options: ProjectPrecedentReaderOptions = {},
): ProjectPrecedentReader {
  const workspaceId = principal.directoryId
  const scope = { workspaceId, teamId, projectId }
  let authorized: TeamContext | undefined
  /** Returns the Team context resolved by `requireProject`, which must run first. */
  const requireContext = (): TeamContext => {
    if (!authorized) throw new Error('The Project must be authorized before its records are read.')
    return authorized
  }
  return {
    /** Authorizes the caller at the Team and the Project. */
    async requireProject() {
      const context = await requireTeamPermission(principal, teamId, 'viewer')
      const project = context.team.projects.find((candidate) => candidate.id === projectId)
      if (
        !project ||
        !canAccessAssignedProject(principal, context, projectId, 'viewer') ||
        !hasEnterpriseProjectRead(principal, teamId, projectId)
      ) {
        throw new ProjectDataError(404, 'ProjectNotFound', `Project "${projectId}" was not found.`)
      }
      authorized = context
      return { name: project.name, ...(project.lifecycleState ? { lifecycleState: project.lifecycleState } : {}) }
    },
    /** Reads the Project's charter from the directory. */
    readCharter() {
      requireContext()
      return workspaceDependencies.projectDirectory.getProjectCharter(workspaceId, teamId, projectId)
    },
    /** Reads the Project's saved retrospective. */
    async readRetrospective() {
      requireContext()
      return (await workItemDependencies.projectRetrospectives.get(scope)) ?? undefined
    },
    /** Lists the Project's decisions with whether each was withdrawn. */
    async listDecisions() {
      requireContext()
      return (await workItemDependencies.projectDecisionLogs.list(scope)).map((decision) => ({
        id: decision.id,
        title: decision.title,
        ...(decision.rationale ? { rationale: decision.rationale } : {}),
        decidedAt: decision.decidedAt,
        relatedWorkItemIds: decision.relatedWorkItemIds ?? [],
        deciderKeys: decision.deciderMemberIds ?? [],
        withdrawn: decision.status === 'withdrawn',
      }))
    },
    /** Lists the Project's risks, issues, and change requests. */
    async listStumbles() {
      requireContext()
      return (await workItemDependencies.projectRaidLogs.list(scope)).map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        ...(entry.response ? { response: entry.response } : {}),
        createdAt: entry.createdAt,
        relatedWorkItemIds: entry.relatedWorkItemIds ?? [],
        ...(entry.ownerMemberId ? { ownerKey: entry.ownerMemberId } : {}),
      }))
    },
    /** Reads the Project's latest status updates the caller can see. */
    readUpdates(limit) {
      requireContext()
      return readProjectUpdates(principal, teamId, projectId, limit)
    },
    /** Reads the Project's readable Work Items in WBS order. */
    readWorkItems() {
      return readProjectWorkItems(principal, requireContext(), projectId, options.hierarchyAllowance ?? 0)
    },
    /**
     * Reads the current links of the given Work Items.
     *
     * Each Work Item is read again after its links, so a Work Item moved out of the Project (or
     * deleted, recreated, or archived) since the list was read gives no links: a link added after
     * such a move is never shown here.
     */
    async readLinks(workItems) {
      requireContext()
      const entries = await mapInOrderWithConcurrency(workItems, LINK_READ_CONCURRENCY, async (workItem) => {
        const state = await workItemDependencies.workItemWebLinks.get(workspaceId, teamId, workItem.id)
        const inProject = await isStillInProject(workspaceId, teamId, projectId, workItem)
        const current = inProject ? currentWorkItemWebLinks(state, workItem.createdAt).links : []
        const links = current.map((link) => ({ url: link.url, ...(link.title ? { title: link.title } : {}) }))
        return [workItem.id, links] as const
      })
      return new Map(entries)
    },
    /** Reads the Workspace's members, deactivated ones included. */
    readMembers() {
      requireContext()
      return readMembers(workspaceId)
    },
  }
}

/**
 * Tells whether a Work Item is still the same, unarchived Work Item of the Project.
 *
 * @param workspaceId - Workspace ID.
 * @param teamId - Team that owns the Work Item.
 * @param projectId - Project the procedure is for.
 * @param workItem - Work Item as the procedure read it.
 * @returns Whether a strongly consistent read still finds it in the Project.
 */
async function isStillInProject(
  workspaceId: string,
  teamId: string,
  projectId: string,
  workItem: PrecedentProcedureWorkItem,
): Promise<boolean> {
  try {
    const { issue } = await workItemDependencies.teamIssues.getTeamIssueDetail(workspaceId, teamId, workItem.id, {
      consistentIssueRead: true,
      includeEvents: false,
    })
    return issue.createdAt === workItem.createdAt && issue.assignedProjectId === projectId && issue.archivedAt === undefined
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 404) return false
    throw error
  }
}

/** Reads of the Project's Work Item list and WBS tried until both name the same Work Items. */
const PROJECT_WORK_ITEM_READ_ATTEMPTS = 2

/** One Work Item's place in the Team's WBS, as the procedure orders Work Items by. */
type WorkItemOrderNode = {
  /** The Work Item. */
  workItemId: string
  /** Its parent in the WBS, or `null` for a root. */
  parentWorkItemId: string | null
  /** Its WBS number; empty when the WBS could not be read. */
  wbsNumber: string
}

/**
 * Tells whether the Project's Work Item list and its WBS name the same Work Items.
 *
 * @param byId - Readable Work Items of the Project from the list, by ID.
 * @param nodes - Readable Work Items of the Project from the WBS.
 * @returns Whether every Work Item is in both reads.
 */
function namesSameWorkItems(byId: ReadonlyMap<string, TeamIssueResponseItem>, nodes: readonly WorkItemOrderNode[]) {
  const inWbs = new Set(nodes.map((node) => node.workItemId))
  return inWbs.size === byId.size && [...byId.keys()].every((id) => inWbs.has(id))
}

/**
 * Tells whether two reads of the Project's Work Item list hold the same Work Items at the same
 * revisions, so nothing that the procedure takes from the list changed between them.
 *
 * @param before - Readable Work Items of the first read, by ID.
 * @param after - Readable Work Items of the second read, by ID.
 * @returns Whether both reads hold the same Work Items unchanged.
 */
function listsMatch(
  before: ReadonlyMap<string, TeamIssueResponseItem>,
  after: ReadonlyMap<string, TeamIssueResponseItem>,
) {
  return before.size === after.size &&
    [...after.values()].every((issue) => before.get(issue.id)?.revision === issue.revision)
}

/**
 * Reads the Project's Work Items in WBS order.
 *
 * When the Team is too large for its WBS to be read at once, the Work Items are read without it
 * and each becomes its own step; when even that is too large, the procedure has no steps. Both
 * mark the procedure incomplete.
 *
 * @param principal - Caller.
 * @param context - Caller's Team context at viewer level.
 * @param projectId - Project ID.
 * @param hierarchyAllowance - Work Items the Team may have past the usual hierarchy limit.
 * @returns The Work Items as the procedure reads them, whether some were left out, and whether
 *   the WBS needed the allowance.
 */
async function readProjectWorkItems(
  principal: WorkspacePrincipal,
  context: TeamContext,
  projectId: string,
  hierarchyAllowance: number,
): Promise<PrecedentWorkItemsRead & { value: PrecedentProcedureWorkItem[] }> {
  const canRead = createProjectReadCheck(principal, context)
  /** Whether a Work Item belongs to the Project and the caller may read it. */
  const isReadable = (issue: TeamIssueResponseItem) => issue.assignedProjectId === projectId && canRead(projectId)
  // Without Work Item access to this Project, the Team's Work Items are not read at all.
  if (!canRead(projectId)) return { value: [], incomplete: false }
  /** Reads the Team's current relation graph revision, which every parent change moves. */
  const readGraphRevision = async () => {
    const { workItemConfigurations } = workItemDependencies
    return workItemConfigurations.getRelationGraphRevision
      ? await workItemConfigurations.getRelationGraphRevision(principal.directoryId, context.team.id)
      : (await workItemConfigurations.listRelationGraph(principal.directoryId, context.team.id)).graphRevision
  }
  /**
   * Reads the Team's WBS for a Team of at most `maxItems` Work Items, and whether no parent
   * changed after the revision the WBS was read at, so its parents are of one moment. A revision
   * read that fails for now answers 503 like a WBS read does, so the procedure is incomplete; a
   * stored graph that cannot be read is rethrown as it is.
   */
  const readNodes = async (maxItems: number) => {
    try {
      const hierarchy = await readTeamWorkItemHierarchy(principal.directoryId, context.team.id, isReadable, maxItems)
      return { nodes: hierarchy.nodes, settled: (await readGraphRevision()) === hierarchy.graphRevision }
    } catch (error) {
      // Only a read that failed for now makes the procedure incomplete; a stored graph that cannot
      // be read, such as an unknown schema version, fails the request closed.
      if (!(error instanceof WorkItemConfigurationError) || error.code !== 'WorkItemRelationGraphUnavailable') throw error
      throw new ProjectDataError(503, error.code, error.message)
    }
  }
  let byId = new Map<string, TeamIssueResponseItem>()
  let nodes: WorkItemOrderNode[] = []
  let incomplete = false
  let beyondHierarchyLimit = false
  /** Reads the Project's readable Work Items from the list, by ID; undefined when it is too large. */
  const readList = async () => {
    try {
      const issues = await readSummaryWorkItems(principal, context, (assigned) => assigned === projectId)
      return new Map(issues.filter(isReadable).map((issue) => [issue.id, issue]))
    } catch (error) {
      if (error instanceof ProjectDataError && error.status === 413) return undefined
      throw error
    }
  }
  // The list and the WBS are separate reads, so a Work Item moved between them can be in one only,
  // and one renamed and moved between them would pair its old title with its new parent. The list
  // is read again after the WBS: the procedure is complete only when both lists hold the same Work
  // Items at the same revisions, no parent moved after the WBS was read, and the WBS names exactly
  // them. One retry covers a change that landed between the reads, and a lasting difference marks
  // the procedure incomplete.
  for (let attempt = 1; attempt <= PROJECT_WORK_ITEM_READ_ATTEMPTS; attempt += 1) {
    const before = await readList()
    if (!before) return { value: [], incomplete: true }
    byId = before
    incomplete = false
    beyondHierarchyLimit = false
    let settled = false
    try {
      let read: Awaited<ReturnType<typeof readNodes>>
      try {
        read = await readNodes(WORK_ITEM_HIERARCHY_MAX_ITEMS)
      } catch (error) {
        if (!(error instanceof ProjectDataError) || error.status !== 413 || hierarchyAllowance <= 0) throw error
        read = await readNodes(WORK_ITEM_HIERARCHY_MAX_ITEMS + hierarchyAllowance)
        beyondHierarchyLimit = true
      }
      nodes = read.nodes
      settled = read.settled
    } catch (error) {
      if (!(error instanceof ProjectDataError) || (error.status !== 413 && error.status !== 503)) throw error
      incomplete = true
      nodes = [...byId.values()].map((issue) => ({ workItemId: issue.id, parentWorkItemId: null, wbsNumber: '' }))
      break
    }
    const after = await readList()
    if (!after) return { value: [], incomplete: true }
    const unchanged = listsMatch(before, after)
    byId = after
    // A parent change does not move a Work Item's revision, so the graph revision covers moves.
    if (settled && unchanged && namesSameWorkItems(byId, nodes)) break
    incomplete = attempt === PROJECT_WORK_ITEM_READ_ATTEMPTS
    if (incomplete) beyondHierarchyLimit = false
  }
  const workItems = nodes.flatMap((node): PrecedentProcedureWorkItem[] => {
    const issue = byId.get(node.workItemId)
    if (!issue) return []
    return [{
      id: issue.id,
      title: issue.title,
      createdAt: issue.createdAt,
      parentId: node.parentWorkItemId !== null && byId.has(node.parentWorkItemId) ? node.parentWorkItemId : null,
      wbsNumber: node.wbsNumber,
      statusCategory: issue.statusCategory,
      ...(issue.actualStartDate ? { actualStartDate: issue.actualStartDate } : {}),
      ...(issue.actualEndDate ? { actualEndDate: issue.actualEndDate } : {}),
      assigneeKey: issue.assigneeUserId,
      ...(issue.assigneeName ? { assigneeName: issue.assigneeName } : {}),
      contributorKeys: (issue.contributorAssignments ?? []).flatMap((assignment) =>
        assignment.memberUserId ? [assignment.memberUserId] : []),
      hasAcceptanceCriteria: (issue.acceptanceCriteria?.length ?? 0) > 0,
      calendarPolicy: issue.schedule.calendarPolicy,
    }]
  })
  return { value: workItems, incomplete, ...(beyondHierarchyLimit ? { beyondHierarchyLimit } : {}) }
}

/**
 * Reads the Project's latest status updates the caller can see.
 *
 * A Project the caller cannot read updates of, or one that has none, gives no updates. Only the
 * Project's own Team is read, so the size of other Teams does not fail the procedure.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @param limit - Most updates read, newest first.
 * @returns The updates, and whether older ones were left out.
 */
async function readProjectUpdates(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
  limit: number,
): Promise<PartialRead<ProcedureUpdateSource[]>> {
  // The status-update API needs `planning.read`; the procedure route is authorized with
  // `projects.read`, so an Enterprise reader without it sees no updates.
  if (principal.enterprisePermissions !== undefined && !hasEnterprisePermissionAtResource(principal, 'planning.read', {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: projectId,
    parentTeamId: teamId,
  })) {
    return { value: [], incomplete: false }
  }
  try {
    const { page } = await listPlanningUpdatesAsPrincipal(principal, {
      target: { type: 'project', teamId, projectId },
      limit,
    })
    const updates = page.updates.map((update): ProcedureUpdateSource => ({
      id: update.id,
      createdAt: update.createdAt,
      health: update.health,
      summary: update.summary,
    }))
    return { value: updates, incomplete: page.nextCursor !== undefined }
  } catch (error) {
    if (isHiddenOrMissing(error)) return { value: [], incomplete: false }
    // The update read authorizes against the Project's Work Items; too many to read leaves the
    // updates out and marks the procedure incomplete instead of failing it.
    if (hasStatus(error, 413)) return { value: [], incomplete: true }
    throw error
  }
}

/**
 * Reads the Workspace's members, deactivated ones included, so the procedure can tell who is still here.
 *
 * @param workspaceId - Workspace ID.
 * @returns Members by lower-cased member key.
 */
async function readMembers(workspaceId: string): Promise<Map<string, ProcedureMemberSource>> {
  const { workspaceAccess } = workspaceDependencies
  const members = workspaceAccess.listMembers
    ? await workspaceAccess.listMembers(workspaceId)
    : await workspaceAccess.listActiveMembers(workspaceId)
  const now = Date.now()
  return new Map(members.map((member) => {
    const expired = member.accessExpiresAt !== undefined && Date.parse(member.accessExpiresAt) <= now
    const name = member.name?.trim()
    return [member.memberKey.trim().toLowerCase(), {
      ...(name ? { name } : {}),
      active: member.status === 'active' && !expired,
    }] as const
  }))
}

/**
 * Reports whether an error carries an HTTP status.
 *
 * @param error - Error from a read.
 * @param status - HTTP status to look for.
 * @returns Whether the error has that status.
 */
function hasStatus(error: unknown, status: number): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === status
}
