import type { Context } from 'hono'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { CognitoServiceError } from '../../modules/authentication'
import { type ProjectDirectoryResponse } from '../../modules/directory'
import { isTeamIssueNotFoundError, type TeamIssueResponseItem } from '../../modules/work-items'
import {
  createWorkItemRelationIds,
  WORK_ITEM_PROJECTED_RELATION_TYPES,
} from '../../modules/work-items/work-item-configuration'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import {
  WorkspaceSearchError,
  createTaskViewProjectScopeKey,
  type SavedViewAccessScope,
  type TaskViewAccessScope,
  type WorkspaceSearchAccessScope,
  type WorkspaceSearchDocument,
  type WorkspaceSearchProjectionWriteOptions,
} from '../../modules/workspace-search/workspace-search'
import { evaluateEnterpriseAccess } from '../../modules/enterprise-identity'
import {
  type DocumentAccessContext,
  type DocumentAuthorizationFenceSnapshot,
  type DocumentProjectRole,
} from '../../modules/documents'
import {
  requireAppDependencies,
  workItemDependencies,
  workspaceDependencies,
} from './app-dependencies'
import {
  createWorkItemSearchDocument,
  workItemSearchWriteOptions,
  projectWorkItemSearchDocumentBestEffort,
  readDocumentAuthorizationSnapshot,
  resolveEnterpriseDocumentScopeAccess,
} from './document-access'
import { toAuthErrorResponse } from './http'
import {
  canWriteTaskViews,
  createDocumentEnterpriseScopeBoundary,
  getEffectiveProjectScopeAccessList,
  getGloballyUniqueProjectIds,
  hasEnterpriseWorkspacePermission,
  resolveProjectAccessTeamId,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from './project-access'
import { projectAccessAllows, toWorkspaceAccessErrorResponse } from './workspace-access'

/**
 * Checks whether Workspace search projection is enabled for the current request binding.
 *
 * @returns `true` when search documents should be projected.
 */
export function isWorkspaceSearchProjectionEnabled() {
  return requireAppDependencies().workItems.workspaceSearchProjectionEnabled
}

/**
 * Updates or removes the search document after a Work Item mutation without failing the request.
 *
 * @param workspaceId - Workspace that scopes the operation.
 * @param issue - Work Item response item.
 * @param operation - Operation name used in logs.
 */
export async function projectWorkItemMutationSearchDocumentBestEffort(
  workspaceId: string,
  issue: TeamIssueResponseItem,
  operation: string,
) {
  if (issue.archivedAt) {
    await deleteWorkspaceSearchDocumentBestEffort(
      workspaceId,
      'work-item',
      `team/${issue.teamId}/issue/${issue.id}`,
      operation,
    )
    return
  }
  await projectWorkItemSearchDocumentBestEffort(workspaceId, issue, operation)
}

/**
 * Projects a Work Item a create returned without failing the request.
 *
 * A new Work Item has no relations yet, so it is projected without reading them. A replay returns
 * a row stored earlier, which may have gained relations or been archived since; it is repaired from
 * the row as stored now, settling an archive or restore that lands meanwhile.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param issue - Work Item the create returned.
 * @param replayed - Whether the create returned a row stored earlier.
 * @param operation - Operation name used in logs.
 * @param correlationId - Correlation ID of the request, for the failure log.
 * @returns Nothing; the projection is best-effort.
 */
export async function projectCreatedWorkItemSearchDocumentBestEffort(
  workspaceId: string,
  issue: TeamIssueResponseItem,
  replayed: boolean,
  operation: string,
  correlationId: string | undefined,
) {
  if (replayed) {
    await repairReplayedWorkItemSearchDocumentBestEffort(workspaceId, issue.teamId, issue.id, operation, correlationId)
    return
  }
  await projectWorkItemSearchDocumentBestEffort(workspaceId, issue, operation, [])
}

/** Reads of the replayed Work Item a repair makes at most before it gives up on settling. */
const REPLAY_SEARCH_REPAIR_MAX_READS = 3

/**
 * Restores the search document of a Work Item a replay returns without reaching the storage
 * adapter, such as a stored receipt or an already converted Request.
 *
 * The first send may have committed the Work Item and then failed to project it. The Work Item is
 * read strongly as stored now, with its current relations, and an archived one stays out of search.
 * The search document carries no archive state, so an archive or restore that lands between the
 * read and the write would leave it wrong; the Work Item and its relations are read again after
 * the write, and a changed revision or relation projects that state instead. A Work Item deleted
 * meanwhile has its document removed again. Other failures only log, as for the first send.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item the replay returns.
 * @param operation - Operation name used in logs.
 * @param correlationId - Correlation ID of the replayed request, for the failure log.
 * @returns Nothing; the projection is best-effort.
 */
export async function repairReplayedWorkItemSearchDocumentBestEffort(
  workspaceId: string,
  teamId: string,
  workItemId: string,
  operation: string,
  correlationId: string | undefined,
) {
  if (!isWorkspaceSearchProjectionEnabled()) return
  try {
    let issue = await readReplayedWorkItem(workspaceId, teamId, workItemId)
    for (let read = 1; read < REPLAY_SEARCH_REPAIR_MAX_READS; read += 1) {
      const projectedRelationIds = await writeReplayedWorkItemSearchDocument(workspaceId, issue)
      const current = await readReplayedWorkItem(workspaceId, teamId, workItemId)
      // A relation added or removed meanwhile does not advance the revision, so the relations
      // projected are read again too before the repair counts as settled.
      if (
        current.revision === issue.revision &&
        current.archivedAt === issue.archivedAt &&
        (projectedRelationIds === undefined ||
          sameRelationIds(projectedRelationIds, await readProjectedRelationIds(workspaceId, current)))
      ) {
        return
      }
      issue = current
    }
    await writeReplayedWorkItemSearchDocument(workspaceId, issue)
  } catch (error) {
    // The Work Item was deleted meanwhile, and its deletion removed the search document before the
    // repair may have written it back, so the document is removed again.
    if (isTeamIssueNotFoundError(error)) {
      await deleteWorkspaceSearchDocumentBestEffort(workspaceId, 'work-item', `team/${teamId}/issue/${workItemId}`, operation)
      return
    }
    console.error(`Workspace search projection failed after ${operation}.`, {
      correlationId,
      ...describeSafeError(error),
    })
  }
}

/**
 * Writes the search document of a replayed Work Item as read, letting a failure reach the repair
 * so it is logged with the replayed request's correlation ID.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param issue - Work Item as read.
 * @returns The relation IDs written, or undefined once an archived Work Item's document is removed.
 */
async function writeReplayedWorkItemSearchDocument(workspaceId: string, issue: TeamIssueResponseItem) {
  const entityId = `team/${issue.teamId}/issue/${issue.id}`
  // The search document has no archive state, so an archived Work Item stays out of search. The
  // delete is fenced by the archived revision, so a restore projected meanwhile is not removed.
  if (issue.archivedAt) {
    await workItemDependencies.workspaceSearch.deleteDocument(workspaceId, 'work-item', entityId, workItemSearchWriteOptions(issue))
    return undefined
  }
  const relationIds = await readProjectedRelationIds(workspaceId, issue)
  await workItemDependencies.workspaceSearch.upsertDocument(
    createWorkItemSearchDocument(workspaceId, issue, relationIds),
    workItemSearchWriteOptions(issue),
  )
  return relationIds
}

/**
 * Reads the relations of a Work Item that its search document carries.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param issue - Work Item as read.
 * @returns The projected relation IDs.
 */
async function readProjectedRelationIds(workspaceId: string, issue: TeamIssueResponseItem) {
  const { relations } = await workItemDependencies.workItemConfigurations.listRelations(
    workspaceId,
    issue.teamId,
    issue.id,
    { types: WORK_ITEM_PROJECTED_RELATION_TYPES },
  )
  return createWorkItemRelationIds(relations, issue.id)
}

/**
 * Compares two lists of relation IDs regardless of order.
 *
 * @param left - First list.
 * @param right - Second list.
 * @returns Whether both hold the same IDs.
 */
function sameRelationIds(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false
  const remaining = new Set(right)
  return left.every((id) => remaining.has(id))
}

/**
 * Reads a replayed Work Item strongly, so one committed just before is seen.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item the replay returns.
 * @returns The Work Item as stored now.
 */
async function readReplayedWorkItem(workspaceId: string, teamId: string, workItemId: string) {
  return (await workItemDependencies.teamIssues.getTeamIssueDetail(workspaceId, teamId, workItemId, {
    consistentIssueRead: true,
    includeEvents: false,
  })).issue
}

/**
 * Classifies a failure for a log without its message, which may carry stored values.
 *
 * @param error - Failure to classify.
 * @returns The error name, code, and status when present.
 */
function describeSafeError(error: unknown) {
  if (typeof error !== 'object' || error === null) return { errorName: typeof error }
  const name = 'name' in error && typeof error.name === 'string' ? error.name : undefined
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined
  return {
    ...(name ? { errorName: name } : {}),
    ...(code ? { errorCode: code } : {}),
    ...(status === undefined ? {} : { errorStatus: status }),
  }
}

/** Search と saved view authorization に使う current directory snapshot です。 */
export type WorkspaceSearchContext = {
  /** Active Team/Project hierarchy です。 */
  directory: ProjectDirectoryResponse
  /** Search scope と Document ACL を解決した Planning authorization revision です。 */
  planningRevision: number
  /** Document ACL の current authorization generation です。 */
  documentAuthorizationRevision?: number
  /** Document source of truth の ACL 評価に使う current viewer です。 */
  documentAccess: DocumentAccessContext
  /** Search result の current viewer scope です。 */
  searchAccess: WorkspaceSearchAccessScope
  /** Saved view の current viewer scope です。 */
  savedViewAccess: SavedViewAccessScope
  /** Task view の current viewer scope without configuration-derived capabilities. */
  taskViewAccess: TaskViewAccessScope
}

/**
 * Reads the Project access set together with the Planning generation that authorized it.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param directory - Consistent active Team/Project directory snapshot.
 * @returns Project access entries and the generation that serialized the read.
 */
async function readWorkspaceSearchAuthorizationSnapshot(
  principal: WorkspacePrincipal,
  directory: ProjectDirectoryResponse,
) {
  if (principal.isSystemAdmin) {
    return {
      planningRevision: await workItemDependencies.planning.getAuthorizationRevision(
        principal.directoryId,
      ),
      projectAccesses: directory.teams.flatMap((team) => team.projects.map((project) => ({
        projectId: project.id,
        role: 'manager' as const,
      }))),
    }
  }

  const authorization = await readDocumentAuthorizationSnapshot(principal)
  return {
    planningRevision: authorization.planningRevision,
    projectAccesses: Object.entries(authorization.projectRoles).map(([projectId, role]) => ({
      projectId,
      role,
    })),
  }
}

/**
 * Reads the current workspace directory and search authorization snapshot.
 *
 * @param principal - Authenticated Workspace principal used for scope resolution.
 * @param options - Optional document revision and directory locale requirements.
 * @returns Current directory, project access, and revision state for AI resolution.
 */
export async function createWorkspaceSearchContext(
  principal: WorkspacePrincipal,
  options: {
    includeDocumentAuthorizationRevision?: boolean
    locale?: 'ja' | 'en'
  } = {},
): Promise<WorkspaceSearchContext> {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    options.locale ?? 'ja',
    true,
  )
  const authorization = await readWorkspaceSearchAuthorizationSnapshot(principal, directory)
  const documentAuthorizationRevision = options.includeDocumentAuthorizationRevision
    ? await workItemDependencies.documents.getAuthorizationRevision(principal.directoryId)
    : undefined
  const projectScopeAccesses = principal.isSystemAdmin
    ? directory.teams.flatMap((team) => team.projects.map((project) => ({
        teamId: team.id,
        projectId: project.id,
        role: 'manager' as const,
      })))
    : await getEffectiveProjectScopeAccessList(principal)
  const projectAccesses = authorization.projectAccesses
  const globallyUniqueProjectIds = getGloballyUniqueProjectIds(directory)
  const readableProjectIds = new Set(
    projectAccesses
      .filter((access) =>
        globallyUniqueProjectIds.has(access.projectId) && projectAccessAllows(access, 'viewer')
      )
      .map((access) => access.projectId),
  )
  const readableProjectScopeKeys = new Set(
    projectScopeAccesses.flatMap((access) => {
      if (!projectAccessAllows(access, 'viewer')) return []
      const teamId = resolveProjectAccessTeamId(access, directory)
      return teamId
        ? [createTaskViewProjectScopeKey(teamId, access.projectId)]
        : []
    }),
  )
  const roleWritableTeamIds = new Set<string>()
  const roleWritableProjectIds = new Set<string>()
  const roleWritableProjectScopeKeys = new Set<string>()
  for (const access of projectScopeAccesses) {
    if (!projectAccessAllows(access, 'member')) continue
    const teamId = resolveProjectAccessTeamId(access, directory)
    if (!teamId) continue
    roleWritableTeamIds.add(teamId)
    roleWritableProjectScopeKeys.add(
      createTaskViewProjectScopeKey(teamId, access.projectId),
    )
    if (globallyUniqueProjectIds.has(access.projectId)) {
      roleWritableProjectIds.add(access.projectId)
    }
  }
  const readableTeamIds = new Set(
    projectScopeAccesses.flatMap((access) => {
      if (!projectAccessAllows(access, 'viewer')) return []
      const teamId = resolveProjectAccessTeamId(access, directory)
      return teamId ? [teamId] : []
    }),
  )
  const activeTeamIds = new Set(directory.teams.map((team) => team.id))
  if (principal.isSystemAdmin) {
    for (const teamId of activeTeamIds) readableTeamIds.add(teamId)
  }
  for (const teamId of principal.enterpriseAuthorizedTeamIds ?? []) {
    if (activeTeamIds.has(teamId)) readableTeamIds.add(teamId)
  }
  const canManageReadableTaskViewTeams =
    principal.isSystemAdmin ||
    (
      principal.enterprisePermissions === undefined &&
      (principal.workspaceRole === 'owner' || principal.workspaceRole === 'admin')
    ) ||
    (
      principal.enterprisePermissions !== undefined &&
      hasEnterpriseWorkspacePermission(principal, 'workspace.manage')
    )
  const canWriteWorkspaceTaskViewScope =
    principal.isSystemAdmin ||
    (
      principal.enterprisePermissions === undefined
        ? principal.workspaceRole !== 'guest'
        : hasEnterpriseWorkspacePermission(principal, 'workspace.write')
    )
  const enterpriseManageableTeamIds = new Set<string>()
  const enterpriseManageableProjectScopeKeys = new Set<string>()
  const enterpriseWritableTeamIds = new Set<string>()
  const enterpriseWritableProjectIds = new Set<string>()
  const enterpriseWritableProjectScopeKeys = new Set<string>()
  const enterpriseEvaluation = principal.enterpriseAuthorizationEvaluation
  if (principal.enterprisePermissions !== undefined && enterpriseEvaluation) {
    for (const team of directory.teams) {
      const canManageTeam = evaluateEnterpriseAccess({
        permission: 'teams.manage',
        principal: enterpriseEvaluation.principal,
        assignments: enterpriseEvaluation.assignments,
        customRoles: enterpriseEvaluation.snapshot.customRoles,
        groupMappings: enterpriseEvaluation.groupMappings,
        resource: {
          workspaceId: principal.directoryId,
          kind: 'team',
          targetId: team.id,
        },
      }).allowed
      const canManageProject = team.projects.some((project) =>
        evaluateEnterpriseAccess({
          permission: 'projects.manage',
          principal: enterpriseEvaluation.principal,
          assignments: enterpriseEvaluation.assignments,
          customRoles: enterpriseEvaluation.snapshot.customRoles,
          groupMappings: enterpriseEvaluation.groupMappings,
          resource: {
            workspaceId: principal.directoryId,
            kind: 'project',
            targetId: project.id,
            parentTeamId: team.id,
          },
        }).allowed
      )
      if (canManageTeam || canManageProject) enterpriseManageableTeamIds.add(team.id)
      for (const project of team.projects) {
        // A Project default needs management of that exact Project; Team managers hold it too.
        if (
          canManageTeam ||
          evaluateEnterpriseAccess({
            permission: 'projects.manage',
            principal: enterpriseEvaluation.principal,
            assignments: enterpriseEvaluation.assignments,
            customRoles: enterpriseEvaluation.snapshot.customRoles,
            groupMappings: enterpriseEvaluation.groupMappings,
            resource: {
              workspaceId: principal.directoryId,
              kind: 'project',
              targetId: project.id,
              parentTeamId: team.id,
            },
          }).allowed
        ) {
          enterpriseManageableProjectScopeKeys.add(
            createTaskViewProjectScopeKey(team.id, project.id),
          )
        }
      }
      if (evaluateEnterpriseAccess({
        permission: 'work-items.write',
        principal: enterpriseEvaluation.principal,
        assignments: enterpriseEvaluation.assignments,
        customRoles: enterpriseEvaluation.snapshot.customRoles,
        groupMappings: enterpriseEvaluation.groupMappings,
        resource: {
          workspaceId: principal.directoryId,
          kind: 'team',
          targetId: team.id,
        },
      }).allowed) {
        enterpriseWritableTeamIds.add(team.id)
      }
      for (const project of team.projects) {
        if (!evaluateEnterpriseAccess({
          permission: 'work-items.write',
          principal: enterpriseEvaluation.principal,
          assignments: enterpriseEvaluation.assignments,
          customRoles: enterpriseEvaluation.snapshot.customRoles,
          groupMappings: enterpriseEvaluation.groupMappings,
          resource: {
            workspaceId: principal.directoryId,
            kind: 'project',
            targetId: project.id,
            parentTeamId: team.id,
          },
        }).allowed) {
          continue
        }
        enterpriseWritableProjectScopeKeys.add(
          createTaskViewProjectScopeKey(team.id, project.id),
        )
        if (globallyUniqueProjectIds.has(project.id)) {
          enterpriseWritableProjectIds.add(project.id)
        }
      }
    }
  }
  const canAccessWorkspaceTaskViewScope =
    principal.isSystemAdmin ||
    principal.enterprisePermissions === undefined ||
    principal.enterpriseRouteAuthorizedAtResource === true
  const manageableTeamIds = new Set(canManageReadableTaskViewTeams
    ? readableTeamIds
    : [
        ...enterpriseManageableTeamIds,
        ...(principal.enterprisePermissions === undefined
          ? projectScopeAccesses.flatMap((access) => {
              if (!projectAccessAllows(access, 'manager')) return []
              const teamId = resolveProjectAccessTeamId(access, directory)
              return teamId ? [teamId] : []
            })
          : []),
      ].filter((teamId) => readableTeamIds.has(teamId)))
  const manageableProjectScopeKeys = new Set(
    canManageReadableTaskViewTeams
      ? readableProjectScopeKeys
      : (principal.enterprisePermissions !== undefined
          ? [...enterpriseManageableProjectScopeKeys]
          : projectScopeAccesses.flatMap((access) => {
              if (!projectAccessAllows(access, 'manager')) return []
              const teamId = resolveProjectAccessTeamId(access, directory)
              return teamId ? [createTaskViewProjectScopeKey(teamId, access.projectId)] : []
            })
        ).filter((scopeKey) => readableProjectScopeKeys.has(scopeKey)),
  )
  const writableTeamIds = new Set(
    principal.isSystemAdmin
      ? readableTeamIds
      : principal.enterprisePermissions !== undefined
        ? [...enterpriseWritableTeamIds].filter((teamId) => readableTeamIds.has(teamId))
        : [...roleWritableTeamIds].filter((teamId) => readableTeamIds.has(teamId)),
  )
  const writableProjectIds = new Set(
    principal.isSystemAdmin
      ? readableProjectIds
      : principal.enterprisePermissions !== undefined
        ? [...enterpriseWritableProjectIds].filter((projectId) => readableProjectIds.has(projectId))
        : [...roleWritableProjectIds].filter((projectId) => readableProjectIds.has(projectId)),
  )
  const writableProjectScopeKeys = new Set(
    principal.isSystemAdmin
      ? readableProjectScopeKeys
      : principal.enterprisePermissions !== undefined
        ? [...enterpriseWritableProjectScopeKeys].filter((scopeKey) =>
            readableProjectScopeKeys.has(scopeKey)
          )
        : [...roleWritableProjectScopeKeys].filter((scopeKey) =>
            readableProjectScopeKeys.has(scopeKey)
          ),
  )
  const projectRoles = Object.fromEntries(
    projectAccesses.flatMap(({ projectId, role }) =>
      role === undefined ? [] : [[projectId, role]]
    ),
  ) as Record<string, DocumentProjectRole>
  const enterpriseDocumentScopeAccess =
    resolveEnterpriseDocumentScopeAccess(
      principal,
      directory,
    )

  return {
    directory,
    planningRevision: authorization.planningRevision,
    documentAuthorizationRevision,
    documentAccess: {
      memberKey: principal.userKey,
      workspaceRole: principal.workspaceRole,
      isSystemAdmin: principal.isSystemAdmin,
      authorizationSnapshots: [{
        workspaceId: principal.directoryId,
        ...(principal.principalKind === 'service-account'
          ? {}
          : {
              workspaceMemberKey: principal.userKey,
              workspaceMemberVersion: principal.workspaceMember.version,
            }),
        planningRevision: authorization.planningRevision,
        ...(principal.enterpriseIdentityControlRevision === undefined
          ? {}
          : {
              enterpriseControlRevision:
                principal.enterpriseIdentityControlRevision,
            }),
        ...(principal.enterpriseOrgStructureRevision === undefined
          ? {}
          : { orgStructureRevision: principal.enterpriseOrgStructureRevision }),
      } satisfies DocumentAuthorizationFenceSnapshot],
      ...(enterpriseDocumentScopeAccess ?? {
        projectRoles,
        ...createDocumentEnterpriseScopeBoundary(
          principal,
        ),
      }),
    },
    searchAccess: {
      viewerUserId: principal.userKey,
      isSystemAdmin: principal.isSystemAdmin,
      projectIds: readableProjectIds,
      teamIds: readableTeamIds,
    },
    savedViewAccess: {
      viewerUserId: principal.userKey,
      isSystemAdmin: principal.isSystemAdmin,
      canManageSharedViews:
        principal.isSystemAdmin ||
        principal.workspaceRole === 'owner' ||
        principal.workspaceRole === 'admin',
      canWrite: principal.workspaceRole !== 'guest',
      teamIds: readableTeamIds,
      manageableTeamIds,
    },
    taskViewAccess: {
      viewerUserId: principal.userKey,
      isSystemAdmin: principal.isSystemAdmin,
      canAccessWorkspaceScope: canAccessWorkspaceTaskViewScope,
      canWriteWorkspaceScope: canWriteWorkspaceTaskViewScope,
      canManageSharedViews:
        canAccessWorkspaceTaskViewScope && canManageReadableTaskViewTeams,
      canWrite: canWriteTaskViews(principal),
      teamIds: readableTeamIds,
      writableTeamIds,
      manageableTeamIds,
      manageableProjectScopeKeys,
      projectIds: readableProjectIds,
      writableProjectIds,
      projectScopeKeys: readableProjectScopeKeys,
      writableProjectScopeKeys,
    },
  }
}

/**
 * Rechecks the Planning generation before exposing a rehydrated search result.
 *
 * @param workspaceId - Workspace whose Project authorization is being checked.
 * @param expectedPlanningRevision - Generation captured when the search context was built.
 * @param expectedDocumentAuthorizationRevision - Document ACL generation captured with the context.
 * @param expectedDocumentAccess - Document authorization generations captured with the context.
 * @returns Whether the original Project access snapshot is still current.
 */
export async function isWorkspaceSearchAuthorizationCurrent(
  workspaceId: string,
  expectedPlanningRevision: number,
  expectedDocumentAuthorizationRevision?: number,
  expectedDocumentAccess?: DocumentAccessContext,
): Promise<boolean> {
  const authorizationSnapshots = expectedDocumentAccess?.authorizationSnapshots ?? []
  const memberSnapshots = authorizationSnapshots.filter((snapshot) =>
    snapshot.workspaceMemberKey !== undefined || snapshot.workspaceMemberVersion !== undefined
  )
  const enterpriseSnapshots = authorizationSnapshots.filter((snapshot) =>
    snapshot.enterpriseControlRevision !== undefined
  )
  const orgStructureSnapshots = authorizationSnapshots.filter((snapshot) =>
    snapshot.orgStructureRevision !== undefined
  )
  const [planningRevision, documentAuthorizationRevision, enterpriseSnapshot, members, orgStructure] = await Promise.all([
    workItemDependencies.planning.getAuthorizationRevision(workspaceId),
    expectedDocumentAuthorizationRevision === undefined
      ? Promise.resolve(undefined)
      : workItemDependencies.documents.getAuthorizationRevision(workspaceId),
    enterpriseSnapshots.length === 0
      ? Promise.resolve(undefined)
      : workspaceDependencies.enterpriseIdentity.read.getSnapshot(workspaceId),
    Promise.all(memberSnapshots.map((snapshot) =>
      snapshot.workspaceMemberKey === undefined
        ? Promise.resolve(undefined)
        : workspaceDependencies.workspaceAccess.getActiveMember(
            workspaceId,
            snapshot.workspaceMemberKey,
          )
    )),
    orgStructureSnapshots.length === 0
      ? Promise.resolve(undefined)
      : workspaceDependencies.projectDirectory.getOrgStructure(workspaceId, true),
  ])
  return authorizationSnapshots.every((snapshot) => snapshot.workspaceId === workspaceId) &&
    planningRevision === expectedPlanningRevision &&
    (expectedDocumentAuthorizationRevision === undefined ||
      documentAuthorizationRevision === expectedDocumentAuthorizationRevision) &&
    memberSnapshots.every((snapshot, index) =>
      snapshot.workspaceMemberKey !== undefined &&
      snapshot.workspaceMemberVersion !== undefined &&
      members[index]?.version === snapshot.workspaceMemberVersion
    ) &&
    enterpriseSnapshots.every((snapshot) =>
      enterpriseSnapshot?.controlRevision === snapshot.enterpriseControlRevision
    ) &&
    orgStructureSnapshots.every((snapshot) =>
      orgStructure?.revision === snapshot.orgStructureRevision
    )
}

/**
 * Splits an indexed Work Item ID using the Team recorded on the search document.
 *
 * Work Item IDs may contain `/`, which the plain grammar cannot split. When the document
 * carries its Team, the Team prefix is matched literally and the rest is the Work Item ID,
 * and an ID that names another Team is rejected; only a document without a Team uses the
 * plain grammar. Search identities are only written for Team IDs
 * without `/`, because such an identity could also belong to another `(teamId, issueId)`
 * pair; a document naming such a Team is not resolved.
 *
 * @param value - Indexed ID in the form `team/<teamId>/issue/<issueId>`.
 * @param teamId - Team recorded on the search document, when present.
 * @returns The Team and Work Item IDs, or undefined when the ID does not match.
 */
export function parseSearchWorkItemEntityIdForTeam(value: string | undefined, teamId: string | undefined) {
  if (!teamId) return parseSearchWorkItemEntityId(value)
  if (teamId.includes('/')) return undefined
  // A document whose ID names another Team is inconsistent and is not resolved.
  const prefix = `team/${teamId}/issue/`
  const issueId = value?.startsWith(prefix) ? value.slice(prefix.length) : undefined
  return issueId ? { teamId, issueId } : undefined
}

/**
 * Parses a Work Item search entity ID into its Team and Work Item IDs.
 *
 * @param value - Raw input value.
 * @returns The parsed IDs, or `undefined` when the ID is not a Work Item entity ID.
 */
export function parseSearchWorkItemEntityId(value: string | undefined) {
  const match = value?.match(/^team\/([^/]+)\/issue\/([^/]+)$/u)
  return match?.[1] && match[2]
    ? { teamId: match[1], issueId: match[2] }
    : undefined
}

/**
 * Converts Workspace search failures into an HTTP error response.
 *
 * @param c - Hono request context.
 * @param error - Error raised by the operation.
 * @returns The HTTP error response.
 */
export function toWorkspaceSearchErrorResponse(c: Context, error: unknown) {
  if (error instanceof WorkspaceSearchError) {
    const status = error.status === 400 || error.status === 403 || error.status === 404 ||
      error.status === 409 || error.status === 413 || error.status === 503
      ? error.status
      : 502
    return c.json({ code: error.code, message: error.message }, status)
  }
  if (error instanceof WorkspaceAccessError) return toWorkspaceAccessErrorResponse(c, error)
  if (error instanceof CognitoServiceError) return toAuthErrorResponse(c, error)
  return toProjectDataErrorResponse(c, error)
}

/**
 * Writes a Workspace search document and logs instead of failing the request on errors.
 *
 * @param createDocument - Factory for the search document.
 * @param operation - Operation name used in logs.
 * @param options - Optional source revision, so an older projection never replaces a newer one,
 *   and whether the stored creator is kept.
 */
export async function projectWorkspaceSearchDocumentBestEffort(
  createDocument: () => WorkspaceSearchDocument,
  operation: string,
  options?: WorkspaceSearchProjectionWriteOptions,
) {
  if (!isWorkspaceSearchProjectionEnabled()) return
  try {
    await workItemDependencies.workspaceSearch.upsertDocument(createDocument(), options)
  } catch (error) {
    console.error(`Workspace search projection failed after ${operation}.`, error)
  }
}

/** Snapshot of a Team or Project row that its search document is built from. */
export type DirectorySearchSource = {
  /** Whether the row is archived, so its search document must be absent. */
  archived: boolean
  /** Revision of everything the document reflects, including archives and restores. */
  sourceRevision: number
}

/**
 * Brings the search document of a Team or Project in line with its row, and logs instead of
 * failing the request on errors.
 *
 * Every write is fenced by the row's revision, which archives and restores also advance. An
 * active row is projected and then read again: a projection delayed past an archive would
 * otherwise recreate the document after the archive removed it. An archived row has its
 * document removed unless a newer revision, written after a later restore, replaced it.
 *
 * @param workspaceId - Workspace that scopes the operation.
 * @param entityType - Search entity type of the row.
 * @param entityId - Search entity ID of the row.
 * @param readSource - Strongly consistent read of the row; undefined when there is nothing to
 *   project.
 * @param createDocument - Builds the search document of an active row.
 * @param operation - Operation name used in logs.
 */
export async function syncDirectorySearchDocumentBestEffort<Source extends DirectorySearchSource>(
  workspaceId: string,
  entityType: 'team' | 'project',
  entityId: string,
  readSource: () => Promise<Source | undefined>,
  createDocument: (source: Source) => WorkspaceSearchDocument,
  operation: string,
) {
  if (!isWorkspaceSearchProjectionEnabled()) return
  const search = workItemDependencies.workspaceSearch
  try {
    const source = await readSource()
    if (!source) return
    if (!source.archived) {
      // Rows never renamed, edited, or archived have no revision, so they leave revisioned
      // documents alone.
      await search.upsertDocument(
        createDocument(source),
        source.sourceRevision > 0
          ? { preserveCreator: true, sourceRevision: source.sourceRevision }
          : { preserveCreator: true, unrevisioned: true },
      )
    }
    const current = source.archived ? source : await readSource()
    if (!current?.archived) return
    // An archive advances the revision; a row archived before revisions were counted has none.
    await search.deleteDocument(
      workspaceId,
      entityType,
      entityId,
      current.sourceRevision > 0 ? { sourceRevision: current.sourceRevision } : undefined,
    )
  } catch (error) {
    console.error(`Workspace search projection failed after ${operation}.`, error)
  }
}

/**
 * Deletes a Workspace search document and logs instead of failing the request on errors.
 *
 * @param workspaceId - Workspace that scopes the operation.
 * @param entityType - Search entity type.
 * @param entityId - Search entity ID.
 * @param operation - Operation name used in logs.
 */
export async function deleteWorkspaceSearchDocumentBestEffort(
  workspaceId: string,
  entityType: WorkspaceSearchDocument['entityType'],
  entityId: string,
  operation: string,
) {
  if (!isWorkspaceSearchProjectionEnabled()) return
  try {
    await workItemDependencies.workspaceSearch.deleteDocument(workspaceId, entityType, entityId)
  } catch (error) {
    console.error(`Workspace search projection delete failed after ${operation}.`, error)
  }
}

/**
 * Reads the synchronous Workspace Search projection feature flag.
 *
 * @returns Whether request-time search projection is enabled.
 */
export function shouldEnableWorkspaceSearchProjection() {
  return loadServerConfig().workspaceSearchProjectionEnabled
}
