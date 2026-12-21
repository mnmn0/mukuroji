import { type CuratedContextActorSnapshot, type EnterprisePermissionId } from '@mukuroji/contracts'
import type { Context } from 'hono'
import { type AppDependencies } from '../../app/composition/app-dependencies'
import {
  createOrgStructureRevisionConditionCheck,
  ProjectDataError,
  projectRoleWeights,
  type ProjectAccessEntry,
  type ProjectDirectoryResponse,
  type ProjectDirectoryTeamResponse,
  type ProjectRole,
} from '../../modules/directory'
import { type AuditActorKind, type MutationAuditContext } from '../../modules/audit/audit'
import { isTeamIssueNotFoundError } from '../../modules/work-items'
import {
  WorkspaceAccessError,
  type WorkspaceMember,
  type WorkspaceMemberStatus,
  type WorkspaceRole,
} from '../../modules/workspace-access/workspace-access'
import { isManagerProjectAccess } from '../../modules/workspace-access/domain/member-deactivation-blockers'
import { type CustomerAuthorizationScope } from '../../modules/customers'
import { type TriageAuthorizationConditionChecks } from '../../modules/triage'
import {
  evaluateEnterpriseAccess,
  type EnterpriseAuthorizationResource,
  type EnterprisePrincipalContext,
} from '../../modules/enterprise-identity'
import { type DocumentAccessContext, type DocumentProjectRole } from '../../modules/documents'
import { workspaceDependencies } from './app-dependencies'
import {
  type EnterpriseAuthorizationEvaluationSnapshot,
  type EnterpriseProjectScopeAccess,
  type EnterpriseTeamAccess,
  isSameEnterpriseAuthorizationResource,
  resolveEnterpriseDocumentRole,
} from './enterprise-access'
import { createRequestMutationContext } from './http'
import { getEnv } from './runtime-config'
import {
  createWorkspaceMutationContextForActor,
  findTeamProjectAccess,
  projectAccessAllows,
  projectAccessAppliesToTeam,
  type TeamPermissionContext,
  type TeamPermissionReadContext,
  toWorkspaceAccessErrorResponse,
} from './workspace-access'

/**
 * プロジェクトデータへのアクセス範囲を表す認可済み principal です。
 */
export type ProjectPrincipal = {
  /**
   * Cognito user から解決した directory partition key です。
   */
  directoryId: string
  /**
   * ログやエラー調査で参照するユーザー識別子です。
   */
  userKey: string
  /**
   * Audit actor に使う Cognito sub または immutable username です。
   */
  actorId: string
  /**
   * Cognito グループでシステム管理者として扱うかどうかです。
   */
  isSystemAdmin: boolean
  /**
   * access token に含まれていた Cognito グループ名です。
   */
  groups: string[]
  /**
   * Interactive user、service account、break-glass の区別です。
   */
  principalKind?: EnterprisePrincipalContext['kind']
  /**
   * Break-glass elevation 中の audit correlation に使う activation ID です。
   */
  enterpriseBreakGlassActivationId?: string
  /**
   * Access token を plaintext 保存せず session-bound elevation に使う SHA-256 digest です。
   */
  enterpriseAuthenticationSessionId?: string
  /**
   * Current route/resource 上で有効な enterprise permission です。
   */
  enterprisePermissions?: EnterprisePermissionId[]
  /**
   * 認証・認可時に読んだ Enterprise CONTROL revision です。
   */
  enterpriseIdentityControlRevision?: number
  /**
   * OrgUnit structure revision read to expand the principal's OrgUnit scopes (ADR 0097). Present
   * only when an OrgUnit scope was resolved, so mutations fence on it at commit time.
   */
  enterpriseOrgStructureRevision?: number
  /**
   * Current request の enterprise authorization で評価した resource です。
   */
  enterpriseAuthorizationResource?: EnterpriseAuthorizationResource
  /**
   * Current request の route を許可した enterprise permission です。
   */
  enterpriseGrantedRoutePermission?: EnterprisePermissionId
  /**
   * Current request の route 候補として実際に許可された enterprise permission 一覧です。
   */
  enterpriseGrantedRoutePermissions?: EnterprisePermissionId[]
  /**
   * Current request を URL/resource そのものの scope で許可したかどうかです。
   */
  enterpriseRouteAuthorizedAtResource?: boolean
  /**
   * Current request の permission でアクセスできる Project と相当 role です。
   */
  enterpriseProjectAccesses?: ProjectAccessEntry[]
  /**
   * Current request permission set for each Team-qualified Project scope.
   */
  enterpriseProjectScopeAccesses?: EnterpriseProjectScopeAccess[]
  /**
   * Current request の permission で独立してアクセスできる Team ID 一覧です。
   */
  enterpriseAuthorizedTeamIds?: string[]
  /**
   * Current request で Team ごとに有効な enterprise permission です。
   */
  enterpriseTeamAccesses?: EnterpriseTeamAccess[]
  /**
   * Enterprise directory/assignment が legacy Project ACL より権威を持つかどうかです。
   */
  enterpriseLegacyProjectAccessSuppressed?: boolean
  /**
   * Search/notification など current route と異なる resource permission を安全に再評価する snapshot です。
   */
  enterpriseAuthorizationEvaluation?: EnterpriseAuthorizationEvaluationSnapshot
  /**
   * Team-qualified Project access for a principal whose content authorization is delegated to legacy ACLs.
   */
  legacyProjectScopeAccesses?: ProjectAccessEntry[]
  /**
   * Whether a principal delegated to legacy ACLs can read Workspace-scoped Planning content.
   */
  legacyWorkspaceScopeReadable?: boolean
}

/**
 * active Workspace membership を検証済みの principal です。
 */
export type WorkspacePrincipal = ProjectPrincipal & {
  /**
   * DynamoDB から検証した active Workspace member です。
   */
  workspaceMember: WorkspaceMember
  /**
   * Workspace 全体で付与された role です。
   */
  workspaceRole: WorkspaceRole
  /**
   * 認証時点の Workspace member status です。
   */
  workspaceMemberStatus: WorkspaceMemberStatus
}

/** Short-lived document Project role caches keyed by dependency graph. */
export const documentProjectRolesCaches = new WeakMap<
  Readonly<AppDependencies>,
  Map<string, {
    /** Cache entry の失効時刻です。 */
    expiresAt: number
    /** Role snapshot と同時に確認した Workspace member version です。 */
    workspaceMemberVersion: number
    /** Active Project hierarchy を直列化する Planning revision です。 */
    planningRevision: number
    /** Project role read の共有中または解決済み promise です。 */
    value: Promise<Record<string, DocumentProjectRole>>
  }>
>()

/** Lifetime of a document Project role cache entry in milliseconds. */
export const documentProjectRolesCacheTtlMs = 1_000

/** Workspace resource そのものに Enterprise permission があるか判定します。 */
export function hasEnterpriseWorkspacePermission(
  principal: ProjectPrincipal,
  permission: EnterprisePermissionId,
) {
  return principal.enterpriseRouteAuthorizedAtResource === true &&
    principal.enterpriseAuthorizationResource?.kind === 'workspace' &&
    principal.enterprisePermissions?.includes(permission) === true
}

/**
 * Creates the audit mutation context for an API mutation and maps invalid headers to a data error.
 *
 * @param c - Hono request context.
 * @param principal - Authenticated Workspace principal.
 * @param body - Request body recorded in the audit context.
 * @param idempotencyKeyOverride - Idempotency key that replaces the request header.
 * @returns The mutation audit context.
 */
export function createApiMutationContext(
  c: Context,
  principal: ProjectPrincipal,
  body: unknown,
  idempotencyKeyOverride?: string,
): MutationAuditContext {
  try {
    return createRequestMutationContext(
      c,
      principal.directoryId,
      principal.actorId,
      principal.userKey,
      body,
      idempotencyKeyOverride,
      resolveEnterpriseAuditActorKind(principal),
      principal.enterpriseBreakGlassActivationId,
    )
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw new ProjectDataError(400, 'InvalidProjectWrite', error.message)
    }

    throw error
  }
}

/**
 * Creates the audit mutation context for a Workspace mutation performed by the principal.
 *
 * @param c - Hono request context.
 * @param principal - Authenticated Workspace principal.
 * @param body - Request body recorded in the audit context.
 * @param idempotencyKeyOverride - Idempotency key that replaces the request header.
 * @returns The mutation audit context.
 */
export function createWorkspaceMutationContext(
  c: Context,
  principal: ProjectPrincipal,
  body: unknown,
  idempotencyKeyOverride?: string,
) {
  return createWorkspaceMutationContextForActor(
    c,
    principal.directoryId,
    principal.actorId,
    principal.userKey,
    body,
    idempotencyKeyOverride,
    resolveEnterpriseAuditActorKind(principal),
    principal.enterpriseBreakGlassActivationId,
  )
}

/**
 * Resolves the audit actor kind for the principal.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns The audit actor kind.
 */
export function resolveEnterpriseAuditActorKind(principal: ProjectPrincipal): AuditActorKind {
  if (principal.principalKind === 'service-account') return 'service'
  if (principal.principalKind === 'break-glass') return 'break-glass'
  return 'user'
}

/**
 * Creates the document scope restriction derived from enterprise permissions.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns The document scope boundary.
 */
export function createDocumentEnterpriseScopeBoundary(
  principal: WorkspacePrincipal,
): Pick<
  DocumentAccessContext,
  'restrictToAuthorizedScopes' | 'workspaceScopeRole'
> {
  if (principal.enterprisePermissions === undefined) return {}
  const workspaceScopeRole =
    principal.enterpriseRouteAuthorizedAtResource
      ? resolveEnterpriseDocumentRole(
          principal.enterprisePermissions,
        )
      : undefined
  return {
    restrictToAuthorizedScopes: true,
    ...(workspaceScopeRole === undefined
      ? {}
      : { workspaceScopeRole }),
  }
}

/**
 * Evaluates an Enterprise permission at the Workspace resource, independently of the route.
 *
 * Route-level authorization may have been evaluated at a narrower resource such as a Team or
 * Project. Decisions that require Workspace-wide authority use this check instead.
 *
 * @param principal - Authenticated Workspace principal.
 * @param permission - Enterprise permission to evaluate.
 * @returns Whether the principal holds the permission Workspace-wide.
 */
export function hasEnterprisePermissionAtWorkspace(
  principal: WorkspacePrincipal,
  permission: EnterprisePermissionId,
): boolean {
  return hasEnterprisePermissionAtResource(principal, permission, {
    workspaceId: principal.directoryId,
    kind: 'workspace',
  })
}

/**
 * Evaluates an Enterprise permission at one resource, independently of the current route's
 * authorization, so a read route can describe what a later write route would allow.
 *
 * @param principal - Authenticated Workspace principal.
 * @param permission - Enterprise permission to evaluate.
 * @param resource - Workspace, Team, or Project resource to evaluate at.
 * @returns Whether the principal holds the permission at that resource.
 */
export function hasEnterprisePermissionAtResource(
  principal: ProjectPrincipal,
  permission: EnterprisePermissionId,
  resource: EnterpriseAuthorizationResource,
): boolean {
  const evaluation = principal.enterpriseAuthorizationEvaluation
  if (evaluation === undefined) return hasEnterpriseWorkspacePermission(principal, permission)
  return evaluateEnterpriseAccess({
    permission,
    principal: evaluation.principal,
    assignments: evaluation.assignments,
    customRoles: evaluation.snapshot.customRoles,
    groupMappings: evaluation.groupMappings,
    resource,
  }).allowed
}

/** Checks one Customer capability against the same Enterprise resource as the route. */
export function hasEnterpriseCustomerPermission(
  principal: WorkspacePrincipal,
  permission: EnterprisePermissionId,
  scope?: CustomerAuthorizationScope,
): boolean {
  const resource: EnterpriseAuthorizationResource = scope === undefined
    ? {
        workspaceId: principal.directoryId,
        kind: 'workspace',
      }
    : 'teamId' in scope
      ? {
          workspaceId: principal.directoryId,
          kind: 'team',
          targetId: scope.teamId,
        }
      : {
          workspaceId: principal.directoryId,
          kind: 'project',
          targetId: scope.projectId,
          ...(principal.enterpriseAuthorizationResource?.kind === 'project' &&
            principal.enterpriseAuthorizationResource.targetId === scope.projectId &&
            principal.enterpriseAuthorizationResource.parentTeamId !== undefined
            ? { parentTeamId: principal.enterpriseAuthorizationResource.parentTeamId }
            : {}),
        }
  const evaluation = principal.enterpriseAuthorizationEvaluation
  if (evaluation !== undefined) {
    return evaluateEnterpriseAccess({
      permission,
      principal: evaluation.principal,
      assignments: evaluation.assignments,
      customRoles: evaluation.snapshot.customRoles,
      groupMappings: evaluation.groupMappings,
      resource,
    }).allowed
  }
  if (!scope) return hasEnterpriseWorkspacePermission(principal, permission)
  return principal.enterpriseRouteAuthorizedAtResource === true &&
    isSameEnterpriseAuthorizationResource(principal.enterpriseAuthorizationResource, resource) &&
    principal.enterprisePermissions?.includes(permission) === true
}

/** Re-evaluates one Project's full Triage role from the authenticated Enterprise snapshot.
 *
 * The request-level Project list is intentionally derived from the GET route permission and can
 * therefore collapse a stronger write grant to viewer. Re-evaluating the write/manage permissions
 * against the same immutable authorization snapshot preserves the effective role without trusting
 * client state or performing a second directory read.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Parent Team for the Project resource.
 * @param projectId - Project whose Triage role is being projected.
 * @returns The strongest Enterprise Project role, or undefined when no Triage grant applies.
 */
export function resolveTriageEnterpriseProjectRole(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
): ProjectRole | undefined {
  const evaluation = principal.enterpriseAuthorizationEvaluation
  if (!evaluation) return undefined
  const resource: EnterpriseAuthorizationResource = {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: projectId,
    parentTeamId: teamId,
  }
  const allows = (permission: EnterprisePermissionId) =>
    evaluateEnterpriseAccess({
      permission,
      principal: evaluation.principal,
      assignments: evaluation.assignments,
      customRoles: evaluation.snapshot.customRoles,
      groupMappings: evaluation.groupMappings,
      resource,
    }).allowed
  if (allows('teams.write')) {
    return allows('teams.manage') ? 'manager' : 'member'
  }
  return allows('teams.read') ? 'viewer' : undefined
}

/**
 * Returns whether current Enterprise authorization covers the routed Team itself.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team route identifier.
 * @returns Whether Team-wide Enterprise permissions are authoritative for this request.
 */
export function isEnterpriseTriageTeamScope(
  principal: WorkspacePrincipal,
  teamId: string,
): boolean {
  return principal.enterpriseRouteAuthorizedAtResource === true &&
    (
      principal.enterpriseAuthorizationResource?.kind === 'workspace' ||
      principal.enterpriseAuthorizationResource?.kind === 'team' &&
        principal.enterpriseAuthorizationResource.targetId === teamId
    )
}

/** Creates the commit-time Enterprise authorization generation fence for a Triage action.
 *
 * @param principal The Enterprise-authorized Workspace principal.
 * @returns A CONTROL condition check when the Enterprise table is configured, or undefined for
 * local in-memory Enterprise authorization.
 */
export function createEnterpriseControlAuthorizationConditionCheck(
  principal: WorkspacePrincipal,
): TriageAuthorizationConditionChecks[number] | undefined {
  if (!getEnv('ENTERPRISE_IDENTITY_TABLE_NAME')?.trim()) return undefined
  const controlRevision = principal.enterpriseIdentityControlRevision
  if (controlRevision === undefined) {
    throw new ProjectDataError(
      503,
      'EnterpriseAuthorizationUnavailable',
      'Enterprise authorization state is unavailable for this Triage mutation.',
    )
  }
  return createEnterpriseControlRevisionConditionCheck(principal.directoryId, controlRevision)
}

/**
 * Creates the commit-time fence on the OrgUnit structure that expanded the principal's OrgUnit
 * scopes (ADR 0097), so a Team removed from an OrgUnit after authorization rejects the mutation.
 *
 * @param principal - Authorized Workspace principal.
 * @returns One condition check when an OrgUnit scope was resolved, otherwise none.
 */
export function createOrgStructureAuthorizationConditionChecks(
  principal: Pick<WorkspacePrincipal, 'directoryId' | 'enterpriseOrgStructureRevision'>,
) {
  const revision = principal.enterpriseOrgStructureRevision
  if (revision === undefined) return []
  return [createOrgStructureRevisionConditionCheck(
    getEnv('PROJECT_DIRECTORY_TABLE_NAME') ?? 'mukuroji-project-directory-local',
    principal.directoryId,
    revision,
  )]
}

/**
 * Creates every commit-time Enterprise authorization fence of a principal: the CONTROL revision
 * and, when OrgUnit scopes were resolved, the OrgUnit structure revision.
 *
 * @param principal - Enterprise-authorized Workspace principal.
 * @returns Condition checks to add to the mutation transaction.
 */
export function createEnterpriseAuthorizationConditionChecks(
  principal: WorkspacePrincipal,
): TriageAuthorizationConditionChecks {
  const controlCheck = createEnterpriseControlAuthorizationConditionCheck(principal)
  return [
    ...(controlCheck ? [controlCheck] : []),
    ...createOrgStructureAuthorizationConditionChecks(principal),
  ]
}

/**
 * Creates a commit-time fence on the Enterprise identity CONTROL revision that was read.
 *
 * @param workspaceId - Workspace whose Enterprise identity state was read.
 * @param controlRevision - CONTROL revision of the snapshot the decision was made on.
 * @returns A CONTROL condition check when the Enterprise table is configured, or undefined for
 * local in-memory Enterprise authorization.
 * @throws ProjectDataError 503 when the table is configured but no revision was read.
 */
export function createEnterpriseControlRevisionConditionCheck(
  workspaceId: string,
  controlRevision: number | undefined,
): TriageAuthorizationConditionChecks[number] | undefined {
  const enterpriseTableName = getEnv('ENTERPRISE_IDENTITY_TABLE_NAME')?.trim()
  if (!enterpriseTableName) return undefined
  if (controlRevision === undefined) {
    throw new ProjectDataError(
      503,
      'EnterpriseAuthorizationUnavailable',
      'Enterprise authorization state is unavailable. Retry the request.',
    )
  }
  const expressionAttributeNames: Record<string, string> = {
    '#controlRevision': 'controlRevision',
    '#entryType': 'entryType',
  }
  if (controlRevision === 0) expressionAttributeNames['#scopeKey'] = 'scopeKey'
  return {
    ConditionCheck: {
      TableName: enterpriseTableName,
      Key: {
        scopeKey: `WORKSPACE#${workspaceId}`,
        recordKey: 'CONTROL',
      },
      ConditionExpression: controlRevision === 0
        ? '(attribute_not_exists(#scopeKey) OR ' +
          '(#entryType = :controlEntryType AND #controlRevision = :expectedControlRevision))'
        : '#entryType = :controlEntryType AND #controlRevision = :expectedControlRevision',
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: {
        ':controlEntryType': 'enterprise-identity-control',
        ':expectedControlRevision': controlRevision,
      },
    },
  }
}

/** Returns whether the current principal may perform mutable Workspace business operations. */
export function canWorkspaceBusinessWrite(principal: WorkspacePrincipal) {
  return (
    principal.workspaceRole !== 'guest' &&
    (
      !principal.enterprisePermissions ||
      principal.enterprisePermissions.some((permission) =>
        permission.endsWith('.write') ||
        permission.endsWith('.manage') ||
        permission === 'files.approve'
      )
    )
  )
}

/** Returns whether the current route grants Task View mutation capability. */
export function canWriteTaskViews(principal: WorkspacePrincipal) {
  if (principal.workspaceRole === 'guest') return false
  if (principal.enterprisePermissions === undefined) return true
  return principal.enterprisePermissions.includes('work-items.write') ||
    hasEnterpriseWorkspacePermission(principal, 'workspace.write')
}

/**
 * Requires business write access and rejects guest members.
 *
 * @param principal - Authenticated Workspace principal.
 */
export function requireWorkspaceBusinessWrite(principal: WorkspacePrincipal) {
  if (canWorkspaceBusinessWrite(principal)) return

  throw new WorkspaceAccessError(
    403,
    'WorkspaceRoleDenied',
    'Guest members have read-only Workspace access.',
  )
}

/**
 * Requires a non-guest Workspace member for business data reads.
 *
 * Enterprise-scoped requests must carry a read-capable permission as well as an
 * active membership.  This guard is intentionally narrower than a generic
 * workspace authentication check so workspace-scoped Planning history cannot
 * be read by guests.
 *
 * @param principal - Current authenticated Workspace principal.
 */
export function requireWorkspaceBusinessRead(principal: WorkspacePrincipal) {
  if (principal.workspaceRole === 'guest') {
    throw new WorkspaceAccessError(
      403,
      'WorkspaceRoleDenied',
      'Guest members have read-only access to business data.',
    )
  }
  if (
    principal.enterprisePermissions !== undefined &&
    !principal.enterprisePermissions.some((permission) =>
      permission.endsWith('.read') ||
      permission.endsWith('.write') ||
      permission.endsWith('.manage') ||
      permission === 'files.approve'
    )
  ) {
    throw new WorkspaceAccessError(
      403,
      'WorkspaceRoleDenied',
      'A read-capable Workspace permission is required.',
    )
  }
}

/**
 * Requires Workspace administration rights and throws a 403 error otherwise.
 *
 * @param principal - Authenticated Workspace principal.
 */
export function requireWorkspaceAdministration(principal: WorkspacePrincipal) {
  if (principal.enterpriseRouteAuthorizedAtResource) {
    return
  }
  if (
    principal.enterprisePermissions === undefined &&
    (
      principal.workspaceRole === 'owner' ||
      principal.workspaceRole === 'admin'
    )
  ) {
    return
  }

  throw new WorkspaceAccessError(
    403,
    'WorkspaceRoleDenied',
    'Workspace owner or admin access is required.',
  )
}

/**
 * Requires the principal to administer the Team configuration.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team that owns the resource.
 */
export async function requireTeamConfigurationAdministration(
  principal: WorkspacePrincipal,
  teamId: string,
) {
  if (
    principal.enterpriseRouteAuthorizedAtResource &&
    (
      principal.enterpriseAuthorizationResource?.kind === 'workspace' ||
      principal.enterpriseAuthorizationResource?.kind === 'team' &&
        principal.enterpriseAuthorizationResource.targetId === teamId
    )
  ) {
    return
  }
  if (principal.enterprisePermissions !== undefined) {
    throw new WorkspaceAccessError(
      403,
      'WorkspacePermissionDenied',
      'Enterprise permission is required for this Team operation.',
    )
  }
  if (
    principal.isSystemAdmin ||
    principal.workspaceRole === 'owner' ||
    principal.workspaceRole === 'admin'
  ) {
    await requireTeamPermission(principal, teamId, 'viewer')
    return
  }
  await requireTeamPermission(principal, teamId, 'manager')
}

/**
 * Reports whether the principal may change the Team's configuration, without failing on a denial.
 * It answers what a Team configuration change route would decide: Workspace business write, then
 * `teams.manage` at the Team under Enterprise control, otherwise Team configuration administration.
 *
 * @param principal - Authenticated Workspace principal of a read request.
 * @param teamId - Team that owns the configuration.
 * @returns Whether a Team configuration change would be allowed.
 */
export async function canAdministerTeamConfiguration(
  principal: WorkspacePrincipal,
  teamId: string,
): Promise<boolean> {
  if (principal.workspaceRole === 'guest') return false
  // The read route authorized a read permission only, so the change route's `teams.manage` is
  // evaluated at the Team itself. Holding it also passes the change route's business-write check,
  // which the read request's own permissions cannot tell.
  if (principal.enterprisePermissions !== undefined) {
    return hasEnterprisePermissionAtResource(principal, 'teams.manage', {
      workspaceId: principal.directoryId,
      kind: 'team',
      targetId: teamId,
    })
  }
  if (!canWorkspaceBusinessWrite(principal)) return false
  return await isAllowed(() => requireTeamConfigurationAdministration(principal, teamId))
}

/**
 * Reports whether the principal holds the manager role on the Team, without failing on a denial.
 * It answers what a change route that requires Workspace business write and the Team manager role
 * would decide. Under Enterprise control that route accepts `teams.manage` granted at the Team or at
 * one of its Projects.
 *
 * @param principal - Authenticated Workspace principal of a read request.
 * @param team - Team to check, with its Projects.
 * @param team.id - Team ID.
 * @param team.projects - Projects of the Team.
 * @returns Whether a Team manager change would be allowed.
 */
export async function canManageTeamAsManager(
  principal: WorkspacePrincipal,
  team: { id: string; projects: readonly { id: string }[] },
): Promise<boolean> {
  if (principal.workspaceRole === 'guest') return false
  // The read request's own Team or Project access and permissions come from a read permission, so
  // the change route's `teams.manage` is evaluated independently at the Team and at each of its
  // Projects. Holding it also passes the change route's business-write check.
  if (principal.enterprisePermissions !== undefined) {
    const workspaceId = principal.directoryId
    return hasEnterprisePermissionAtResource(principal, 'teams.manage', { workspaceId, kind: 'team', targetId: team.id }) ||
      team.projects.some((project) => hasEnterprisePermissionAtResource(principal, 'teams.manage', {
        workspaceId,
        kind: 'project',
        targetId: project.id,
        parentTeamId: team.id,
      }))
  }
  if (!canWorkspaceBusinessWrite(principal)) return false
  return await isAllowed(() => requireTeamPermission(principal, team.id, 'manager'))
}

/**
 * Runs an authorization check and turns a 403 denial into `false`. Other failures, such as a
 * missing Team or a failed directory read, are thrown.
 *
 * @param check - Authorization check that throws on denial.
 * @returns Whether the check passed.
 */
async function isAllowed(check: () => Promise<unknown>): Promise<boolean> {
  try {
    await check()
    return true
  } catch (error) {
    if (
      (error instanceof ProjectDataError || error instanceof WorkspaceAccessError) &&
      error.status === 403
    ) {
      return false
    }
    throw error
  }
}

/**
 * Rejects removing a Workspace member who still manages Projects.
 *
 * @param directoryId - Workspace directory ID.
 * @param memberKey - Workspace member key.
 */
export async function requireWorkspaceMemberHasNoManagedProjects(
  directoryId: string,
  memberKey: string,
) {
  const managedProject = (await workspaceDependencies.projectDirectory.getProjectAccessList(directoryId, memberKey))
    .find(isManagerProjectAccess)

  if (managedProject) {
    throw new WorkspaceAccessError(
      409,
      'WorkspaceMemberManagesProjects',
      'Transfer or remove all active project manager roles before deactivating this member.',
    )
  }
}

/** DynamoDB error names that mean the request was throttled, not that it was invalid. */
const DYNAMODB_THROTTLING_ERROR_CODES: ReadonlySet<string> = new Set([
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'ThrottlingException',
])

/**
 * HTTP status of each error a Work Item create from a Document element can end with (ADR 0151).
 */
const documentWorkItemConversionErrorStatuses = new Map<string, 400 | 403 | 404 | 409 | 503>([
  ['InvalidDocumentWorkItemSource', 400],
  ['DocumentWorkItemSourceRequiresIdempotencyKey', 400],
  ['DocumentEditDenied', 403],
  ['DocumentViewDenied', 403],
  ['DocumentRelationTargetDenied', 403],
  ['DocumentNotFound', 404],
  ['DocumentWorkItemDeleted', 404],
  ['InvalidDocumentRelationTarget', 409],
  ['DocumentWorkItemSourceNotFound', 409],
  ['DocumentWorkItemSourceConverted', 409],
  ['DocumentAuthorizationChanged', 409],
  ['DocumentAuthorizationConflict', 409],
  ['DocumentWorkItemConversionUnreadable', 503],
])

/**
 * Converts project and Work Item data failures into an HTTP error response.
 *
 * @param c - Hono request context.
 * @param error - Error raised by the operation.
 * @returns The HTTP error response.
 */
export function toProjectDataErrorResponse(c: Context, error: unknown) {
  if (error instanceof WorkspaceAccessError) {
    return toWorkspaceAccessErrorResponse(c, error)
  }

  if (isTeamIssueNotFoundError(error)) {
    return c.json({ message: 'Issue was not found.' }, 404)
  }

  if (!(error instanceof ProjectDataError)) {
    console.error(error)
    return c.json({ message: 'Project data is unavailable.' }, 502)
  }

  if (error.code === 'InvalidWorkItemRevision') {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (error.code === 'InvalidProjectQuickAccessInput' || error.code === 'InvalidMemberPreferencesInput') {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (error.code === 'InvalidWorkItemArchiveUpdate') {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (
    [
      'InvalidContributorAssignments',
      'InvalidAcceptanceCriteria',
      'InvalidWorkItemActualDates',
      'InvalidWorkItemCompletionGateOverride',
      'InvalidWorkItemEffort',
      'InvalidWorkItemDuplicateSource',
      'InvalidWorkItemOriginReview',
      'InvalidWorkItemProgress',
    ].includes(error.code)
  ) {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (error.code === 'WorkItemDuplicateSourceNotFound') {
    return c.json({ code: error.code, message: error.message }, 404)
  }

  if (error.code === 'InvalidWorkItemQuery') {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (
    error.status === 400 &&
    (
      error.code === 'InvalidWorkItemListQuery' ||
      error.code === 'InvalidWorkItemPageCursor' ||
      error.code === 'InvalidWorkItemPageLimit'
    )
  ) {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (error.code === 'WorkItemListReadStalled') {
    return c.json({ code: error.code, message: error.message }, 503)
  }

  // DynamoDB reports throttling as HTTP 400; once the SDK has used its retries it is still a
  // temporary failure, so the client may retry instead of treating it as unavailable.
  if (DYNAMODB_THROTTLING_ERROR_CODES.has(error.code)) {
    return c.json({ code: 'ProjectDataThrottled', message: 'Project data is temporarily busy.' }, 503)
  }

  if (
    error.code.startsWith('InvalidWorkItemSchedule') ||
    error.code === 'WorkItemScheduleDurationMismatch'
  ) {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (error.code === 'WorkItemListLimitExceeded') {
    return c.json({ code: error.code, message: error.message }, 413)
  }

  if (error.code === 'WorkItemScheduleCascadeLimitExceeded') {
    return c.json({ code: error.code, message: error.message }, 413)
  }

  if (error.code === 'PlanningProjectScopeDependencyLimitExceeded') {
    return c.json({ code: error.code, message: error.message }, 413)
  }

  if (error.code === 'InvalidProjectWrite' ||
    error.code === 'InvalidWorkItemConfiguration' ||
    error.code === 'InvalidCustomFieldValue' ||
    error.code === 'InvalidAuditQuery' ||
    error.code === 'InvalidCommentMention' ||
    error.code === 'InvalidPlanningRevision' ||
    error.code === 'InvalidTeamIssueCursor') {
    return c.json({ message: error.message }, 400)
  }

  if (error.code === 'TeamNotFound') {
    return c.json({ message: 'Team was not found.' }, 404)
  }

  if (error.code === 'ProjectNotFound') {
    return c.json({ message: 'Project was not found.' }, 404)
  }

  if (error.code === 'ProjectMemberNotFound') {
    return c.json({ message: 'Project member was not found.' }, 404)
  }

  if (error.code === 'ConditionalCheckFailedException') {
    return c.json({ message: 'The same item already exists.' }, 409)
  }

  if (error.code === 'InvalidWorkItemKeyPrefix') {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (error.code === 'WorkItemKeyPrefixTaken' || error.code === 'WorkItemKeyPrefixChanged') {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (error.code === 'WorkItemRevisionConflict') {
    return c.json({
      code: error.code,
      message: 'Work Item changed. Reload and try again.',
    }, 409)
  }

  if (error.code === 'WorkItemConfigurationRevisionConflict') {
    return c.json({
      code: error.code,
      message: 'Work Item configuration changed. Reload and try again.',
    }, 409)
  }

  if (error.code === 'PlanningRevisionConflict' || error.code === 'WorkItemOriginNotExternal') {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (error.code === 'IdempotentWorkItemCreateConflict') {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  const documentConversionStatus = documentWorkItemConversionErrorStatuses.get(error.code)
  if (documentConversionStatus !== undefined) {
    return c.json({ code: error.code, message: error.message }, documentConversionStatus)
  }

  if (error.code === 'PlanningWorkItemScopeMismatch') {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (
    error.code === 'WorkItemRelationGraphConflict' ||
    error.code === 'WorkItemScheduleDependencyConflict' ||
    error.code === 'WorkItemScheduleCascadeConflict' ||
    error.code === 'ScheduleBaselineChanged' ||
    error.code === 'PlanningWorkItemArchived' ||
    error.code === 'WorkItemAuthorizationChanged'
  ) {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (
    error.code === 'WorkItemScheduleCascadeUnavailable' ||
    error.code === 'WorkItemScheduleCascadeTransactionUnavailable' ||
    error.code === 'ContributorMembershipFenceUnavailable'
  ) {
    console.error(error)
    return c.json({ code: error.code, message: error.message }, 503)
  }

  if (error.code === 'ProjectQuickAccessConflict' || error.code === 'MemberPreferencesConflict') {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (
    error.code === 'InvalidProjectCharter' ||
    error.code === 'InvalidProjectLifecycleTransition'
  ) {
    return c.json({ code: error.code, message: error.message }, 400)
  }

  if (
    error.code === 'ProjectCharterRevisionConflict' ||
    error.code === 'ProjectCodeAlreadyUsed' ||
    error.code === 'ProjectLifecycleTransitionNotAllowed' ||
    error.code === 'ProjectArchived' ||
    error.code === 'ProjectClosedForNewWorkItems' ||
    error.code === 'ProjectCharterPersonInactive' ||
    error.code === 'ProjectCharterAuthorizationChanged'
  ) {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (
    error.code === 'AmbiguousProjectOwnerTeam' ||
    error.code === 'AmbiguousProjectWorkItem'
  ) {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (error.code === 'ProjectLastManager') {
    return c.json({ message: 'At least one project manager is required.' }, 409)
  }

  if (error.code === 'ProjectManagerCheckExpired') {
    return c.json({ code: error.code, message: error.message }, 409)
  }

  if (error.code === 'WorkspaceMemberInactive') {
    return c.json({ message: 'Only active Workspace members can be assigned to a project.' }, 409)
  }

  if (error.code === 'WorkspaceMemberVersionConflict') {
    return c.json({ message: 'Workspace member changed. Reload and try again.' }, 409)
  }

  if (error.code === 'ResourceNotFoundException') {
    console.error(error)
    return c.json({ message: 'Project data is not initialized.' }, 503)
  }

  if (
    error.code === 'InvalidProjectDirectory' ||
    error.code === 'InvalidProjectQuickAccess' ||
    error.code === 'InvalidMemberPreferences' ||
    error.code === 'InvalidTeamIssue'
  ) {
    console.error(error)
    return c.json({ message: 'Project data is invalid.' }, 503)
  }

  if (error.code === 'ProjectDirectoryMismatch') {
    return c.json({ message: 'Cognito workspace does not match the configured workspace.' }, 403)
  }

  if (error.code === 'ProjectPrincipalMissing' || error.code === 'ProjectAccessDenied') {
    return c.json({ message: 'Project access is denied.' }, 403)
  }

  if (error.code === 'WorkItemScheduleDependencyAccessDenied') {
    return c.json({
      code: error.code,
      message: 'Schedule dependency impact cannot be evaluated within the current access scope.',
    }, 403)
  }

  console.error(error)
  return c.json({ message: 'Project data is unavailable.' }, 502)
}

/**
 * Requires the principal to hold at least the given role on a Project.
 *
 * Several Teams can use the same Project ID. A Team-qualified grant applies only to its own
 * Team's Project, and a legacy Project membership, which has no Team, applies only when exactly
 * one active Team owns the Project ID. A legacy membership of a shared Project ID therefore fails
 * closed, the same as in {@link selectTeamProjectScopeAccesses}.
 *
 * @param principal - Authenticated Workspace principal.
 * @param projectId - Project that scopes the operation.
 * @param minimumRole - Minimum role the principal must hold.
 * @param teamId - Team that owns the Project, when the route names it.
 * @param readLegacyAccesses - Returns the caller's legacy Project ACLs when a caller checking many
 *   Projects has already read them; omitted, they are read for this check.
 */
export async function requireProjectPermission(
  principal: ProjectPrincipal,
  projectId: string,
  minimumRole: ProjectRole,
  teamId?: string,
  readLegacyAccesses?: () => Promise<ProjectAccessEntry[]>,
) {
  if (principal.isSystemAdmin) {
    return
  }

  const enterpriseProjectAccess = principal.enterpriseProjectAccesses?.find((access) =>
    access.projectId === projectId &&
    (teamId === undefined || access.teamId === undefined || access.teamId === teamId)
  )
  if (
    enterpriseProjectAccess &&
    projectAccessAllows(enterpriseProjectAccess, minimumRole)
  ) {
    return
  }

  const projectAccess = principal.enterpriseLegacyProjectAccessSuppressed
    ? undefined
    : (await (readLegacyAccesses ? readLegacyAccesses() : readLegacyProjectScopeAccesses(principal))).find((access) =>
        access.projectId === projectId &&
        (teamId === undefined || access.teamId === teamId)
      )
  if (
    !projectAccess ||
    !projectAccessAllows(projectAccess, minimumRole)
  ) {
    throw new ProjectDataError(
      403,
      'ProjectAccessDenied',
      `User "${principal.userKey}" with role "${projectAccess?.role ?? 'none'}" cannot access project "${projectId}".`,
    )
  }
}

/**
 * Reads effective Project roles while retaining an available owner Team qualifier.
 *
 * @param principal - Authenticated principal whose direct and enterprise access is merged.
 * @param requestDirectory - Optional current directory already loaded by the request.
 * @returns Strongest role per Team-qualified or legacy-unqualified Project identity.
 */
export async function getEffectiveProjectScopeAccessList(
  principal: ProjectPrincipal,
  requestDirectory?: ProjectDirectoryResponse,
): Promise<ProjectAccessEntry[]> {
  const directAccesses = principal.enterpriseLegacyProjectAccessSuppressed
    ? []
    : await workspaceDependencies.projectDirectory.getProjectAccessList(
        principal.directoryId,
        principal.userKey,
      )
  const enterpriseAccesses = principal.enterpriseProjectAccesses ?? []
  const accessDirectory = [...directAccesses, ...enterpriseAccesses].some((access) =>
    access.teamId === undefined
  )
    ? requestDirectory ?? await workspaceDependencies.projectDirectory.getProjectDirectory(
        principal.directoryId,
        'ja',
        true,
      )
    : undefined
  /**
   * Adds the sole active owner Team to a legacy-unqualified access entry.
   *
   * @param access - Direct or enterprise Project access entry.
   * @returns Team-qualified access when ownership is unique, otherwise the original scope.
   */
  const qualifyAccess = (access: ProjectAccessEntry): ProjectAccessEntry => {
    if (access.teamId || !accessDirectory) return { ...access }
    const teamId = resolveProjectAccessTeamId(access, accessDirectory)
    return teamId ? { ...access, teamId } : { ...access }
  }
  /**
   * Retains the strongest role when direct and enterprise access share a scope.
   *
   * @param current - Existing access for the scope, when present.
   * @param incoming - Access entry being merged into the scope.
   * @returns The access entry with the strongest available role.
   */
  const mergeAccess = (
    current: ProjectAccessEntry | undefined,
    incoming: ProjectAccessEntry,
  ): ProjectAccessEntry => {
    if (!current) return incoming
    const currentRole = current.role
    const incomingRole = incoming.role
    if (
      incomingRole &&
      (!currentRole || projectRoleWeights[incomingRole] > projectRoleWeights[currentRole])
    ) {
      return { ...current, role: incomingRole }
    }
    return current
  }
  const enterpriseScopedProjectIds = new Set(
    enterpriseAccesses.flatMap((access) => access.teamId === undefined ? [] : [access.projectId]),
  )
  const accessByScope = new Map<string, ProjectAccessEntry>()
  for (const access of directAccesses) {
    const qualifiedAccess = qualifyAccess(access)
    // A legacy entry whose Project ID several Teams share cannot say which Team it belongs to.
    // It never lends its role to a Team-qualified Enterprise entry for the same Project ID.
    if (qualifiedAccess.teamId === undefined && enterpriseScopedProjectIds.has(access.projectId)) {
      continue
    }
    const scopeKey = `${qualifiedAccess.teamId ?? ''}\0${qualifiedAccess.projectId}`
    accessByScope.set(scopeKey, mergeAccess(accessByScope.get(scopeKey), qualifiedAccess))
  }
  for (const enterpriseAccessValue of enterpriseAccesses) {
    const enterpriseAccess = qualifyAccess(enterpriseAccessValue)
    const scopeKey = `${enterpriseAccess.teamId ?? ''}\0${enterpriseAccess.projectId}`
    accessByScope.set(scopeKey, mergeAccess(accessByScope.get(scopeKey), enterpriseAccess))
  }
  return [...accessByScope.values()]
}

/**
 * Collapses Team-qualified access to the strongest legacy role per bare Project ID.
 *
 * @param accesses - Team-qualified and legacy-unqualified Project access entries.
 * @returns Strongest role for each Project ID expected by legacy authorization consumers.
 */
export function collapseProjectAccessesById(
  accesses: readonly ProjectAccessEntry[],
): ProjectAccessEntry[] {
  const roleByProjectId = new Map<string, ProjectRole | undefined>()
  for (const access of accesses) {
    const currentRole = roleByProjectId.get(access.projectId)
    if (
      !roleByProjectId.has(access.projectId) ||
      access.role && (!currentRole || projectRoleWeights[access.role] > projectRoleWeights[currentRole])
    ) {
      roleByProjectId.set(access.projectId, access.role)
    }
  }
  return [...roleByProjectId].map(([projectId, role]) => ({ projectId, role }))
}

/**
 * Finds Project identifiers with exactly one active owner Team in the current directory.
 *
 * @param directory - Current active Team and Project hierarchy.
 * @returns Project IDs that are safe to authorize without a Team qualifier.
 */
export function getGloballyUniqueProjectIds(directory: ProjectDirectoryResponse): ReadonlySet<string> {
  const ownerCountByProjectId = new Map<string, number>()
  for (const team of directory.teams) {
    for (const project of team.projects) {
      ownerCountByProjectId.set(
        project.id,
        (ownerCountByProjectId.get(project.id) ?? 0) + 1,
      )
    }
  }
  return new Set(
    [...ownerCountByProjectId].flatMap(([projectId, ownerCount]) =>
      ownerCount === 1 ? [projectId] : []
    ),
  )
}

/**
 * Resolves an access entry to one active owner Team without guessing across duplicate IDs.
 *
 * @param access - Direct or enterprise Project access entry.
 * @param directory - Current active Team and Project hierarchy.
 * @returns Canonical owner Team, or undefined for missing or ambiguous legacy ownership.
 */
export function resolveProjectAccessTeamId(
  access: ProjectAccessEntry,
  directory: ProjectDirectoryResponse,
): string | undefined {
  if (access.teamId) {
    return directory.teams.some((team) =>
      team.id === access.teamId &&
      team.projects.some((project) => project.id === access.projectId)
    )
      ? access.teamId
      : undefined
  }
  const ownerTeams = directory.teams.filter((team) =>
    team.projects.some((project) => project.id === access.projectId)
  )
  return ownerTeams.length === 1 ? ownerTeams[0]?.id : undefined
}

/**
 * Reads legacy Project ACLs and qualifies every entry against the current directory.
 *
 * @param principal - Principal whose legacy ACLs should be loaded.
 * @returns Only active, unambiguous Team-qualified Project access entries.
 */
export async function readLegacyProjectScopeAccesses(
  principal: Pick<ProjectPrincipal, 'directoryId' | 'userKey'>,
): Promise<ProjectAccessEntry[]> {
  const accesses = await workspaceDependencies.projectDirectory.getProjectAccessList(
    principal.directoryId,
    principal.userKey,
  )
  if (accesses.length === 0) return []
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    'ja',
    true,
  )
  return accesses.flatMap((access) => {
    const teamId = resolveProjectAccessTeamId(access, directory)
    return teamId ? [{ ...access, teamId }] : []
  })
}

/**
 * Selects the Team-qualified Project access entries that belong to one Team.
 *
 * Pass entries from {@link getEffectiveProjectScopeAccessList}, which qualifies every entry it
 * can resolve to one Team. An entry left unqualified there is a legacy ACL whose Project ID
 * several Teams share. Legacy Project membership has no Team to tell those Projects apart, so
 * the entry fails closed for every one of them instead of opening all of them.
 *
 * @param accesses - Team-qualified effective Project access entries.
 * @param team - Team whose Projects are being authorized.
 * @returns Entries for the Team's own Projects.
 */
export function selectTeamProjectScopeAccesses(
  accesses: readonly ProjectAccessEntry[],
  team: Pick<ProjectDirectoryTeamResponse, 'id' | 'projects'>,
): ProjectAccessEntry[] {
  const teamProjectIds = new Set(team.projects.map((project) => project.id))
  return accesses.filter((access) =>
    access.teamId === team.id && teamProjectIds.has(access.projectId)
  )
}

/**
 * Reads effective legacy Project roles collapsed by bare Project ID.
 *
 * @param principal - Authenticated principal whose direct and enterprise access is merged.
 * @returns Strongest role for each legacy Project identifier.
 */
export async function getEffectiveProjectAccessList(principal: ProjectPrincipal) {
  return collapseProjectAccessesById(await getEffectiveProjectScopeAccessList(principal))
}

/**
 * Checks whether the current request grants an Enterprise permission at a Team itself, through a
 * Team-scoped assignment or an assignment at the Workspace or that Team, rather than through a
 * Project of the Team.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team to check.
 * @param permission - Enterprise permission to look for.
 * @returns True when the permission is granted directly at the Team.
 */
export function hasDirectEnterpriseTeamPermission(
  principal: ProjectPrincipal,
  teamId: string,
  permission: EnterpriseTeamAccess['permissions'][number],
): boolean {
  return principal.enterpriseTeamAccesses?.some((access) =>
    access.teamId === teamId && access.permissions.includes(permission)
  ) === true ||
    principal.enterpriseRouteAuthorizedAtResource === true &&
      (
        principal.enterpriseAuthorizationResource?.kind === 'workspace' ||
        principal.enterpriseAuthorizationResource?.kind === 'team' &&
          principal.enterpriseAuthorizationResource.targetId === teamId
      ) &&
      principal.enterprisePermissions?.includes(permission) === true
}

/**
 * Requires the principal to hold at least the given role on a Team.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team that owns the resource.
 * @param minimumRole - Minimum role the principal must hold.
 * @param readContext - Pre-read directory context.
 * @returns The Team permission context used by later authorization checks.
 */
export async function requireTeamPermission(
  principal: ProjectPrincipal,
  teamId: string,
  minimumRole: ProjectRole,
  readContext?: TeamPermissionReadContext,
): Promise<TeamPermissionContext> {
  const directory = readContext?.directory ?? await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja')
  const team = directory.teams.find((candidate) => candidate.id === teamId)

  if (!team) {
    throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
  }

  if (principal.isSystemAdmin) {
    return { team, directory }
  }

  const enterprisePermission = minimumRole === 'manager'
    ? 'teams.manage'
    : minimumRole === 'member'
      ? 'teams.write'
      : 'teams.read'
  if (hasDirectEnterpriseTeamPermission(principal, teamId, enterprisePermission)) {
    const role = minimumRole === 'manager'
      ? 'manager'
      : minimumRole === 'member'
        ? 'member'
        : 'viewer'
    return {
      team,
      directory,
      directTeamGrant: true,
      projectAccesses: team.projects.map((project) => ({
        teamId,
        projectId: project.id,
        role,
      })),
    }
  }

  const projectAccesses = selectTeamProjectScopeAccesses(
    await (readContext?.readProjectAccesses() ?? getEffectiveProjectScopeAccessList(principal)),
    team,
  )

  for (const projectAccess of projectAccesses) {
    if (projectAccess && projectAccessAllows(projectAccess, minimumRole)) {
      return { team, directory, projectAccesses }
    }
  }

  throw new ProjectDataError(
    403,
    'ProjectAccessDenied',
    `User "${principal.userKey}" cannot access team "${teamId}".`,
  )
}

/**
 * Lists the Teams on which the principal holds at least the given role.
 *
 * The directory and the principal's Project access list are read once for all Teams; Teams the
 * principal cannot access are left out.
 *
 * @param principal - Authenticated Workspace principal.
 * @param minimumRole - Minimum role the principal must hold on each Team.
 * @returns Each permitted Team with its permission context, in directory order.
 */
export async function listPermittedTeams(
  principal: ProjectPrincipal,
  minimumRole: ProjectRole,
): Promise<TeamPermissionContext[]> {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja')
  let projectAccesses: Promise<ProjectAccessEntry[]> | undefined
  const readContext: TeamPermissionReadContext = {
    directory,
    readProjectAccesses: () => projectAccesses ??= getEffectiveProjectScopeAccessList(principal),
  }
  const permitted: TeamPermissionContext[] = []
  for (const team of directory.teams) {
    try {
      permitted.push(await requireTeamPermission(principal, team.id, minimumRole, readContext))
    } catch (error) {
      if (error instanceof ProjectDataError && error.status === 403) continue
      throw error
    }
  }
  return permitted
}

/**
 * Requires the principal to hold at least the given role on the Work Item's assigned Project.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context of the principal.
 * @param assignedProjectId - Project the Work Item is assigned to.
 * @param minimumRole - Minimum role the principal must hold.
 */
export function requireAssignedProjectPermission(
  principal: ProjectPrincipal,
  context: TeamPermissionContext,
  assignedProjectId: string | null | undefined,
  minimumRole: ProjectRole,
) {
  if (!assignedProjectId || principal.isSystemAdmin) {
    return
  }

  const projectAccess = findTeamProjectAccess(context, assignedProjectId)

  if (!projectAccess || !projectAccessAllows(projectAccess, minimumRole)) {
    throw new ProjectDataError(
      403,
      'ProjectAccessDenied',
      `User "${principal.userKey}" cannot access assigned project "${assignedProjectId}".`,
    )
  }
}

/**
 * Checks whether the principal can access the Work Item's assigned Project.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context of the principal.
 * @param assignedProjectId - Project the Work Item is assigned to.
 * @param minimumRole - Minimum role the principal must hold.
 * @returns `true` when the principal holds the required role.
 */
export function canAccessAssignedProject(
  principal: ProjectPrincipal,
  context: TeamPermissionContext,
  assignedProjectId: string | undefined,
  minimumRole: ProjectRole,
) {
  if (!assignedProjectId || principal.isSystemAdmin) {
    return true
  }

  const projectAccess = findTeamProjectAccess(context, assignedProjectId)

  return projectAccess !== undefined && projectAccessAllows(projectAccess, minimumRole)
}

/**
 * Checks whether the principal manages a Work Item for workflow transition rules.
 *
 * A Work Item in a Project needs the manager role on that Project. A Work Item without a Project needs
 * the manager role on the Team, which is a manager role on any of its Projects or the enterprise
 * `teams.manage` permission. The context may have been resolved for a lower role, so the enterprise
 * permission is read from the principal again.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context of the principal.
 * @param projectId - Project the Work Item is assigned to, if any.
 * @returns `true` when the principal manages the Work Item.
 */
export function principalManagesTeamWorkItem(
  principal: ProjectPrincipal,
  context: TeamPermissionContext,
  projectId: string | undefined,
): boolean {
  if (principal.isSystemAdmin) return true
  const teamId = context.team.id
  if (
    principal.enterpriseTeamAccesses?.some((access) =>
      access.teamId === teamId && access.permissions.includes('teams.manage')) ||
    principal.enterpriseRouteAuthorizedAtResource &&
      (
        principal.enterpriseAuthorizationResource?.kind === 'workspace' ||
        principal.enterpriseAuthorizationResource?.kind === 'team' &&
          principal.enterpriseAuthorizationResource.targetId === teamId
      ) &&
      principal.enterprisePermissions?.includes('teams.manage')
  ) {
    return true
  }
  // The context's enterprise Project roles come from the permission that granted this route, such
  // as `work-items.write`, so an enterprise Project manager is judged from the assignments instead.
  if (principal.enterpriseAuthorizationEvaluation !== undefined) {
    /** Checks one enterprise permission on a resource of this Team. */
    const allows = (permission: EnterprisePermissionId, resource: EnterpriseAuthorizationResource) =>
      hasEnterprisePermissionAtResource(principal, permission, resource)
    const teamResource: EnterpriseAuthorizationResource = {
      workspaceId: principal.directoryId,
      kind: 'team',
      targetId: teamId,
    }
    /** Checks `projects.manage` on one Project of this Team. */
    const managesEnterpriseProject = (candidateProjectId: string) => allows('projects.manage', {
      workspaceId: principal.directoryId,
      kind: 'project',
      targetId: candidateProjectId,
      parentTeamId: teamId,
    })
    if (allows('teams.manage', teamResource)) return true
    if (projectId ? managesEnterpriseProject(projectId) : context.team.projects.some((project) =>
      managesEnterpriseProject(project.id))) {
      return true
    }
  }
  if (projectId) {
    const access = findTeamProjectAccess(context, projectId)
    return access !== undefined && projectAccessAllows(access, 'manager')
  }
  return context.projectAccesses?.some((access) =>
    projectAccessAppliesToTeam(access, teamId) && projectAccessAllows(access, 'manager')) ?? false
}

/**
 * Captures a display-safe actor identity for collaboration history.
 *
 * @param principal - Current authenticated Workspace principal.
 * @returns Actor snapshot safe to retain in curated-context history.
 */
export function createCuratedContextActorSnapshot(
  principal: WorkspacePrincipal,
): CuratedContextActorSnapshot {
  return {
    id: principal.userKey,
    displayName: principal.workspaceMember.name?.trim() || principal.userKey,
  }
}
