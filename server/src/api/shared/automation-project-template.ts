import {
  createWorkItemHierarchyRankBetween,
  DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
  WORK_ITEM_HIERARCHY_MAX_ITEMS,
  type AutomationProjectTemplateApplicationPreview,
  type AutomationProjectTemplateDependency,
  type AutomationProjectTemplateMilestone,
  type AutomationProjectTemplatePayload,
  type AutomationProjectTemplatePreviewError,
  type AutomationProjectTemplateWorkItem,
  type AutomationTemplateApplication,
  type AutomationTemplateApplicationTarget,
  type DateRangeWorkItemSchedule,
  type PlanningDateRange,
  type PlanningEntity,
  type PlanningWorkItemSummary,
  type WorkItemScheduleCalendarPolicy,
} from '@mukuroji/contracts'
import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { ProjectDataError } from '../../modules/directory'
import {
  calculateWorkItemScheduleEndDate,
  createTeamIssueAuditEntityId,
  isTeamIssueNotFoundError,
  WorkItemScheduleError,
  type CreateTeamIssueRequestBody,
} from '../../modules/work-items'
import {
  assertWorkItemChildTypeAllowed,
  createWorkItemConfigurationGuardConditionChecks,
  WorkItemConfigurationError,
} from '../../modules/work-items/work-item-configuration'
import { AutomationError } from '../../modules/automation'
import { createAuditEventId } from '../../modules/audit'
import {
  PlanningError,
  type PlanningEntityCreation,
  type PlanningWorkItemState,
} from '../../modules/planning'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { workItemDependencies, workspaceDependencies } from './app-dependencies'
import { projectCreatedWorkItemSearchDocumentBestEffort } from './search-access'
import {
  createPlanningCallerAuthorizationConditionChecks,
  readPlanningWorkItemState,
  requirePlanningWorkItemEndpointPermission,
} from './planning-access'
import { createPlanningEntityAuditTransaction } from './planning-entity-audit'
import {
  requirePlanningActiveOwner,
  requirePlanningEntityPermission,
  requirePlanningScopePermission,
} from './planning-scope-access'
import {
  createApiMutationContext,
  getEffectiveProjectScopeAccessList,
  hasEnterprisePermissionAtResource,
  type WorkspacePrincipal,
} from './project-access'
import {
  normalizeTeamIssueInput,
  requireAssignedProjectAcceptsNewWorkItems,
} from './work-item-access'
import {
  getWorkItemConfigurationTableName,
  AUTOMATION_WORKFLOW_RULE_PRINCIPAL,
  prepareConfiguredCreateWorkItem,
} from './work-item-configuration'
import { requireActiveWorkspaceAssignee, type TeamPermissionReadContext } from './workspace-access'

/** One Project template Work Item placed on real dates, in parent-before-child order. */
export type ExpandedProjectTemplateWorkItem = {
  /** Zero-based position in the depth-first expansion; stable for one template version. */
  index: number
  /** Expansion index of the parent Work Item, or undefined for a top-level item. */
  parentIndex?: number
  /** WBS number in the template outline, such as `1` or `2.3`. */
  wbsNumber: string
  /** Title of the Work Item to create. */
  title: string
  /** Date-range schedule counted in working days from the Project start date. */
  schedule: DateRangeWorkItemSchedule
}

/**
 * Places a Project template's WBS on real dates.
 *
 * A start offset of `n` puts the Work Item on the `(n + 1)`th working day on or after the Project
 * start date, and its end is the last of `durationWorkingDays` working days from there. Working
 * days follow the given calendar, which is the target Team's calendar when a template is
 * applied, and every Work Item keeps a copy of it.
 *
 * @param workItems - Top-level template Work Items with their children.
 * @param startDate - Project start date in `YYYY-MM-DD` form.
 * @param calendarPolicy - Working calendar that counts the days; defaults to Monday to Friday
 *   without holidays.
 * @returns Every Work Item in depth-first order, parents before their children.
 */
export function expandProjectTemplateWorkItems(
  workItems: readonly AutomationProjectTemplateWorkItem[],
  startDate: string,
  calendarPolicy: WorkItemScheduleCalendarPolicy = DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
): ExpandedProjectTemplateWorkItem[] {
  const expanded: ExpandedProjectTemplateWorkItem[] = []
  const visit = (items: readonly AutomationProjectTemplateWorkItem[], parentIndex?: number) => {
    const prefix = parentIndex === undefined ? '' : `${expanded[parentIndex]?.wbsNumber ?? ''}.`
    for (const [position, item] of items.entries()) {
      const itemStartDate = calculateWorkItemScheduleEndDate(
        startDate,
        item.startOffsetWorkingDays + 1,
        calendarPolicy,
      )
      const index = expanded.length
      expanded.push({
        index,
        ...(parentIndex === undefined ? {} : { parentIndex }),
        wbsNumber: `${prefix}${position + 1}`,
        title: item.title,
        schedule: {
          mode: 'date-range',
          calendarPolicy: structuredClone(calendarPolicy),
          startDate: itemStartDate,
          endDate: calculateWorkItemScheduleEndDate(
            itemStartDate,
            item.durationWorkingDays,
            calendarPolicy,
          ),
          durationDays: item.durationWorkingDays,
        },
      })
      if (item.children) visit(item.children, index)
    }
  }
  visit(workItems)
  return expanded
}

/**
 * Reads the Project start date a WBS template application needs.
 *
 * @param startDate - Start date from the application target.
 * @returns The start date.
 * @throws AutomationError when the target has no start date.
 */
export function requireProjectTemplateStartDate(startDate: string | undefined): string {
  if (!startDate) {
    throw new AutomationError(
      'invalid-input',
      'AutomationProjectTemplateStartDateRequired',
      'A Project start date is required to apply a template with Work Items.',
    )
  }
  return startDate
}

/**
 * Checks that every template Work Item can be created in the Team before anything is written.
 *
 * The check uses the Team's current Work Item configuration, so a required custom field, an
 * unusable default type, or a type that cannot be a child of its parent's type fails the
 * application before the Project exists.
 *
 * @param principal - Workspace administrator applying the template.
 * @param teamId - Team that receives the Project.
 * @param workItems - Expanded template Work Items.
 * @param report - Receives each problem with the WBS number it belongs to; throwing stops the check.
 */
export async function preflightProjectTemplateWorkItems(
  principal: WorkspacePrincipal,
  teamId: string,
  workItems: readonly ExpandedProjectTemplateWorkItem[],
  report: ProjectTemplateIssueReporter = throwProjectTemplateIssue,
) {
  const team = await readTemplateTargetTeam(principal.directoryId, teamId)
  const configuration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
    principal.directoryId,
    teamId,
  )
  try {
    await requireActiveWorkspaceAssignee(principal.directoryId, principal.userKey)
  } catch (error) {
    report(error)
  }
  const typeIds: unknown[] = []
  for (const workItem of workItems) {
    try {
      const configured = await prepareConfiguredCreateWorkItem(
        principal.directoryId,
        teamId,
        normalizeTeamIssueInput(createTemplateWorkItemBody(principal, workItem), team),
        configuration,
        AUTOMATION_WORKFLOW_RULE_PRINCIPAL,
      )
      typeIds[workItem.index] = configured.workItemTypeId
      const parentTypeId = workItem.parentIndex === undefined ? undefined : typeIds[workItem.parentIndex]
      if (workItem.parentIndex !== undefined && parentTypeId !== undefined) {
        assertWorkItemChildTypeAllowed(configuration.configuration, parentTypeId, configured.workItemTypeId)
      }
    } catch (error) {
      report(error, { wbsNumber: workItem.wbsNumber })
    }
  }
}

/** Work Items a Project template application created, as {@link createProjectTemplateWorkItems} returns them. */
export interface ProjectTemplateWorkItemsResult {
  /** Created Work Item IDs in expansion order, including the deleted ones. */
  workItemIds: string[]
  /** Work Items an earlier attempt created that a member deleted since; they were not created again. */
  deletedIds: ReadonlySet<string>
}

/**
 * Creates a template's Work Items in the new Project, links each child to its parent, and stores
 * sibling ranks in outline order.
 *
 * Each Work Item uses an ID derived from the application and its expansion index. A Work Item
 * that already exists under that ID is reused as is, even if someone edited it in the meantime,
 * and parent links and ranks are set declaratively, so a retried application finishes the
 * remaining work instead of creating duplicates or failing on an edited item.
 *
 * @param c - Hono request context used for audit metadata.
 * @param principal - Workspace administrator applying the template.
 * @param application - Running template application that owns the Project.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project created by the application.
 * @param workItems - Expanded template Work Items in parent-before-child order.
 * @param placementConditionChecks - Further checks every parent link and rank commits with, so a
 *   caller can stop placements once its own record says the work already finished.
 * @param hierarchyReadLimit - Most Work Items the Team's WBS is read with for the ranks; a caller
 *   that may have taken the Team past the usual limit with these Work Items allows for them.
 * @param requireTopLevelRanks - Whether to fail when a top-level Work Item's rank cannot be read,
 *   for example in a Team larger than the read limit, instead of leaving the top-level Work Items
 *   in creation order. Top-level Work Items a member archived or deleted are left out of the
 *   ranks then, so they never block the others. A Work Item an earlier attempt created and a
 *   member deleted since is not created again, and neither it nor its children are placed.
 * @param resumed - Whether an earlier attempt of the application may have created Work Items, as
 *   when its Project already existed; a missing one is then looked up in the audit log first.
 * @returns IDs of the created Work Items in expansion order, and those among them that a member
 *   deleted after an earlier attempt created them.
 * @throws AutomationError `WorkItemHierarchyTooLarge` when `requireTopLevelRanks` is set and the
 *   top-level ranks cannot all be read; a retry creates nothing again and places the rest.
 */
export async function createProjectTemplateWorkItems(
  c: Context,
  principal: WorkspacePrincipal,
  application: Pick<AutomationTemplateApplication, 'id'>,
  teamId: string,
  projectId: string,
  workItems: readonly ExpandedProjectTemplateWorkItem[],
  placementConditionChecks: NonNullable<CreateTeamIssueRequestBody['authorizationConditionChecks']> = [],
  hierarchyReadLimit = WORK_ITEM_HIERARCHY_MAX_ITEMS,
  requireTopLevelRanks = false,
  resumed = false,
): Promise<ProjectTemplateWorkItemsResult> {
  const directoryId = principal.directoryId
  const team = await readTemplateTargetTeam(directoryId, teamId)
  const configuration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
    directoryId,
    teamId,
  )
  // Every write carries the applier's authorization as it is now, so suspending them or revoking
  // a grant midway stops the remaining Work Items and placements.
  const authorizationConditionChecks = await createProjectTemplateWorkItemAuthorizationConditionChecks(principal)
  const createdIds: string[] = []
  // Work Items an earlier attempt created that someone archived since; the WBS no longer has them.
  const archivedIds = new Set<string>()
  // Work Items an earlier attempt created that someone deleted since; they are not created again.
  const deletedIds = new Set<string>()
  for (const workItem of workItems) {
    const idempotencyResourceId = `${application.id}_wbs_${workItem.index}`
    let existing = await readTemplateWorkItem(directoryId, teamId, idempotencyResourceId)
    // On a resume, one missing that an earlier attempt created was deleted since: it is left out
    // before creating it would take the Team's next Work Item number.
    if (!existing && resumed && await wasTemplateWorkItemCreatedBestEffort(c, principal, teamId, idempotencyResourceId)) {
      // A concurrent attempt with the same key may have created it after the first read; only
      // one still missing once its creation's audit event is read was deleted.
      existing = await readTemplateWorkItem(directoryId, teamId, idempotencyResourceId)
      if (!existing) {
        createdIds.push(idempotencyResourceId)
        deletedIds.add(idempotencyResourceId)
        continue
      }
    }
    if (existing) {
      createdIds.push(existing.id)
      if (existing.archivedAt !== undefined) archivedIds.add(existing.id)
      // An earlier attempt may have stopped before projecting it; reading the relations stored
      // now restores the document without erasing relations added since.
      await projectCreatedWorkItemSearchDocumentBestEffort(
        directoryId,
        existing,
        true,
        'template Work Item creation',
        c.req.header('X-Correlation-Id'),
      )
      continue
    }
    const body = normalizeTeamIssueInput(
      {
        ...createTemplateWorkItemBody(principal, workItem),
        assignedProjectId: projectId,
        idempotencyResourceId,
      },
      team,
    )
    const projectFence = await requireAssignedProjectAcceptsNewWorkItems(directoryId, team, projectId)
    // The schedule keeps the Team calendar pinned when the application was reserved, so its
    // working-day offsets and durations keep their template meaning on every retry (ADR 0058).
    const configuredBody = await prepareConfiguredCreateWorkItem(
      directoryId,
      teamId,
      body,
      configuration,
      AUTOMATION_WORKFLOW_RULE_PRINCIPAL,
    )
    let response: Awaited<ReturnType<typeof workItemDependencies.teamIssues.createTeamIssue>>
    try {
      response = await workItemDependencies.teamIssues.createTeamIssue(
        directoryId,
        teamId,
        {
          ...configuredBody,
          ...projectFence,
          authorizationConditionChecks: [
            ...(configuredBody.authorizationConditionChecks ?? []),
            ...authorizationConditionChecks,
          ],
        },
        principal.userKey,
        createApiMutationContext(
          c,
          principal,
          { teamId, applicationId: application.id, ...configuredBody },
          idempotencyResourceId,
        ),
      )
    } catch (error) {
      const conflict = await readTemplateWorkItemCreateConflict(c, principal, teamId, idempotencyResourceId, error)
      if (conflict === undefined) throw error
      if (conflict === 'deleted') {
        // An earlier attempt created it and a member deleted it since: its creation's audit event
        // refuses creating it again, so it stays deleted and the rest goes on.
        createdIds.push(idempotencyResourceId)
        deletedIds.add(idempotencyResourceId)
        continue
      }
      // A concurrent attempt with the same key created it meanwhile; it is reused like one read
      // before, including repairing a projection that attempt may have stopped before writing.
      createdIds.push(conflict.id)
      if (conflict.archivedAt !== undefined) archivedIds.add(conflict.id)
      await projectCreatedWorkItemSearchDocumentBestEffort(
        directoryId,
        conflict,
        true,
        'template Work Item creation',
        c.req.header('X-Correlation-Id'),
      )
      continue
    }
    createdIds.push(response.issue.id)
    // A replay is repaired from the row stored now instead of writing no relations, so it
    // restores a projection the first send missed without erasing what changed since.
    await projectCreatedWorkItemSearchDocumentBestEffort(
      directoryId,
      response.issue,
      response.idempotentReplay === true,
      'template Work Item creation',
      c.req.header('X-Correlation-Id'),
    )
  }

  const ranks = await createTemplateWorkItemRanks(
    directoryId,
    teamId,
    workItems,
    createdIds,
    hierarchyReadLimit,
    deletedIds,
    requireTopLevelRanks ? { archivedIds } : undefined,
  )
  const graph = await workItemDependencies.workItemConfigurations.listRelationGraph(directoryId, teamId)
  const storedParentIds = new Map(graph.relations
    .filter((relation) => relation.type === 'parent')
    .map((relation) => [relation.sourceWorkItemId, relation.targetWorkItemId]))
  let graphRevision = graph.graphRevision
  for (const workItem of workItems) {
    const childId = createdIds[workItem.index]
    const parentId = workItem.parentIndex === undefined ? undefined : createdIds[workItem.parentIndex]
    const hierarchyRank = ranks[workItem.index]
    if (!childId || (workItem.parentIndex !== undefined && !parentId)) continue
    // A deleted Work Item stays deleted, and a child whose parent was deleted stays where it is.
    if (deletedIds.has(childId) || (parentId !== undefined && deletedIds.has(parentId))) continue
    // A top-level item without a rank keeps its creation order; there is nothing to link.
    if (!parentId && hierarchyRank === undefined) continue
    // Someone moved this item under another parent after an earlier attempt; keep their change.
    const storedParentId = storedParentIds.get(childId)
    if (storedParentId !== undefined && storedParentId !== parentId) continue
    graphRevision = await placeTemplateWorkItem(
      c,
      principal,
      application,
      teamId,
      childId,
      parentId,
      hierarchyRank,
      graphRevision,
      configuration,
      [...authorizationConditionChecks, ...placementConditionChecks],
    )
  }
  return { workItemIds: createdIds, deletedIds }
}

/**
 * Explains a failed creation of a template Work Item that may be a conflict with the same Work
 * Item. Only a conflict is read further: the creation's audit event is read first and the row
 * after it, so a Work Item a concurrent attempt with the same key created meanwhile is reused,
 * and only one still missing after its creation's event is treated as deleted. The event's ID
 * derives from the Work Item's own idempotency key, so it outlives the deletion and refuses the
 * same creation again, which would fail every retry by the same administrator.
 *
 * @param c - Hono request context the creation's audit context is derived from.
 * @param principal - Workspace administrator applying the template.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Deterministic template Work Item ID, also its creation's idempotency key.
 * @param error - Failure of creating the Work Item.
 * @returns The Work Item stored now, `'deleted'` when it was created before and is deleted now,
 *   or `undefined` when the failure is not explained by either.
 */
async function readTemplateWorkItemCreateConflict(
  c: Context,
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  error: unknown,
) {
  if (!(error instanceof ProjectDataError) || error.status !== 409 || error.code !== 'ConditionalCheckFailedException') {
    return undefined
  }
  const created = await hasTemplateWorkItemCreationEvent(c, principal, teamId, workItemId)
  const stored = await readTemplateWorkItem(principal.directoryId, teamId, workItemId)
  if (stored) return stored
  return created ? 'deleted' : undefined
}

/**
 * Looks up, before creating a missing template Work Item again, whether an earlier attempt created
 * it. A failed read answers no: creating it then still refuses a deleted one on its audit event,
 * at the cost of the Team number the creation takes first.
 *
 * @param c - Hono request context the creation's audit context is derived from.
 * @param principal - Workspace administrator applying the template.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Deterministic template Work Item ID.
 * @returns Whether the creation's audit event was read and exists.
 */
async function wasTemplateWorkItemCreatedBestEffort(
  c: Context,
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
) {
  try {
    return await hasTemplateWorkItemCreationEvent(c, principal, teamId, workItemId)
  } catch (error) {
    console.warn('Template Work Item creation audit lookup failed; creating it decides instead.', {
      workItemId,
      correlationId: c.req.header('X-Correlation-Id'),
      errorName: error instanceof Error ? error.name : typeof error,
    })
    return false
  }
}

/**
 * Whether the audit log records that the same administrator created a template Work Item before,
 * under the creation's own deterministic event ID.
 *
 * @param c - Hono request context the creation's audit context is derived from.
 * @param principal - Workspace administrator applying the template.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Deterministic template Work Item ID, also its creation's idempotency key.
 * @returns Whether the creation's audit event exists.
 */
async function hasTemplateWorkItemCreationEvent(
  c: Context,
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
) {
  const entity: Parameters<typeof createAuditEventId>[2] = {
    type: 'work-item',
    id: createTeamIssueAuditEntityId(teamId, workItemId),
  }
  const eventId = createAuditEventId(createApiMutationContext(c, principal, {}, workItemId), 'work-item.created', entity)
  const event = await workspaceDependencies.auditEvents.getEvent(principal.directoryId, eventId)
  return event?.eventType === 'work-item.created' && event.entity.type === 'work-item' && event.entity.id === entity.id
}

/**
 * Reads a Work Item created by an earlier attempt of the same application.
 *
 * @param directoryId - Workspace directory identifier.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Deterministic template Work Item ID.
 * @returns The Work Item, or undefined when it does not exist yet.
 */
async function readTemplateWorkItem(directoryId: string, teamId: string, workItemId: string) {
  try {
    const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(directoryId, teamId, workItemId, {
      consistentIssueRead: true,
      includeEvents: false,
    })
    return detail.issue
  } catch (error) {
    if (isTeamIssueNotFoundError(error)) return undefined
    throw error
  }
}

/**
 * Chooses sibling ranks that keep the template's outline order.
 *
 * Children only have template siblings, so their ranks start fresh under each parent. Top-level
 * items share the Team's top level, so they start at the lowest current rank among them and keep
 * their place relative to other Work Items. Creation order alone cannot be trusted because
 * consecutive creates can share a sort order.
 *
 * @param directoryId - Workspace directory identifier.
 * @param teamId - Team that owns the Work Items.
 * @param workItems - Expanded template Work Items.
 * @param createdIds - Work Item IDs in expansion order.
 * @param hierarchyReadLimit - Most Work Items the Team's WBS is read with.
 * @param deletedIds - Work Items an earlier attempt created that a member deleted since; they are
 *   left out of the top-level ranks either way, so they never leave the others unranked.
 * @param required - When given, the top-level Work Items are ranked without the archived ones,
 *   those the WBS lacks are read again in case they were archived or deleted since, and a rank
 *   still missing fails instead of leaving the top-level ranks undefined.
 * @returns Rank per expansion index; top-level ranks are undefined when their current ranks cannot
 *   all be read, for example in a Team larger than the hierarchy read limit.
 * @throws AutomationError `WorkItemHierarchyTooLarge` when `required` is given and the WBS lacks
 *   an unarchived top-level Work Item, because the read was cut at the limit or the Work Item
 *   was archived and restored around it.
 */
async function createTemplateWorkItemRanks(
  directoryId: string,
  teamId: string,
  workItems: readonly ExpandedProjectTemplateWorkItem[],
  createdIds: readonly string[],
  hierarchyReadLimit: number,
  deletedIds: ReadonlySet<string>,
  required?: { archivedIds: ReadonlySet<string> },
): Promise<Array<string | undefined>> {
  const readHierarchyEntries = workItemDependencies.teamIssues.getTeamHierarchyEntries
  const entries = readHierarchyEntries
    ? await readHierarchyEntries.call(
        workItemDependencies.teamIssues,
        directoryId,
        teamId,
        hierarchyReadLimit,
      )
    : []
  const currentRanks = new Map(entries.map((entry) => [entry.issue.id, entry.hierarchyRank]))
  const archivedIds = new Set(required?.archivedIds ?? [])
  if (required) {
    // A Work Item can be archived or deleted after it was read above and before this WBS read, so
    // each top-level one the WBS lacks is read again; only one still there and unarchived, which
    // a whole WBS read always lists, must be ranked.
    for (const workItem of workItems) {
      const workItemId = createdIds[workItem.index]
      if (workItem.parentIndex !== undefined || !workItemId) continue
      if (deletedIds.has(workItemId) || currentRanks.has(workItemId)) continue
      // One read as archived earlier is read again too: restored since, it must be ranked.
      const current = await readTemplateWorkItem(directoryId, teamId, workItemId)
      if (!current || current.archivedAt !== undefined) archivedIds.add(workItemId)
      else archivedIds.delete(workItemId)
    }
  }
  /**
   * Whether a Work Item is left out of the top-level ranks: a deleted one always, and an archived
   * one when the ranks are required. One the WBS lists was restored since it was read as archived,
   * so it is ranked.
   */
  const leftOut = (workItem: ExpandedProjectTemplateWorkItem) => {
    const workItemId = createdIds[workItem.index] ?? ''
    if (currentRanks.has(workItemId)) return false
    return deletedIds.has(workItemId) || (required !== undefined && archivedIds.has(workItemId))
  }
  const topLevelRanks = workItems
    .filter((workItem) => workItem.parentIndex === undefined && !leftOut(workItem))
    .map((workItem) => currentRanks.get(createdIds[workItem.index] ?? ''))
  const allTopLevelRanks = topLevelRanks.every((rank) => rank !== undefined)
  // A whole WBS read lists every unarchived Work Item, so a rank is still missing only when the
  // read was cut at the limit or the Work Item was archived and restored around it; a retry
  // places it once the WBS lists it.
  if (required && !allTopLevelRanks) {
    throw new AutomationError(
      'conflict',
      'WorkItemHierarchyTooLarge',
      'The new Work Items cannot all be placed in order now. Try again later.',
    )
  }
  const topLevelStart = allTopLevelRanks ? [...topLevelRanks].sort()[0] : undefined
  const previousRankByParent = new Map<number, string>()
  return workItems.map((workItem) => {
    if (workItem.parentIndex === undefined && leftOut(workItem)) return undefined
    const parentKey = workItem.parentIndex ?? -1
    const previous = previousRankByParent.get(parentKey)
    const rank = previous !== undefined
      ? createWorkItemHierarchyRankBetween(previous)
      : workItem.parentIndex === undefined
        ? topLevelStart
        : createWorkItemHierarchyRankBetween()
    if (rank !== undefined) previousRankByParent.set(parentKey, rank)
    return rank
  })
}

/**
 * Sets a template Work Item's parent and sibling rank.
 *
 * Setting the parent is declarative, so a link made by an earlier attempt succeeds again. The
 * Team's relation graph revision moves with every relation change in the Team. A concurrent
 * change is not retried here; it is reported as retryable so the application returns to pending
 * and the client's retry with the same Idempotency-Key resumes.
 *
 * @param c - Hono request context used for audit metadata.
 * @param principal - Workspace administrator applying the template; recorded as the actor.
 * @param application - Running template application, recorded in the audit context.
 * @param teamId - Team that owns both Work Items.
 * @param childId - Work Item to place.
 * @param parentId - Parent Work Item ID, or undefined for a top-level item.
 * @param hierarchyRank - Sibling rank to store, or undefined to keep creation order.
 * @param graphRevision - Team relation graph revision observed by this application.
 * @param configuration - Team configuration that the child type is checked against.
 * @param authorizationConditionChecks - Applier's authorization, checked again in the transaction.
 * @returns The graph revision after the change.
 */
async function placeTemplateWorkItem(
  c: Context,
  principal: WorkspacePrincipal,
  application: Pick<AutomationTemplateApplication, 'id'>,
  teamId: string,
  childId: string,
  parentId: string | undefined,
  hierarchyRank: string | undefined,
  graphRevision: number,
  configuration: Awaited<ReturnType<typeof workItemDependencies.workItemConfigurations.getTeamConfiguration>>,
  authorizationConditionChecks: NonNullable<CreateTeamIssueRequestBody['authorizationConditionChecks']>,
): Promise<number> {
  const directoryId = principal.directoryId
  const [child, parent] = await Promise.all([
    readTemplateWorkItem(directoryId, teamId, childId),
    parentId ? readTemplateWorkItem(directoryId, teamId, parentId) : undefined,
  ])
  if (!child || (parentId && !parent)) {
    throw new AutomationError(
      'unavailable',
      'AutomationTemplateWorkItemUnavailable',
      'A Work Item created from the template could not be read. Retry with the same Idempotency-Key.',
      true,
    )
  }
  if (parent) {
    assertWorkItemChildTypeAllowed(configuration.configuration, parent.workItemTypeId, child.workItemTypeId)
  }
  const toEndpoint = (issue: typeof child) => ({
    workItemId: issue.id,
    expectedRevision: issue.revision,
    ...(issue.assignedProjectId ? { assignedProjectId: issue.assignedProjectId } : {}),
  })
  try {
    const response = await workItemDependencies.workItemConfigurations.replaceParent(
      directoryId,
      teamId,
      {
        child: toEndpoint(child),
        ...(parent ? { nextParent: toEndpoint(parent) } : {}),
        expectedGraphRevision: graphRevision,
        ...(hierarchyRank === undefined ? {} : { hierarchyRank }),
      },
      createWorkItemConfigurationGuardConditionChecks(
        getWorkItemConfigurationTableName(),
        directoryId,
        teamId,
        configuration,
      ),
      {
        context: createApiMutationContext(c, principal, {
          teamId,
          applicationId: application.id,
          issueId: childId,
          parentWorkItemId: parentId ?? null,
          ...(hierarchyRank === undefined ? {} : { hierarchyRank }),
        },
        // Audit event IDs come from the idempotency key, so each placement needs its own. The
        // revisions change with every committed placement, so a later write never reuses a key.
        `${childId}_place_${graphRevision}_${child.revision}`),
        actorMemberKey: principal.userKey,
      },
      authorizationConditionChecks,
    )
    return response.graphRevision
  } catch (error) {
    if (error instanceof WorkItemConfigurationError && error.code === 'WorkItemRelationGraphConflict') {
      throw new AutomationError(
        'conflict',
        'AutomationTemplateWorkItemLinkConflict',
        'Work Item relations in the Team changed while the template was applied. Retry with the same Idempotency-Key.',
        true,
      )
    }
    throw error
  }
}

/**
 * Builds the create body shared by preflight and creation.
 *
 * @param principal - Workspace administrator who becomes the accountable owner.
 * @param workItem - Expanded template Work Item.
 * @returns Create body without a Project assignment.
 */
function createTemplateWorkItemBody(
  principal: WorkspacePrincipal,
  workItem: ExpandedProjectTemplateWorkItem,
): CreateTeamIssueRequestBody {
  return {
    title: workItem.title,
    assigneeUserId: principal.userKey,
    priority: 'medium',
    schedule: structuredClone(workItem.schedule),
  }
}

/**
 * Finds the Project that an earlier attempt of a WBS application already created.
 *
 * The Project ID is the application ID, which only template application can assign, so an
 * existing Project with that ID is this application's, even if someone renamed or recolored it
 * before the retry. Comparing its mutable display fields would block the remaining WBS.
 *
 * @param directoryId - Workspace directory identifier.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID derived from the application.
 * @returns The Project, or undefined when the application has not created it yet.
 */
export async function findProjectTemplateProject(directoryId: string, teamId: string, projectId: string) {
  const team = await readTemplateTargetTeam(directoryId, teamId)
  return team.projects.find((project) => project.id === projectId)
}

/**
 * Reads the active Team a Project template is applied to.
 *
 * @param directoryId - Workspace directory identifier.
 * @param teamId - Target Team identifier.
 * @returns The Team directory entry, read consistently so a just-created Project is listed.
 */
async function readTemplateTargetTeam(directoryId: string, teamId: string) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(directoryId, 'ja', true)
  const team = directory.teams.find((candidate) => candidate.id === teamId)
  if (!team) {
    throw new AutomationError(
      'conflict',
      'AutomationTeamUnavailable',
      'The selected Team is unavailable.',
    )
  }
  return team
}

/** Where a Project template problem was found, for the dry-run preview. */
export type ProjectTemplateIssueContext = {
  /** WBS number of the Work Item the problem belongs to. */
  wbsNumber?: string
  /** Position of the template dependency the problem belongs to, counted from 1. */
  dependencyNumber?: number
}

/**
 * Receives one problem found while checking a Project template application.
 *
 * Applying throws the first problem; the dry-run preview collects them all.
 */
export type ProjectTemplateIssueReporter = (error: unknown, context?: ProjectTemplateIssueContext) => void

/**
 * Stops a template application at its first problem.
 *
 * @param error - Problem found by a check.
 */
function throwProjectTemplateIssue(error: unknown): never {
  throw error
}

/** One Planning Phase or Milestone of a Project template placed on real dates. */
export type ExpandedProjectTemplatePlanningEntity = {
  /** Zero-based position in creation order; stable for one template version. */
  index: number
  /** Planning entity type. */
  type: 'phase' | 'milestone'
  /** Title of the entity. */
  title: string
  /** Expansion index of the Phase that holds a Milestone; undefined under the Planning parent. */
  parentIndex?: number
  /** Inclusive date range; a Milestone starts and ends on the same day. */
  range: PlanningDateRange
}

/**
 * Places a Project template's Phases and Milestones on real dates.
 *
 * Offsets count working days of the given calendar from the Project start date, like the WBS.
 * Each Phase comes before its Milestones, and Milestones outside any Phase come last.
 *
 * @param payload - Phases and top-level Milestones of the template.
 * @param startDate - Project start date in `YYYY-MM-DD` form.
 * @param calendarPolicy - Working calendar that counts the days.
 * @returns Every Phase and Milestone in creation order.
 */
export function expandProjectTemplatePlanningEntities(
  payload: Pick<AutomationProjectTemplatePayload, 'phases' | 'milestones'>,
  startDate: string,
  calendarPolicy: WorkItemScheduleCalendarPolicy = DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
): ExpandedProjectTemplatePlanningEntity[] {
  const expanded: ExpandedProjectTemplatePlanningEntity[] = []
  const workingDay = (offset: number) => calculateWorkItemScheduleEndDate(startDate, offset + 1, calendarPolicy)
  const addMilestones = (
    milestones: readonly AutomationProjectTemplateMilestone[] | undefined,
    parentIndex?: number,
  ) => {
    for (const milestone of milestones ?? []) {
      const date = workingDay(milestone.offsetWorkingDays)
      expanded.push({
        index: expanded.length,
        type: 'milestone',
        title: milestone.title,
        ...(parentIndex === undefined ? {} : { parentIndex }),
        range: { startDate: date, endDate: date },
      })
    }
  }
  for (const phase of payload.phases ?? []) {
    const phaseStart = workingDay(phase.startOffsetWorkingDays)
    const index = expanded.length
    expanded.push({
      index,
      type: 'phase',
      title: phase.title,
      range: {
        startDate: phaseStart,
        endDate: calculateWorkItemScheduleEndDate(phaseStart, phase.durationWorkingDays, calendarPolicy),
      },
    })
    addMilestones(phase.milestones, index)
  }
  addMilestones(payload.milestones)
  return expanded
}

/** One template dependency that the expanded WBS dates do not satisfy. */
export type ProjectTemplateDependencyConflict = {
  /** Position of the template dependency, counted from 1. */
  dependencyNumber: number
  /** Earliest date the successor boundary may fall on. */
  requiredDate: string
  /** Date the successor boundary falls on. */
  actualDate: string
}

/**
 * Finds template dependencies that the expanded WBS dates break.
 *
 * The rule matches the Planning check for a new Work Item dependency: the successor boundary must
 * fall on or after the predecessor boundary shifted by the lag in calendar days, plus one day for
 * finish-to-start.
 *
 * @param dependencies - Template dependencies.
 * @param workItems - Expanded template Work Items.
 * @returns One conflict per broken dependency, in template order.
 */
export function findProjectTemplateDependencyConflicts(
  dependencies: readonly AutomationProjectTemplateDependency[],
  workItems: readonly ExpandedProjectTemplateWorkItem[],
): ProjectTemplateDependencyConflict[] {
  const byWbsNumber = new Map(workItems.map((workItem) => [workItem.wbsNumber, workItem]))
  const conflicts: ProjectTemplateDependencyConflict[] = []
  dependencies.forEach((dependency, index) => {
    const predecessor = byWbsNumber.get(dependency.predecessor)
    const successor = byWbsNumber.get(dependency.successor)
    if (!predecessor || !successor) return
    const predecessorDate = dependency.type === 'finish-to-start' || dependency.type === 'finish-to-finish'
      ? predecessor.schedule.endDate
      : predecessor.schedule.startDate
    const actualDate = dependency.type === 'finish-to-start' || dependency.type === 'start-to-start'
      ? successor.schedule.startDate
      : successor.schedule.endDate
    const requiredDate = shiftCalendarDate(
      predecessorDate,
      dependency.lagDays + (dependency.type === 'finish-to-start' ? 1 : 0),
    )
    if (actualDate < requiredDate) {
      conflicts.push({ dependencyNumber: index + 1, requiredDate, actualDate })
    }
  })
  return conflicts
}

/**
 * Moves a calendar date by whole days.
 *
 * @param date - Date in `YYYY-MM-DD` form.
 * @param days - Signed number of days.
 * @returns The shifted date.
 */
function shiftCalendarDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

/**
 * Creates the error that stops an application whose WBS dates break a template dependency.
 *
 * @param conflict - Broken dependency.
 * @returns A terminal invalid-input error.
 */
function createProjectTemplateDependencyConflictError(conflict: ProjectTemplateDependencyConflict) {
  return new AutomationError(
    'invalid-input',
    'AutomationProjectTemplateDependencyConflict',
    `Dependency ${conflict.dependencyNumber} needs its successor on or after ${conflict.requiredDate}, ` +
      `but the template places it on ${conflict.actualDate}.`,
  )
}

/** Planning entity types a template's Phases and top-level Milestones can be placed under. */
const PROJECT_TEMPLATE_PLANNING_PARENT_TYPES: ReadonlySet<string> = new Set(['roadmap', 'initiative', 'goal'])

/**
 * Checks everything a Project template application needs beyond its Work Items: the start date,
 * the Planning parent of its Phases and Milestones, and the dates its dependencies need.
 *
 * The Planning parent is checked with the same scope permission as creating a child entity
 * through the Planning API, and it must accept the new Project's Phases: an active roadmap,
 * initiative, or goal outside any Project, and in no Team other than the target.
 *
 * @param principal - Workspace administrator applying the template.
 * @param target - Project application target.
 * @param payload - Template payload.
 * @param workItems - Expanded template Work Items.
 * @param planningEntities - Expanded template Phases and Milestones.
 * @param report - Receives each problem; throwing stops the check.
 */
export async function preflightProjectTemplatePlanning(
  principal: WorkspacePrincipal,
  target: Extract<AutomationTemplateApplicationTarget, { kind: 'project' }>,
  payload: AutomationProjectTemplatePayload,
  workItems: readonly ExpandedProjectTemplateWorkItem[],
  planningEntities: readonly ExpandedProjectTemplatePlanningEntity[],
  report: ProjectTemplateIssueReporter = throwProjectTemplateIssue,
) {
  for (const conflict of findProjectTemplateDependencyConflicts(payload.dependencies ?? [], workItems)) {
    report(createProjectTemplateDependencyConflictError(conflict), { dependencyNumber: conflict.dependencyNumber })
  }
  if (planningEntities.length === 0) return
  if (!target.planningParentId) {
    report(new AutomationError(
      'invalid-input',
      'AutomationProjectTemplatePlanningParentRequired',
      'Choose a Planning roadmap, initiative, or goal to hold the template Phases and Milestones.',
    ))
    return
  }
  try {
    const snapshot = await workItemDependencies.planning.get(principal.directoryId, { workItems: [] })
    await requireProjectTemplatePlanningParent(principal, snapshot.entities, target.teamId, target.planningParentId)
  } catch (error) {
    report(toProjectTemplatePlanningError(error))
  }
}

/**
 * Checks that a Planning entity can hold a template's Phases and Milestones for the target Team.
 *
 * The caller needs the same scope permission as creating a child entity through the Planning API,
 * and the entity must be an active roadmap, initiative, or goal outside any Project and in no Team
 * other than the target.
 *
 * @param principal - Workspace administrator applying the template.
 * @param entities - Planning entities of the snapshot the check is made against.
 * @param teamId - Team that receives the Project.
 * @param parentId - Planning parent chosen for the application.
 * @throws PlanningError when the caller may not add children to it, or AutomationError when it
 *   cannot hold the template's entities.
 */
async function requireProjectTemplatePlanningParent(
  principal: WorkspacePrincipal,
  entities: readonly PlanningEntity[],
  teamId: string,
  parentId: string,
) {
  const parent = await requirePlanningEntityPermission(principal, entities, parentId, 'member')
  if (
    parent.archivedAt !== undefined ||
    !PROJECT_TEMPLATE_PLANNING_PARENT_TYPES.has(parent.type) ||
    parent.projectId !== undefined ||
    (parent.teamId !== undefined && parent.teamId !== teamId)
  ) {
    throw new AutomationError(
      'invalid-input',
      'AutomationProjectTemplatePlanningParentInvalid',
      'The Planning parent must be an active roadmap, initiative, or goal outside any Project and in no other Team.',
    )
  }
}

/**
 * Creates a template's Phases and Milestones in Planning for the new Project.
 *
 * Each entity uses an ID derived from the application and its creation index. An entity that
 * already exists under that ID, even archived, is left as it is, so a retried application creates
 * only the missing ones. Milestones whose Phase someone archived or moved since an earlier
 * attempt are left out. Each write re-checks the applier's authorization in its transaction.
 *
 * @param c - Hono request context used for audit metadata.
 * @param principal - Workspace administrator applying the template; becomes the owner.
 * @param application - Running template application.
 * @param target - Project application target with the Planning parent.
 * @param projectId - Project created by the application.
 * @param planningEntities - Expanded template Phases and Milestones.
 * @returns How many of the entities exist for this application, created now or earlier.
 */
export async function createProjectTemplatePlanningEntities(
  c: Context,
  principal: WorkspacePrincipal,
  application: AutomationTemplateApplication,
  target: Extract<AutomationTemplateApplicationTarget, { kind: 'project' }>,
  projectId: string,
  planningEntities: readonly ExpandedProjectTemplatePlanningEntity[],
): Promise<number> {
  if (planningEntities.length === 0) return 0
  const directoryId = principal.directoryId
  const parentId = target.planningParentId
  if (!parentId) {
    throw new AutomationError(
      'invalid-input',
      'AutomationProjectTemplatePlanningParentRequired',
      'Choose a Planning roadmap, initiative, or goal to hold the template Phases and Milestones.',
    )
  }
  const scope = { teamId: target.teamId, projectId }
  try {
    const scopedPrincipal = withEnterpriseAccessToNewProject(principal, target.teamId, projectId)
    await requirePlanningScopePermission(
      scopedPrincipal,
      scope,
      'member',
      false,
      await createConsistentProjectTemplateReadContext(scopedPrincipal),
    )
    const authorizationConditionChecks = await createProjectTemplateAuthorizationConditionChecks(principal)
    const workItemState = await readPlanningWorkItemState(scopedPrincipal, scope)
    let snapshot = await workItemDependencies.planning.get(directoryId, workItemState)
    /**
     * Checks the parent again on a snapshot the writes are guarded by, so a parent moved or
     * archived since the Project was created is a conflict to retry.
     *
     * @param current - The Planning snapshot whose revision the next write expects.
     */
    const requireParentOnSnapshot = async (current: typeof snapshot): Promise<void> => {
      try {
        await requireProjectTemplatePlanningParent(principal, current.entities, target.teamId, parentId)
      } catch (error) {
        if (error instanceof AutomationError || (error instanceof PlanningError && error.status < 500)) {
          throw new PlanningError(409, 'PlanningRevisionConflict', 'Planning changed. Reload and try again.')
        }
        throw error
      }
    }
    await requireParentOnSnapshot(snapshot)
    /** Whether an existing entity was archived or moved out of the application's scope. */
    const isOutOfScope = (entity: PlanningEntity) => entity.archivedAt !== undefined ||
      entity.teamId !== scope.teamId ||
      entity.projectId !== scope.projectId
    // Entities an earlier attempt created that someone archived or moved since; their Milestones are left out.
    const archivedIndexes = new Set<number>()
    let existingCount = 0
    for (const entity of planningEntities) {
      const id = createProjectTemplatePlanningEntityId(application, entity.index)
      const existing = snapshot.entities.find((candidate) => candidate.id === id)
      if (existing) {
        // An archive whose compaction failed stays in the live graph with archivedAt set. A Phase
        // someone moved to another scope is theirs now; its missing Milestones are left out too.
        if (isOutOfScope(existing)) archivedIndexes.add(entity.index)
        existingCount += 1
        continue
      }
      if (entity.parentIndex !== undefined && archivedIndexes.has(entity.parentIndex)) {
        archivedIndexes.add(entity.index)
        continue
      }
      const creation: PlanningEntityCreation = {
        id,
        type: entity.type,
        title: entity.title,
        parentId: entity.parentIndex === undefined
          ? parentId
          : createProjectTemplatePlanningEntityId(application, entity.parentIndex),
        ...scope,
        ownerMemberKey: principal.userKey,
        status: 'planned',
        health: 'unknown',
        risk: 'none',
        progressMode: 'automatic',
        baseline: structuredClone(entity.range),
        forecast: structuredClone(entity.range),
        expectedRevision: snapshot.revision,
      }
      try {
        const response = await workItemDependencies.planning.create(
          directoryId,
          creation,
          workItemState,
          createPlanningEntityAuditTransaction(
            directoryId,
            createApiMutationContext(c, principal, { applicationId: application.id, ...creation }, `${id}_create`),
            principal.userKey,
          ),
          authorizationConditionChecks,
        )
        snapshot = response.planning
        existingCount += 1
      } catch (error) {
        // The live graph leaves out archived entities, but the ID stays taken; keep the archive.
        // An entity that is live after all was created meanwhile and keeps its Milestones,
        // unless it has been archived or moved since, as for one found in the first snapshot.
        if (!(error instanceof PlanningError) || error.code !== 'PlanningEntityExists') throw error
        snapshot = await workItemDependencies.planning.get(directoryId, workItemState)
        // Later writes expect this revision, so the parent has to hold on it as well.
        await requireParentOnSnapshot(snapshot)
        const reread = snapshot.entities.find((candidate) => candidate.id === id)
        if (reread === undefined || isOutOfScope(reread)) archivedIndexes.add(entity.index)
        existingCount += 1
      }
    }
    return existingCount
  } catch (error) {
    throw toProjectTemplatePlanningError(error)
  }
}

/**
 * Builds the transaction checks that guard a template's Planning writes with the applier's
 * authorization as it is now.
 *
 * Creating the Project advanced the applier's Workspace member version, so the checks use the
 * member as it is now rather than as it was when the request was authenticated.
 *
 * @param principal - Workspace administrator applying the template.
 * @returns Workspace member and Enterprise control checks for each write.
 * @throws PlanningError `PlanningAuthorizationChanged` when the applier's role changed or they
 *   were suspended since the request was authorized; a retry authorizes it again.
 */
async function createProjectTemplateAuthorizationConditionChecks(principal: WorkspacePrincipal) {
  const currentMember = await readProjectTemplateActiveApplier(principal)
  if (currentMember.role !== principal.workspaceMember.role) {
    throw new PlanningError(409, 'PlanningAuthorizationChanged', 'Planning authorization changed. Reload and try again.')
  }
  return createPlanningCallerAuthorizationConditionChecks(principal, [currentMember], false)
}

/**
 * Reads the template applier as an active Workspace member.
 *
 * An applier suspended after the request was authorized is an authorization change, not a
 * permanent failure: the application stays resumable, and a retry is authorized again.
 *
 * @param principal - Workspace member applying the template or copying a precedent.
 * @returns The applier's current active membership.
 * @throws PlanningError `PlanningAuthorizationChanged` when the applier is no longer active.
 */
async function readProjectTemplateActiveApplier(principal: WorkspacePrincipal) {
  try {
    return await requirePlanningActiveOwner(principal, principal.userKey)
  } catch (error) {
    if (error instanceof PlanningError && error.code === 'PlanningOwnerInactive') {
      throw new PlanningError(409, 'PlanningAuthorizationChanged', 'Planning authorization changed. Reload and try again.')
    }
    throw error
  }
}

/**
 * Builds the checks that guard a template's Work Item writes with the applier's authorization as
 * it is now.
 *
 * @param principal - Workspace member applying the template or copying a precedent.
 * @returns Workspace member and Enterprise control checks for each write.
 * @throws AutomationError `AutomationTemplatePlanningConflict` when the applier's role changed
 *   since the request was authorized, so a retry authorizes it again.
 */
async function createProjectTemplateWorkItemAuthorizationConditionChecks(principal: WorkspacePrincipal) {
  try {
    return await createProjectTemplateAuthorizationConditionChecks(principal)
  } catch (error) {
    throw toProjectTemplatePlanningError(error)
  }
}

/**
 * Creates the schedule dependencies between a template's Work Items.
 *
 * Both ends are checked with the same manager permission as the Planning dependency API. Each
 * dependency uses an ID derived from the application and its position, and one that already
 * exists is left as it is, so a retried application creates only the missing ones.
 *
 * @param principal - Workspace administrator applying the template.
 * @param application - Running template application.
 * @param teamId - Team that owns the Work Items.
 * @param dependencies - Template dependencies.
 * @param workItems - Expanded template Work Items.
 * @param workItemIds - Created Work Item IDs in expansion order.
 * @param deletedIds - Work Items a member deleted after an earlier attempt created them; a
 *   dependency with one of them at either end is left out, and any other missing end still fails.
 * @returns How many of the template's dependencies exist now: those an earlier attempt created
 *   and those created now, without the ones left out.
 */
export async function createProjectTemplateDependencies(
  principal: WorkspacePrincipal,
  application: AutomationTemplateApplication,
  teamId: string,
  dependencies: readonly AutomationProjectTemplateDependency[],
  workItems: readonly ExpandedProjectTemplateWorkItem[],
  workItemIds: readonly string[],
  deletedIds: ReadonlySet<string> = new Set(),
): Promise<number> {
  if (dependencies.length === 0) return 0
  const directoryId = principal.directoryId
  const idByWbsNumber = new Map(workItems.map((workItem) => [workItem.wbsNumber, workItemIds[workItem.index]]))
  /** Whether a template WBS number names a Work Item a member deleted after it was created. */
  const isDeleted = (wbsNumber: string) => {
    const id = idByWbsNumber.get(wbsNumber)
    return id !== undefined && deletedIds.has(id)
  }
  // A member deleted one of its ends after an earlier attempt created it; it stays deleted, and
  // its ends are not read for it. Each keeps its position, which its ID derives from.
  const kept = [...dependencies.entries()]
    .filter(([, dependency]) => !isDeleted(dependency.predecessor) && !isDeleted(dependency.successor))
  if (kept.length === 0) return 0
  try {
    const authorizationConditionChecks = await createProjectTemplateAuthorizationConditionChecks(principal)
    const readContext = await createConsistentProjectTemplateReadContext(principal)
    // Read only the template's endpoints, wherever they are now: a reused Work Item may have moved
    // to another Project since an earlier attempt, and the endpoint checks below authorize it there.
    const workItemState = await readProjectTemplateDependencyEndpoints(
      directoryId,
      teamId,
      kept.flatMap(([, dependency]) => [
        idByWbsNumber.get(dependency.predecessor),
        idByWbsNumber.get(dependency.successor),
      ]),
    )
    let snapshot = await workItemDependencies.planning.get(directoryId, workItemState)
    for (const [position, dependency] of kept) {
      const id = `${application.id}_dep_${position}`
      if (snapshot.workItemDependencies.some((candidate) => candidate.id === id)) continue
      const predecessorId = idByWbsNumber.get(dependency.predecessor)
      const successorId = idByWbsNumber.get(dependency.successor)
      if (
        !predecessorId ||
        !successorId ||
        !workItemState.workItems.some((workItem) => workItem.teamId === teamId && workItem.id === predecessorId) ||
        !workItemState.workItems.some((workItem) => workItem.teamId === teamId && workItem.id === successorId)
      ) {
        throw new AutomationError(
          'unavailable',
          'AutomationTemplateWorkItemUnavailable',
          'A Work Item created from the template could not be read. Retry with the same Idempotency-Key.',
          true,
        )
      }
      const predecessor = { teamId, workItemId: predecessorId }
      const successor = { teamId, workItemId: successorId }
      await Promise.all([
        requirePlanningWorkItemEndpointPermission(principal, predecessor, 'manager', readContext),
        requirePlanningWorkItemEndpointPermission(principal, successor, 'manager', readContext),
      ])
      const response = await workItemDependencies.planning.createWorkItemDependency(
        directoryId,
        {
          id,
          predecessor,
          successor,
          type: dependency.type,
          lagDays: dependency.lagDays,
          expectedRevision: snapshot.revision,
        },
        workItemState,
        authorizationConditionChecks,
      )
      snapshot = response.planning
    }
    return kept.length
  } catch (error) {
    // The template's own dates were checked before anything was written, so a conflict here comes
    // from dates someone changed on the created Work Items; after fixing them, a retry resumes.
    if (error instanceof PlanningError && error.code === 'PlanningWorkItemDependencyConflict') {
      throw new AutomationError(
        'conflict',
        'AutomationTemplateDependencyConflict',
        'A created Work Item\'s dates no longer allow a template dependency. ' +
          'Fix the dates and retry with the same Idempotency-Key.',
        true,
      )
    }
    throw toProjectTemplatePlanningError(error)
  }
}

/**
 * Adds the caller's Enterprise grant on the Project the application just created.
 *
 * An Enterprise principal's Project grants are listed when the request is authenticated, before
 * the Project exists. This evaluates the caller's roles at the new Project, as the Planning write
 * route would, and adds a member entry only when they allow `planning.write` there.
 *
 * @param principal - Workspace administrator applying the template.
 * @param teamId - Team that owns the new Project.
 * @param projectId - Project the application created.
 * @returns The principal, with the new Project's grant when the evaluation allows it.
 */
function withEnterpriseAccessToNewProject(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
): WorkspacePrincipal {
  if (principal.isSystemAdmin || principal.enterpriseAuthorizationEvaluation === undefined) return principal
  const allowed = hasEnterprisePermissionAtResource(principal, 'planning.write', {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: projectId,
    parentTeamId: teamId,
  })
  if (!allowed) return principal
  return {
    ...principal,
    enterpriseProjectAccesses: [
      ...(principal.enterpriseProjectAccesses ?? []),
      { projectId, teamId, role: 'member' },
    ],
  }
}

/**
 * Builds permission reads that see the Project the application just created.
 *
 * The directory is read with strong consistency, and the effective ACL is read at most once.
 *
 * @param principal - Workspace administrator applying the template.
 * @returns Read context for Team, Project, and Work Item permission checks.
 */
async function createConsistentProjectTemplateReadContext(
  principal: WorkspacePrincipal,
): Promise<TeamPermissionReadContext> {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja', true)
  let projectAccesses: ReturnType<TeamPermissionReadContext['readProjectAccesses']> | undefined
  return {
    directory,
    readProjectAccesses: () => projectAccesses ??= principal.legacyProjectScopeAccesses
      ? Promise.resolve(principal.legacyProjectScopeAccesses)
      : getEffectiveProjectScopeAccessList(principal, directory),
  }
}

/**
 * Reads the Work Items at the ends of a template's dependencies as Planning input.
 *
 * Only these Work Items are read, so the size of the rest of the Team does not matter. Missing
 * and archived Work Items are left out, and the caller reports them as unavailable.
 *
 * @param directoryId - Workspace directory identifier.
 * @param teamId - Team that owns the Work Items.
 * @param workItemIds - Endpoint IDs; undefined entries and repeats are ignored.
 * @returns Planning Work Item state holding the endpoints that exist.
 */
async function readProjectTemplateDependencyEndpoints(
  directoryId: string,
  teamId: string,
  workItemIds: readonly (string | undefined)[],
): Promise<PlanningWorkItemState> {
  const ids = [...new Set(workItemIds.filter((id): id is string => id !== undefined))]
  const issues = await Promise.all(ids.map((id) => readTemplateWorkItem(directoryId, teamId, id)))
  return {
    workItems: issues.flatMap((issue) => issue === undefined || issue.archivedAt !== undefined
      ? []
      : [{
          id: issue.id,
          revision: issue.revision,
          teamId: issue.teamId,
          title: issue.title,
          ...(issue.assignedProjectId ? { projectId: issue.assignedProjectId } : {}),
          statusCategory: issue.statusCategory,
          dueDate: issue.dueDate,
          schedule: issue.schedule,
        } satisfies PlanningWorkItemSummary]),
  }
}

/**
 * Derives the ID of a Planning entity created by a template application.
 *
 * @param application - Template application.
 * @param index - Creation index of the entity.
 * @returns Deterministic Planning entity ID.
 */
function createProjectTemplatePlanningEntityId(application: AutomationTemplateApplication, index: number) {
  return `${application.id}_plan_${index}`
}

/**
 * Converts a Planning failure into the Automation error contract.
 *
 * A concurrent Planning change is retryable with the same Idempotency-Key; other client errors
 * keep their code and stop the application, and server errors stay retryable.
 *
 * @param error - Failure raised while checking or writing Planning.
 * @returns The error to throw.
 */
function toProjectTemplatePlanningError(error: unknown): unknown {
  if (!(error instanceof PlanningError)) return error
  if (
    error.code === 'PlanningRevisionConflict' ||
    error.code === 'PlanningWorkItemChanged' ||
    error.code === 'PlanningAuthorizationChanged'
  ) {
    return new AutomationError(
      'conflict',
      'AutomationTemplatePlanningConflict',
      'Planning changed while the template was applied. Retry with the same Idempotency-Key.',
      true,
    )
  }
  if (error.status >= 500) return new AutomationError('unavailable', error.code, error.message, true)
  // Planning has no room left; once some is freed, a retry resumes where this attempt stopped.
  if (error.code === 'PlanningCapacityExceeded') {
    return new AutomationError('payload-too-large', error.code, error.message, true)
  }
  const category = error.status === 403
    ? 'forbidden'
    : error.status === 404
      ? 'not-found'
      : error.status === 409
        ? 'conflict'
        : error.status === 413
          ? 'payload-too-large'
          : 'invalid-input'
  return new AutomationError(category, error.code, error.message)
}

/**
 * Computes what applying a Project template would create, and every problem that would stop it,
 * without writing anything.
 *
 * It runs the same checks as applying: the start date, the Team's Work Item configuration for each
 * WBS item, the dependency dates, and the Planning parent. A failure that is not about the
 * template or target, such as an unavailable store, is thrown instead of listed.
 *
 * @param principal - Workspace administrator previewing the application.
 * @param template - Project template, at its current version.
 * @param target - Project application target.
 * @param name - Name the Project would get.
 * @param calendarPolicy - Workspace working calendar that counts the days.
 * @returns The preview.
 */
export async function previewProjectTemplateApplication(
  principal: WorkspacePrincipal,
  template: { version: number, payload: AutomationProjectTemplatePayload },
  target: Extract<AutomationTemplateApplicationTarget, { kind: 'project' }>,
  name: string,
  calendarPolicy: WorkItemScheduleCalendarPolicy,
): Promise<AutomationProjectTemplateApplicationPreview> {
  const payload = template.payload
  const errors: AutomationProjectTemplatePreviewError[] = []
  const report: ProjectTemplateIssueReporter = (error, context) => {
    errors.push({ ...readProjectTemplatePreviewError(error), ...context })
  }
  const needsStartDate = (payload.workItems?.length ?? 0) > 0 ||
    (payload.phases?.length ?? 0) > 0 ||
    (payload.milestones?.length ?? 0) > 0
  let workItems: ExpandedProjectTemplateWorkItem[] = []
  let planningEntities: ExpandedProjectTemplatePlanningEntity[] = []
  if (needsStartDate) {
    try {
      const startDate = requireProjectTemplateStartDate(target.startDate)
      workItems = expandProjectTemplateWorkItems(payload.workItems ?? [], startDate, calendarPolicy)
      planningEntities = expandProjectTemplatePlanningEntities(payload, startDate, calendarPolicy)
    } catch (error) {
      report(error)
    }
  }
  try {
    if (workItems.length > 0) await preflightProjectTemplateWorkItems(principal, target.teamId, workItems, report)
    else await readTemplateTargetTeam(principal.directoryId, target.teamId)
  } catch (error) {
    report(error)
  }
  await preflightProjectTemplatePlanning(principal, target, payload, workItems, planningEntities, report)
  await previewProjectTemplatePlanningCapacity(
    principal,
    planningEntities.length + (payload.dependencies?.length ?? 0),
    report,
  )
  const dates = [
    ...workItems.map((workItem) => workItem.schedule.endDate),
    ...planningEntities.map((entity) => entity.range.endDate),
  ].sort()
  const endDate = dates.at(-1)
  return {
    kind: 'project',
    teamId: target.teamId,
    name,
    templateVersion: template.version,
    calendarFingerprint: createProjectTemplateCalendarFingerprint(calendarPolicy),
    ...(needsStartDate && target.startDate ? { startDate: target.startDate } : {}),
    ...(endDate === undefined ? {} : { endDate }),
    workItems: workItems.map((workItem) => ({
      wbsNumber: workItem.wbsNumber,
      title: workItem.title,
      startDate: workItem.schedule.startDate,
      endDate: workItem.schedule.endDate,
    })),
    planningEntities: planningEntities.map((entity) => {
      const phaseTitle = entity.parentIndex === undefined ? undefined : planningEntities[entity.parentIndex]?.title
      return {
        type: entity.type,
        title: entity.title,
        ...(phaseTitle === undefined ? {} : { phaseTitle }),
        startDate: entity.range.startDate,
        endDate: entity.range.endDate,
      }
    }),
    dependencyCount: payload.dependencies?.length ?? 0,
    errors,
  }
}

/**
 * Reports a preview whose Planning entities and dependencies cannot fit in the live Planning graph.
 *
 * Each new Phase, Milestone, and dependency takes at least one live row, so this finds a graph
 * that is full or has fewer rows left than the template needs. Byte usage cannot be told in
 * advance and is still enforced when each write commits. Only a preview runs this: on a retried
 * application some of these rows already exist.
 *
 * @param principal - Workspace administrator previewing the application.
 * @param rowCount - Planning entities and dependencies the application would create.
 * @param report - Receives the problem.
 */
async function previewProjectTemplatePlanningCapacity(
  principal: WorkspacePrincipal,
  rowCount: number,
  report: ProjectTemplateIssueReporter,
) {
  if (rowCount === 0) return
  const { capacity } = await workItemDependencies.planning.get(principal.directoryId, { workItems: [] })
  if (capacity.level === 'full' || capacity.liveRowCount + rowCount > capacity.liveRowCapacity) {
    report(new AutomationError(
      'payload-too-large',
      'PlanningCapacityExceeded',
      'Planning does not have room for the template\'s Phases, Milestones, and dependencies. ' +
        'Archive Planning items no longer needed, then preview again.',
    ))
  }
}

/**
 * Turns a problem found by a check into a preview error.
 *
 * @param error - Problem raised by a check.
 * @returns Its stable code and safe message.
 * @throws The error itself when it is not about the template or target, such as a server failure.
 */
function readProjectTemplatePreviewError(error: unknown): Pick<AutomationProjectTemplatePreviewError, 'code' | 'message'> {
  const converted = toProjectTemplatePlanningError(error)
  if (converted instanceof AutomationError && converted.category !== 'unavailable') {
    return { code: converted.code, message: converted.message }
  }
  if (
    (
      converted instanceof WorkItemConfigurationError ||
      converted instanceof ProjectDataError ||
      converted instanceof WorkspaceAccessError ||
      converted instanceof WorkItemScheduleError
    ) &&
    converted.status < 500
  ) {
    return { code: converted.code, message: converted.message }
  }
  throw converted
}

/**
 * Fingerprints a working calendar, so an application can check that it counts days with the
 * calendar its accepted preview used.
 *
 * @param calendarPolicy - Workspace working calendar.
 * @returns Opaque fingerprint that changes whenever the calendar's days change.
 */
export function createProjectTemplateCalendarFingerprint(calendarPolicy: WorkItemScheduleCalendarPolicy): string {
  return createHash('sha256').update(JSON.stringify({
    timeZone: calendarPolicy.timeZone,
    workingWeekdays: [...calendarPolicy.workingWeekdays].sort(),
    holidays: [...calendarPolicy.holidays].sort(),
  })).digest('base64url')
}
