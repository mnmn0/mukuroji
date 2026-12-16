import { createHash } from 'node:crypto'
import {
  DEFAULT_WORK_ITEM_TYPE,
  DEFAULT_WORKSPACE_WORK_PHASE_SETTINGS,
  createAnalyticsProjectNames,
  createSearchWorkItemTypeKey,
  type AnalyticsDelivery,
  type AnalyticsDeliveryListResponse,
  type AnalyticsExportLocale,
  type AnalyticsQueryInput,
  type AnalyticsReport,
  type AnalyticsSnapshot,
  type AnalyticsSnapshotListResponse,
  type AnalyticsSnapshotRecord,
  type CreateAnalyticsReportInput,
  type CanonicalWorkItem,
  type PlanningEntity,
  type UpdateAnalyticsReportInput,
  type WorkspaceCalendarSettings,
} from '@mukuroji/contracts'
import type { Hono } from 'hono'
import type { Context } from 'hono'
import {
  createAnalyticsRouter,
  type AnalyticsExportFile,
} from '../../modules/analytics/adapter-in/http/analytics-router'
import { CognitoServiceError } from '../../modules/authentication'
import { ProjectDataError } from '../../modules/directory'
import { type AuditEventV1 } from '../../modules/audit/audit'
import {
  createTeamIssueAuditEntityId,
  createWorkflowStatusPhaseLookup,
  isTeamIssueNotFoundError,
  type TeamIssueResponseItem,
  type WorkItemListReadOptions,
} from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import {
  AnalyticsError,
  analyticsFilterIncludesWorkItem,
  analyticsQueryReadsMilestones,
  analyticsSnapshotReadMilestones,
  analyticsQueryReadsPlanningGroups,
  analyticsQueryReadsWorkflowStatuses,
  analyticsSnapshotReadPlanningGroups,
  MAX_ANALYTICS_RECIPIENT_DELIVERY_PAGE,
  createAnalyticsCsv,
  createAnalyticsPermissionScopeHash,
  createAnalyticsPdf,
  createAnalyticsSnapshot,
  createAnalyticsSnapshotListCursor,
  normalizeAnalyticsEvidenceInput,
  normalizeAnalyticsExportLocale,
  normalizeAnalyticsQueryInput,
  queryAnalyticsEvidence,
  selectAnalyticsWorkItemsCompletedInPeriod,
  selectAnalyticsWorkItemsMatchingFilter,
  resolveAnalyticsReportFilterPeriod,
  selectAnalyticsWorkItemsRequiringHistory,
  type AnalyticsExportContext,
  type AnalyticsExportNames,
} from '../../modules/analytics/analytics'
import { createAnalyticsMilestoneScopeKey } from '../../modules/analytics/analytics-milestone-trend'
import type { AnalyticsWorkflowStatusCatalog } from '../../modules/analytics/analytics-status-time'
import {
  analyticsQueryReadsAgentCost,
  analyticsQueryReadsAgentOutcomes,
  analyticsQueryReadsCostScope,
  analyticsQueryReadsAgentTelemetry,
  analyticsQueryReadsAgentUsage,
  analyticsSnapshotReadAgentCost,
} from '../../modules/analytics/analytics-agent-usage'
import {
  analyticsQueryReadsEarnedValue,
  analyticsSnapshotReadEarnedValue,
  createAnalyticsEarnedValueProjectKey,
} from '../../modules/analytics/analytics-earned-value'
import {
  analyticsQueryReadsInvestment,
  analyticsSnapshotReadInvestment,
} from '../../modules/analytics/analytics-investment'
import {
  readAnalyticsWorkItemHistoryEvents,
  type AnalyticsWorkItemHistoryReader,
} from '../../modules/analytics/analytics-history-reader'
import type { AnalyticsHistoryEvent } from '../../modules/analytics/analytics-work-item-history'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { toCognitoDirectoryErrorResponse } from '../shared/enterprise-access'
import { readBearerAccessToken, readJson } from '../shared/http'
import {
  getEffectiveProjectAccessList,
  getEffectiveProjectScopeAccessList,
  hasEnterpriseWorkspacePermission,
  type ProjectPrincipal,
  requireProjectPermission,
  requireTeamPermission,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessWrite,
  resolveProjectAccessTeamId,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { canReadAnalyticsReport } from '../shared/analytics-access'
import {
  readAnalyticsAgentCostAccess,
  readAuthorizedAnalyticsAgentUsage,
} from '../shared/analytics-agent-usage'
import { readAuthorizedAnalyticsWorkItemCosts } from '../shared/analytics-work-item-cost'
import {
  readAnalyticsInvestmentTeamAccess,
  readAuthorizedAnalyticsInvestment,
  type AnalyticsInvestmentTeamAccess,
} from '../shared/analytics-investment'
import { analyticsQueryReadsWorkItemCosts } from '../../modules/analytics/analytics-work-item-cost'
import {
  readAnalyticsEarnedValueProjects,
  readAuthorizedAnalyticsEarnedValue,
} from '../shared/analytics-earned-value'
import {
  readAuthorizedAnalyticsMilestones,
  readAuthorizedAnalyticsPlanningGroups,
  readReadableAnalyticsMilestones,
  readVisibleAnalyticsMilestones,
} from '../shared/analytics-milestones'
import { createWorkspaceSearchContext } from '../shared/search-access'
import { isRecord } from '../shared/value-guards'
import { readWorkspaceCalendarSettingsOf } from '../shared/workspace-calendar'
import {
  projectAccessAllows,
  readWorkspaceMemberNamesForDisplay,
  toWorkspaceAccessErrorResponse,
} from '../shared/workspace-access'

/** Analytics が一つの entity query で読む audit event page size です。 */
const ANALYTICS_AUDIT_PAGE_SIZE = 100

/** Analytics が一つの canonical Work Item entity で読む最大 audit page 数です。 */
const ANALYTICS_AUDIT_MAX_PAGES = 100

/** Analytics が認可済み Work Item 全体で評価する最大 audit event 数です。 */
const ANALYTICS_AUDIT_EVENT_LIMIT =
  ANALYTICS_AUDIT_PAGE_SIZE * ANALYTICS_AUDIT_MAX_PAGES

/** Entity-scoped audit query を並列実行する最大 worker 数です。 */
const ANALYTICS_AUDIT_QUERY_CONCURRENCY = 8

/** API timeout 内に収めるため、一度にqueryするcanonical Work Item entityの最大数です。 */
const ANALYTICS_AUDIT_ENTITY_QUERY_LIMIT = 500

/** 全 canonical entity の pagination を通じて実行する audit page query の最大数です。 */
const ANALYTICS_AUDIT_PAGE_QUERY_LIMIT = 500

/** Analytics が filter/ACL 適用後に一度に評価する Work Item の最大数です。 */
const ANALYTICS_WORK_ITEM_LIMIT = 10_000

/** Analytics が一度に読む Team または Project partition の最大数です。 */
const ANALYTICS_WORK_ITEM_PARTITION_COUNT_LIMIT = 100

/** Analytics が一つの Team または Project partition で評価する最大 item 数です。 */
const ANALYTICS_WORK_ITEM_PARTITION_SCAN_LIMIT = 10_000

/** Canonical Work Item と audit history を揃える最大 read barrier 試行回数です。 */
const ANALYTICS_READ_BARRIER_MAX_ATTEMPTS = 3

/** Analytics snapshot 一覧で一度に返す current ACL 検証済み record の最大数です。 */
const ANALYTICS_SNAPSHOT_LIST_LIMIT = 100

/** Analytics snapshot 一覧の一 response で current ACL を検査する最大保存 record 数です。 */
const ANALYTICS_SNAPSHOT_ACL_INSPECTION_LIMIT = 1_000

/** Analytics snapshot 一覧の一 response で直列実行するrepository readの最大数です。 */
const ANALYTICS_SNAPSHOT_REPOSITORY_PAGE_LIMIT = 10

/** Analytics route の JSON object body を検証します。 */
async function readAnalyticsJson(c: Context): Promise<Record<string, unknown>> {
  const value = await readJson<unknown>(c.req)
  if (!isRecord(value)) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsInput',
      'A JSON object request body is required.',
    )
  }
  return value
}

/** Executes an ad-hoc or saved Analytics query for the authenticated principal. */
async function executeAnalyticsHttpQuery(
  principal: WorkspacePrincipal,
  input: Record<string, unknown>,
) {
  const query = await resolveAnalyticsQuery(principal, input)
  return await executeAnalyticsQuery(principal, query)
}

/** Executes an Analytics evidence request for the authenticated principal. */
async function executeAnalyticsHttpEvidence(
  principal: WorkspacePrincipal,
  input: Record<string, unknown>,
) {
  return await executeAnalyticsEvidenceQuery(principal, input)
}

/** Generates a CSV or PDF Analytics export for the authenticated principal. */
async function createAnalyticsHttpExport(
  principal: WorkspacePrincipal,
  input: Record<string, unknown>,
): Promise<AnalyticsExportFile> {
  const format = readAnalyticsExportFormat(input.format)
  const locale = normalizeAnalyticsExportLocale(
    typeof input.locale === 'string' ? input.locale : undefined,
  )
  const resolved = await resolveAnalyticsExportSnapshot(principal, input)
  const context: AnalyticsExportContext = {
    ...(resolved.title === undefined ? {} : { title: resolved.title }),
    widgets: resolved.query.widgets,
    names: await readAnalyticsExportNames(principal, resolved.query, resolved.snapshot, locale),
  }
  return format === 'csv'
    ? {
        body: createAnalyticsCsv(resolved.snapshot, locale, context),
        extension: format,
        contentType: 'text/csv; charset=utf-8',
      }
    : {
        body: createAnalyticsPdf(resolved.snapshot, locale, context),
        extension: format,
        contentType: 'application/pdf',
      }
}

/** Project member and Team configuration reads an export runs at once. */
const ANALYTICS_EXPORT_NAME_READ_CONCURRENCY = 10

/**
 * Reads the names an Analytics export prints in place of internal IDs, limited to what the
 * principal may see: Teams and Projects of the principal's Project directory, members of the
 * principal's readable Projects, and the Work Item Types and custom fields of the visible Teams.
 * Members and configurations are read only when the query uses them; a failed read leaves those
 * names out, and the export then prints the stored value.
 *
 * @param principal - Authenticated principal.
 * @param query - Query that produced the exported snapshot.
 * @param snapshot - Exported snapshot, whose assignee groups name the members to look up.
 * @param locale - Export locale, which picks the localized Team and Project names.
 * @returns Display names keyed by internal ID.
 */
async function readAnalyticsExportNames(
  principal: WorkspacePrincipal,
  query: AnalyticsQueryInput,
  snapshot: AnalyticsSnapshot,
  locale: AnalyticsExportLocale,
): Promise<AnalyticsExportNames> {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    locale,
  )
  // Project IDs can repeat across Teams, so readable Projects are matched by Team and Project.
  const readableProjectKeys = principal.isSystemAdmin
    ? undefined
    : new Set(
        (await getEffectiveProjectScopeAccessList(principal, directory)).flatMap((access) => {
          if (!projectAccessAllows(access, 'viewer')) return []
          const teamId = resolveProjectAccessTeamId(access, directory)
          return teamId === undefined ? [] : [`${teamId}\0${access.projectId}`]
        }),
      )
  const authorizedTeamIds = new Set(principal.enterpriseAuthorizedTeamIds ?? [])
  const teams = directory.teams
    .map((team) => ({
      ...team,
      projects: team.projects.filter((project) =>
        readableProjectKeys === undefined || readableProjectKeys.has(`${team.id}\0${project.id}`)
      ),
    }))
    .filter((team) =>
      readableProjectKeys === undefined ||
      authorizedTeamIds.has(team.id) ||
      team.projects.length > 0
    )
  const dimensions = new Set(query.widgets.flatMap((widget) =>
    widget.groupBy === undefined ? [] : [widget.groupBy.dimension]
  ))
  const assigneeWidgetIds = new Set(query.widgets.flatMap((widget) =>
    widget.groupBy?.dimension === 'assignee' ? [widget.id] : []
  ))
  const memberKeys = new Set([
    ...(query.filter.assigneeUserIds ?? []),
    ...snapshot.widgets.flatMap((result) =>
      assigneeWidgetIds.has(result.widgetId) ? result.groups.map((group) => group.key) : []
    ),
  ].filter((key) => key !== ''))
  const readsMembers = memberKeys.size > 0
  const readsConfigurations = dimensions.has('work-item-type') ||
    (query.filter.workItemTypeIds?.length ?? 0) > 0 ||
    (query.filter.customFields?.length ?? 0) > 0
  const projectNames = createAnalyticsProjectNames(teams)
  return {
    teams: new Map(teams.map((team) => [team.id, team.name])),
    projects: projectNames.byProject,
    teamProjects: projectNames.byTeamProject,
    ...(readsMembers
      ? { members: await readAnalyticsExportMemberNames(principal, teams, memberKeys) }
      : {}),
    ...(readsConfigurations
      ? await readAnalyticsExportConfigurationNames(principal, teams, query.filter.teamIds)
      : {}),
  }
}

/**
 * Reads the display names of the members of the given Projects.
 *
 * Only members found on a readable Project get a name, so a filter on someone outside the
 * principal's Projects never prints that person's name. Renamed members keep their old name on
 * Project rows (ADR 0074), so the Workspace member row's name comes first; when the Workspace read
 * fails, the Project row's name is used. Stops reading Projects once every wanted member is found.
 *
 * @param principal - Authenticated principal.
 * @param teams - Visible Teams with their readable Projects.
 * @param memberKeys - Member keys the export prints.
 * @returns Member names keyed by member key; members without a name are left out.
 */
async function readAnalyticsExportMemberNames(
  principal: WorkspacePrincipal,
  teams: readonly { id: string; projects: readonly { id: string }[] }[],
  memberKeys: ReadonlySet<string>,
) {
  const projects = teams.flatMap((team) =>
    team.projects.map((project) => ({ teamId: team.id, projectId: project.id }))
  )
  const names = new Map<string, string>()
  const found = new Set<string>()
  const workspaceNames = await readWorkspaceMemberNamesForDisplay(principal.directoryId)
  for (let offset = 0; offset < projects.length; offset += ANALYTICS_EXPORT_NAME_READ_CONCURRENCY) {
    if ([...memberKeys].every((key) => found.has(key))) break
    const batch = projects.slice(offset, offset + ANALYTICS_EXPORT_NAME_READ_CONCURRENCY)
    const responses = await Promise.allSettled(batch.map(({ teamId, projectId }) =>
      workspaceDependencies.projectDirectory.getProjectMembers(
        principal.directoryId,
        projectId,
        teamId,
      )
    ))
    for (const response of responses) {
      if (response.status !== 'fulfilled') continue
      for (const member of response.value.members) {
        if (!memberKeys.has(member.id) || found.has(member.id)) continue
        const normalizedKey = member.id.trim().toLowerCase()
        const name = workspaceNames?.has(normalizedKey)
          ? workspaceNames.get(normalizedKey)
          : member.name?.trim()
        if (workspaceNames?.has(normalizedKey) || name) found.add(member.id)
        if (name) names.set(member.id, name)
      }
    }
  }
  return names
}

/**
 * Reads the Work Item Type and custom field names of the given Teams.
 *
 * Custom field IDs are unique only within a Team, so a field name comes from the Teams the query
 * reads; when those Teams name the same field differently, every name is listed with its Team.
 *
 * @param principal - Authenticated principal.
 * @param teams - Visible Teams.
 * @param queryTeamIds - Teams the query filters to; all visible Teams when unset or empty.
 * @returns Work Item Type names (`Team · Type`) keyed by Team-qualified key, and custom field names.
 */
async function readAnalyticsExportConfigurationNames(
  principal: WorkspacePrincipal,
  teams: readonly { id: string; name: string }[],
  queryTeamIds: readonly string[] | undefined,
) {
  const scopeTeamIds = queryTeamIds === undefined || queryTeamIds.length === 0
    ? undefined
    : new Set(queryTeamIds)
  const workItemTypes = new Map<string, string>()
  const fieldCandidates = new Map<string, Array<{ teamName: string; name: string }>>()
  for (let offset = 0; offset < teams.length; offset += ANALYTICS_EXPORT_NAME_READ_CONCURRENCY) {
    const batch = teams.slice(offset, offset + ANALYTICS_EXPORT_NAME_READ_CONCURRENCY)
    const responses = await Promise.allSettled(batch.map((team) =>
      workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        team.id,
      )
    ))
    for (const [index, response] of responses.entries()) {
      const team = batch[index]
      if (team === undefined || response.status !== 'fulfilled') continue
      const configuration = response.value.configuration
      const types = configuration.workItemTypes ?? []
      for (const type of [DEFAULT_WORK_ITEM_TYPE, ...types]) {
        workItemTypes.set(createSearchWorkItemTypeKey(team.id, type.id), `${team.name} · ${type.name}`)
      }
      if (scopeTeamIds !== undefined && !scopeTeamIds.has(team.id)) continue
      for (const field of configuration.customFields) {
        const candidates = fieldCandidates.get(field.id) ?? []
        candidates.push({ teamName: team.name, name: field.name })
        fieldCandidates.set(field.id, candidates)
      }
    }
  }
  const customFields = new Map<string, string>()
  for (const [fieldId, candidates] of fieldCandidates) {
    const names = new Set(candidates.map((candidate) => candidate.name))
    customFields.set(
      fieldId,
      names.size === 1
        ? candidates[0]?.name ?? fieldId
        : candidates.map((candidate) => `${candidate.name} (${candidate.teamName})`).join(' / '),
    )
  }
  return { workItemTypes, customFields }
}

/**
 * Lists the scheduled deliveries to the authenticated principal, newest first (ADR 0064).
 *
 * Each delivery is kept only while the caller can read its report now, with the same rule as the
 * report list, and shows the report's current name. Opening the snapshot checks its permission
 * scope again, so a delivery whose scope changed still cannot be read.
 *
 * @param principal - Authenticated principal; only its own deliveries are read.
 * @param limit - Page size, 1 to 50; 20 when omitted.
 * @param cursor - Cursor of a previous page.
 * @returns The deliveries and the next cursor.
 */
async function listAnalyticsHttpDeliveries(
  principal: WorkspacePrincipal,
  limit: string | undefined,
  cursor: string | undefined,
): Promise<AnalyticsDeliveryListResponse> {
  const page = await workItemDependencies.analytics.listRecipientDeliveries(
    principal.directoryId,
    principal.userKey,
    readAnalyticsDeliveryListLimit(limit),
    readAnalyticsReportListCursor(cursor),
  )
  const context = await createWorkspaceSearchContext(principal)
  const reports = new Map<string, Promise<AnalyticsReport | undefined>>()
  const deliveries: AnalyticsDelivery[] = []
  for (const delivery of page.deliveries) {
    let report = reports.get(delivery.reportId)
    if (report === undefined) {
      report = workItemDependencies.analytics.getReport(principal.directoryId, delivery.reportId)
      reports.set(delivery.reportId, report)
    }
    const current = await report
    if (current === undefined || !canReadAnalyticsReport(principal, context, current)) continue
    deliveries.push({
      reportId: delivery.reportId,
      reportName: current.name,
      snapshotId: delivery.snapshotId,
      format: delivery.format,
      deliveredAt: delivery.deliveredAt,
    })
  }
  return {
    deliveries,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  }
}

/**
 * Reads the page size of the delivery list.
 *
 * @param value - `limit` query parameter.
 * @returns The page size.
 */
function readAnalyticsDeliveryListLimit(value: string | undefined) {
  if (value === undefined) return 20
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ANALYTICS_RECIPIENT_DELIVERY_PAGE) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsInput',
      `Analytics delivery list limit must be an integer between 1 and ${MAX_ANALYTICS_RECIPIENT_DELIVERY_PAGE}.`,
    )
  }
  return parsed
}

/** Lists Analytics reports visible to the authenticated principal. */
async function listAnalyticsHttpReports(
  principal: WorkspacePrincipal,
  limit: string | undefined,
  cursor: string | undefined,
) {
  const context = await createWorkspaceSearchContext(principal)
  const response = await workItemDependencies.analytics.listReports(
    principal.directoryId,
    readAnalyticsReportListLimit(limit),
    readAnalyticsReportListCursor(cursor),
  )
  return {
    reports: response.reports.filter((report) =>
      canReadAnalyticsReport(principal, context, report)
    ),
    ...(response.nextCursor === undefined
      ? {}
      : { nextCursor: response.nextCursor }),
  }
}

/** Creates an Analytics report after applying visibility authorization. */
async function createAnalyticsHttpReport(
  principal: WorkspacePrincipal,
  input: Record<string, unknown>,
) {
  requireWorkspaceBusinessWrite(principal)
  const normalized = sanitizePublicAnalyticsReportCreateInput(input)
  await requireAnalyticsVisibilityWrite(
    principal,
    normalized.visibility,
    normalized.teamId,
    normalized.projectId,
    principal.userKey,
  )
  return await workItemDependencies.analytics.createReport(
    principal.directoryId,
    principal.userKey,
    normalized,
  )
}

/** Updates an Analytics report after authorization and revision checks. */
async function updateAnalyticsHttpReport(
  principal: WorkspacePrincipal,
  reportIdValue: string,
  input: Record<string, unknown>,
) {
  requireWorkspaceBusinessWrite(principal)
  const reportId = readAnalyticsIdentifier(reportIdValue, 'Analytics report ID')
  const current = await requireAnalyticsReport(principal, reportId)
  await requireAnalyticsReportWrite(principal, current)
  const normalized = sanitizePublicAnalyticsReportUpdateInput(input, current)
  await requireAnalyticsVisibilityWrite(
    principal,
    normalized.visibility ?? current.visibility,
    normalized.teamId === null ? undefined : normalized.teamId ?? current.teamId,
    normalized.projectId === null ? undefined : normalized.projectId ?? current.projectId,
    current.ownerMemberKey,
  )
  return await workItemDependencies.analytics.updateReport(principal.directoryId, reportId, normalized)
}

/** Deletes an Analytics report after authorization and revision checks. */
async function deleteAnalyticsHttpReport(
  principal: WorkspacePrincipal,
  reportIdValue: string,
  input: Record<string, unknown>,
) {
  requireWorkspaceBusinessWrite(principal)
  const reportId = readAnalyticsIdentifier(reportIdValue, 'Analytics report ID')
  const current = await requireAnalyticsReport(principal, reportId)
  await requireAnalyticsReportWrite(principal, current)
  const expectedRevision = readAnalyticsExpectedRevision(input.expectedRevision)
  await workItemDependencies.analytics.deleteReport(principal.directoryId, reportId, expectedRevision)
}

/** Lists report snapshots that remain visible under the current ACL. */
async function listAnalyticsHttpSnapshots(
  principal: WorkspacePrincipal,
  reportIdValue: string,
  cursor: string | undefined,
) {
  const reportId = readAnalyticsIdentifier(reportIdValue, 'Analytics report ID')
  const report = await requireAnalyticsReport(principal, reportId)
  const visibleSnapshots: AnalyticsSnapshotRecord[] = []
  const scopeCache = createAnalyticsPermissionScopeReadCache()
  const permissionScopeHashCache = new Map<string, Promise<string>>()
  const seenCursors = new Set<string>()
  let inspectedCount = 0
  let repositoryPageCount = 0
  let nextCursor = readAnalyticsSnapshotListCursor(cursor)
  if (nextCursor !== undefined) seenCursors.add(nextCursor)
  do {
    const pageCursor = nextCursor
    const page = await workItemDependencies.analytics.listSnapshots(
      principal.directoryId,
      report.id,
      Math.min(
        ANALYTICS_SNAPSHOT_LIST_LIMIT,
        ANALYTICS_SNAPSHOT_ACL_INSPECTION_LIMIT - inspectedCount,
      ),
      pageCursor,
    )
    repositoryPageCount += 1
    let resumeCursor = page.nextCursor
    for (const [recordIndex, record] of page.snapshots.entries()) {
      inspectedCount += 1
      const readsMilestones = analyticsSnapshotReadMilestones(record.snapshot)
      const readsPlanningGroups = analyticsSnapshotReadPlanningGroups(record.query, record.snapshot)
      const readsAgentCost = analyticsSnapshotReadAgentCost(record.snapshot)
      const readsEarnedValue = analyticsSnapshotReadEarnedValue(record.snapshot)
      const readsInvestment = analyticsSnapshotReadInvestment(record.snapshot)
      // A scheduled snapshot of the same query leaves the Milestones, Cycles, cost Teams, and managed
      // Projects out of its hash.
      const queryCacheKey = [
        record.snapshot.queryHash,
        readsMilestones ? 'milestones' : '',
        readsPlanningGroups ? 'planning-groups' : '',
        readsAgentCost ? 'agent-cost' : '',
        readsEarnedValue ? 'earned-value' : '',
        readsInvestment ? 'investment' : '',
      ].join('\0')
      let pendingPermissionScopeHash = permissionScopeHashCache.get(queryCacheKey)
      if (!pendingPermissionScopeHash) {
        pendingPermissionScopeHash = readCurrentAnalyticsPermissionScopeHash(
          principal,
          record.query,
          readsMilestones,
          scopeCache,
          readsPlanningGroups,
          readsAgentCost,
          readsEarnedValue,
          readsInvestment,
        )
        permissionScopeHashCache.set(queryCacheKey, pendingPermissionScopeHash)
      }
      const currentPermissionScopeHash = await pendingPermissionScopeHash
      if (currentPermissionScopeHash === record.snapshot.permissionScopeHash) {
        visibleSnapshots.push(record)
        if (visibleSnapshots.length === ANALYTICS_SNAPSHOT_LIST_LIMIT) {
          resumeCursor = recordIndex < page.snapshots.length - 1
            ? createAnalyticsSnapshotListCursor(
                principal.directoryId,
                report.id,
                record,
              )
            : page.nextCursor
          break
        }
      }
    }
    nextCursor = resumeCursor
    if (
      nextCursor !== undefined &&
      (
        page.snapshots.length === 0 ||
        nextCursor === pageCursor ||
        seenCursors.has(nextCursor)
      )
    ) {
      throw new AnalyticsError(
        500,
        'AnalyticsSnapshotPaginationInvalid',
        'Analytics snapshot pagination did not make progress.',
      )
    }
    if (nextCursor !== undefined) seenCursors.add(nextCursor)
  } while (
    visibleSnapshots.length < ANALYTICS_SNAPSHOT_LIST_LIMIT &&
    inspectedCount < ANALYTICS_SNAPSHOT_ACL_INSPECTION_LIMIT &&
    repositoryPageCount < ANALYTICS_SNAPSHOT_REPOSITORY_PAGE_LIMIT &&
    nextCursor !== undefined
  )
  return {
    snapshots: visibleSnapshots,
    inspectedCount,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  } satisfies AnalyticsSnapshotListResponse
}

/** Creates an immutable report snapshot under the current ACL. */
async function createAnalyticsHttpSnapshot(
  principal: WorkspacePrincipal,
  reportIdValue: string,
  input: Record<string, unknown>,
  idempotencyKey: string | undefined,
) {
  requireWorkspaceBusinessWrite(principal)
  const reportId = readAnalyticsIdentifier(reportIdValue, 'Analytics report ID')
  const report = await requireAnalyticsReport(principal, reportId)
  await requireAnalyticsReportWrite(principal, report)
  const calendar = await readWorkspaceCalendarSettingsOf(principal.directoryId)
  const query = createAnalyticsReportQuery(report, input, calendar)
  const snapshot = await executeAnalyticsQuery(principal, query, calendar)
  const createdAt = new Date().toISOString()
  return await workItemDependencies.analytics.putSnapshot({
    id: createAnalyticsSnapshotId(
      principal.directoryId,
      report,
      snapshot,
      principal.userKey,
      idempotencyKey,
    ),
    workspaceId: principal.directoryId,
    reportId: report.id,
    reportRevision: report.revision,
    createdByMemberKey: principal.userKey,
    createdAt,
    query: structuredClone(query),
    snapshot,
  })
}

/** Public create input から server-owned schedule cursor を除外します。 */
function sanitizePublicAnalyticsReportCreateInput(
  body: Record<string, unknown>,
): CreateAnalyticsReportInput {
  return {
    ...body,
    ...(body.schedule === undefined
      ? {}
      : { schedule: stripAnalyticsScheduleCursor(body.schedule) }),
  } as unknown as CreateAnalyticsReportInput
}

/**
 * Public update input の schedule cursor を除外し、設定が不変なら current cursor を保持します。
 */
function sanitizePublicAnalyticsReportUpdateInput(
  body: Record<string, unknown>,
  current: AnalyticsReport,
): UpdateAnalyticsReportInput {
  if (!isRecord(body.schedule)) {
    return body as unknown as UpdateAnalyticsReportInput
  }
  const schedule = stripAnalyticsScheduleCursor(body.schedule)
  const currentSchedule = current.schedule
  return {
    ...body,
    schedule: currentSchedule !== undefined &&
        analyticsScheduleConfigurationKey(schedule) ===
          analyticsScheduleConfigurationKey(currentSchedule)
      ? structuredClone(currentSchedule)
      : schedule,
  } as unknown as UpdateAnalyticsReportInput
}

/** Client-controlled `nextRunAt` を schedule configuration から除きます。 */
function stripAnalyticsScheduleCursor(value: unknown) {
  if (!isRecord(value)) return value
  const { nextRunAt: _clientNextRunAt, ...schedule } = value
  return schedule
}

/** Schedule cursor を除いた semantic configuration の比較 key を返します。 */
function analyticsScheduleConfigurationKey(value: unknown) {
  if (!isRecord(value)) return JSON.stringify(value)
  const recipients = Array.isArray(value.recipientMemberKeys) &&
      value.recipientMemberKeys.every((recipient) => typeof recipient === 'string')
    ? [...new Set(value.recipientMemberKeys)].sort()
    : value.recipientMemberKeys
  return JSON.stringify({
    enabled: value.enabled,
    frequency: value.frequency,
    timeZone: value.timeZone,
    localTime: value.localTime,
    dayOfWeek: value.dayOfWeek,
    dayOfMonth: value.dayOfMonth,
    recipientMemberKeys: recipients,
    format: value.format,
  })
}

/** Ad-hoc input または saved report ID から実行 query を解決します。 */
async function resolveAnalyticsQuery(
  principal: WorkspacePrincipal,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (body.reportId === undefined) {
    return body
  }
  const reportId = readAnalyticsIdentifier(body.reportId, 'Analytics report ID')
  const report = await requireAnalyticsReport(principal, reportId)
  return createAnalyticsReportQuery(
    report,
    body,
    await readWorkspaceCalendarSettingsOf(principal.directoryId),
  )
}

/**
 * Saved report の definition を client override から保護して query にします。
 *
 * @param report - Saved report to run.
 * @param overrides - Request body; only `asOf` is read from it.
 * @param calendar - Workspace calendar that re-resolves a relative period and starts the weeks.
 * @returns The query the report runs as.
 */
function createAnalyticsReportQuery(
  report: AnalyticsReport,
  overrides: Record<string, unknown>,
  calendar: WorkspaceCalendarSettings,
): AnalyticsQueryInput {
  const asOf = typeof overrides.asOf === 'string' && overrides.asOf.trim()
    ? overrides.asOf
    : new Date().toISOString()
  return {
    filter: resolveAnalyticsReportFilterPeriod(report.filter, asOf, report.timeZone, calendar),
    widgets: structuredClone(report.widgets),
    asOf,
    timeZone: report.timeZone,
    weekStartDay: calendar.weekStartDay,
    ...(report.forecastBaseline === undefined
      ? {}
      : { forecastBaseline: structuredClone(report.forecastBaseline) }),
    ...(report.forecastWeighting === undefined ? {} : { forecastWeighting: report.forecastWeighting }),
  }
}

/**
 * Query を事前検証し、current ACL の Work Item/event だけで snapshot を作ります。
 *
 * Week buckets always start on the Workspace's week start day, whatever the client sent.
 *
 * @param principal - Authenticated Workspace member.
 * @param query - Untrusted ad-hoc query or a saved report's query.
 * @param workspaceCalendar - Calendar settings already read for this request; read when omitted.
 * @returns The snapshot.
 */
async function executeAnalyticsQuery(
  principal: WorkspacePrincipal,
  query: unknown,
  workspaceCalendar?: WorkspaceCalendarSettings,
): Promise<AnalyticsSnapshot> {
  return (await executeNormalizedAnalyticsQuery(principal, query, workspaceCalendar)).snapshot
}

/**
 * Runs an Analytics query like `executeAnalyticsQuery` and also returns the normalized query, for
 * callers that describe the snapshot with its widgets and filter.
 *
 * @param principal - Authenticated principal whose current access bounds the query.
 * @param query - Untrusted query input.
 * @param workspaceCalendar - Calendar settings already read for this request; read when omitted.
 * @returns The snapshot and the normalized query that produced it.
 */
async function executeNormalizedAnalyticsQuery(
  principal: WorkspacePrincipal,
  query: unknown,
  workspaceCalendar?: WorkspaceCalendarSettings,
): Promise<{ snapshot: AnalyticsSnapshot; query: AnalyticsQueryInput }> {
  const calendar = workspaceCalendar ?? await readWorkspaceCalendarSettingsOf(principal.directoryId)
  const normalizedQuery = normalizeAnalyticsQueryInput(
    isRecord(query) ? { ...query, weekStartDay: calendar.weekStartDay } : query,
  )
  const authorized = await readAuthorizedAnalyticsData(
    principal,
    normalizedQuery.filter,
    normalizedQuery.asOf,
  )
  const milestones = analyticsQueryReadsMilestones(normalizedQuery)
    ? await readAuthorizedAnalyticsMilestones(principal, normalizedQuery.filter, normalizedQuery.asOf)
    : undefined
  const planningGroups = analyticsQueryReadsPlanningGroups(normalizedQuery)
    ? await readAuthorizedAnalyticsPlanningGroups(principal, authorized.workItems)
    : undefined
  // Whose costs the viewer may see is read once, so every cost widget and the snapshot scope share it.
  const costAccess = analyticsQueryReadsCostScope(normalizedQuery)
    ? await readAnalyticsAgentCostAccess(principal, authorized.workItems, normalizedQuery.asOf)
    : undefined
  const agentUsage = analyticsQueryReadsAgentUsage(normalizedQuery)
    ? await readAuthorizedAnalyticsAgentUsage(
        principal,
        // Only the Work Items the report counts spend the run budget.
        selectAnalyticsWorkItemsMatchingFilter({ ...authorized, filter: normalizedQuery.filter, asOf: normalizedQuery.asOf }),
        authorized.workItems,
        normalizedQuery.filter.period,
        {
          usage: analyticsQueryReadsAgentTelemetry(normalizedQuery),
          cost: analyticsQueryReadsAgentCost(normalizedQuery),
          outcomes: analyticsQueryReadsAgentOutcomes(normalizedQuery),
        },
        normalizedQuery.asOf,
        costAccess,
      )
    : undefined
  const workItemCosts = analyticsQueryReadsWorkItemCosts(normalizedQuery)
    ? await readAuthorizedAnalyticsWorkItemCosts(
        principal,
        selectAnalyticsWorkItemsCompletedInPeriod({ ...authorized, filter: normalizedQuery.filter, asOf: normalizedQuery.asOf }),
        authorized.workItems,
        normalizedQuery.asOf,
        costAccess,
      )
    : undefined
  const earnedValue = analyticsQueryReadsEarnedValue(normalizedQuery)
    ? await readAuthorizedAnalyticsEarnedValue(
        principal,
        // Earned value measures whole Projects, so a Work Item list does not narrow them (ADR 0110).
        normalizedQuery.filter.workItems === undefined
          ? authorized.workItems
          : (await readAccessibleAnalyticsWorkItems(principal, withoutAnalyticsWorkItemList(normalizedQuery.filter))).workItems,
        authorized.authorizedProjectIds,
        normalizedQuery.filter.projectIds,
        normalizedQuery.asOf,
        normalizedQuery.timeZone,
      )
    : undefined
  const investment = analyticsQueryReadsInvestment(normalizedQuery)
    ? await readAuthorizedAnalyticsInvestment(
        principal,
        normalizedQuery.filter,
        normalizedQuery.asOf,
        normalizedQuery.timeZone,
        await readAnalyticsInvestmentScope(principal, normalizedQuery.filter),
      )
    : undefined
  const workflowStatuses = analyticsQueryReadsWorkflowStatuses(normalizedQuery)
    ? await readAnalyticsWorkflowStatusCatalog(principal.directoryId, authorized.workItems)
    : undefined
  return {
    snapshot: createAnalyticsSnapshot({
      ...authorized,
      ...(milestones === undefined ? {} : { milestones }),
      ...(planningGroups === undefined ? {} : { planningGroups }),
      ...(agentUsage === undefined ? {} : { agentUsage }),
      ...(workItemCosts === undefined ? {} : { workItemCosts }),
      ...(earnedValue === undefined ? {} : { earnedValue }),
      ...(investment === undefined ? {} : { investment }),
      ...(workflowStatuses === undefined ? {} : { workflowStatuses }),
      query: normalizedQuery,
    }),
    query: normalizedQuery,
  }
}

/**
 * Reads the workflow statuses of the Teams whose Work Items a query counts, with the names the
 * Workspace gave its work phases (ADR 0115). Configurations are read once per Team.
 *
 * @param directoryId - Workspace ID.
 * @param workItems - Authorized Work Items of the query.
 * @returns The catalog the `status-time` groups are named and phased with.
 */
async function readAnalyticsWorkflowStatusCatalog(
  directoryId: string,
  workItems: readonly CanonicalWorkItem[],
): Promise<AnalyticsWorkflowStatusCatalog> {
  const teamIds = [...new Set(workItems.map((item) => item.teamId))].sort()
  const [profile, configurations] = await Promise.all([
    workspaceDependencies.tenantAdministration.getProfile(directoryId),
    Promise.all(teamIds.map(async (teamId) =>
      [teamId, await workItemDependencies.workItemConfigurations.getTeamConfiguration(directoryId, teamId)] as const)),
  ])
  const phases = profile?.workPhases ?? DEFAULT_WORKSPACE_WORK_PHASE_SETTINGS
  return {
    teams: new Map(configurations.map(([teamId, resolved]) => [teamId, createWorkflowStatusPhaseLookup(resolved.configuration)])),
    phaseLabels: new Map(phases.phases.flatMap((phase) => phase.label === undefined ? [] : [[phase.key, phase.label] as const])),
  }
}

/** Evidence query を事前検証し、current ACL の Work Item/event だけで再実行します。 */
async function executeAnalyticsEvidenceQuery(
  principal: WorkspacePrincipal,
  evidence: unknown,
) {
  const normalizedEvidence = normalizeAnalyticsEvidenceInput(evidence)
  const authorized = await readAuthorizedAnalyticsData(
    principal,
    normalizedEvidence.filter,
    normalizedEvidence.asOf,
  )
  const evidenceQuery = { widgets: [{ metric: normalizedEvidence.metric }] }
  const costAccess = analyticsQueryReadsCostScope(evidenceQuery)
    ? await readAnalyticsAgentCostAccess(principal, authorized.workItems, normalizedEvidence.asOf)
    : undefined
  const agentUsage = analyticsQueryReadsAgentUsage(evidenceQuery)
    ? await readAuthorizedAnalyticsAgentUsage(
        principal,
        selectAnalyticsWorkItemsMatchingFilter({ ...authorized, filter: normalizedEvidence.filter, asOf: normalizedEvidence.asOf }),
        authorized.workItems,
        normalizedEvidence.filter.period,
        {
          usage: analyticsQueryReadsAgentTelemetry(evidenceQuery),
          cost: analyticsQueryReadsAgentCost(evidenceQuery),
          outcomes: analyticsQueryReadsAgentOutcomes(evidenceQuery),
        },
        normalizedEvidence.asOf,
        costAccess,
      )
    : undefined
  const workItemCosts = analyticsQueryReadsWorkItemCosts(evidenceQuery)
    ? await readAuthorizedAnalyticsWorkItemCosts(
        principal,
        selectAnalyticsWorkItemsCompletedInPeriod({ ...authorized, filter: normalizedEvidence.filter, asOf: normalizedEvidence.asOf }),
        authorized.workItems,
        normalizedEvidence.asOf,
        costAccess,
      )
    : undefined
  return queryAnalyticsEvidence({
    ...authorized,
    ...(agentUsage === undefined ? {} : { agentUsage }),
    ...(workItemCosts === undefined ? {} : { workItemCosts }),
    evidence: normalizedEvidence,
  })
}

/**
 * Analytics engine へ渡す前に current Work Item ACL を確定し、対応eventだけを残します。
 */
async function readAuthorizedAnalyticsData(
  principal: WorkspacePrincipal,
  filter: AnalyticsQueryInput['filter'],
  asOf: string,
) {
  let accessible = await readAccessibleAnalyticsWorkItems(
    principal,
    filter,
  )
  const historyReadAt = new Date(
    Math.max(Date.now(), Date.parse(asOf)),
  ).toISOString()
  assertAnalyticsWorkItemsAtCutoff(accessible.workItems, historyReadAt)

  for (
    let attempt = 0;
    attempt < ANALYTICS_READ_BARRIER_MAX_ATTEMPTS;
    attempt += 1
  ) {
    const events = await readAnalyticsWorkItemHistoryEvents({
      workspaceId: principal.directoryId,
      workItems: selectAnalyticsWorkItemsRequiringHistory(
        accessible.workItems,
        filter.period.from,
      ),
      historyReadAt,
      historyReader: readAnalyticsWorkItemHistoryReader(),
      readAuditEvents: async (workItems) => await readAuthorizedAnalyticsAuditEvents(
        principal.directoryId,
        workItems,
        historyReadAt,
      ),
    })
    const verified = await readAccessibleAnalyticsWorkItems(
      principal,
      filter,
    )
    assertAnalyticsWorkItemsAtCutoff(verified.workItems, historyReadAt)

    if (
      createAnalyticsAccessibleDataFingerprint(accessible) ===
        createAnalyticsAccessibleDataFingerprint(verified) &&
      hasAnalyticsLatestAuditCoverage(
        selectAnalyticsWorkItemsRequiringHistory(
          verified.workItems,
          filter.period.from,
        ),
        events,
      )
    ) {
      return {
        workItems: verified.workItems,
        events,
        authorizedProjectIds: verified.authorizedProjectIds,
      }
    }
    accessible = verified
  }

  throw createAnalyticsReadBarrierError()
}

/**
 * Returns the history row reader of the configured Analytics repository, when it has one.
 *
 * @returns The reader, or undefined so every Work Item uses the audit timeline.
 */
function readAnalyticsWorkItemHistoryReader(): AnalyticsWorkItemHistoryReader | undefined {
  const repository = workItemDependencies.analytics
  const getWorkItemHistoryRows = repository.getWorkItemHistoryRows?.bind(repository)
  return getWorkItemHistoryRows ? { getWorkItemHistoryRows } : undefined
}

/** Canonical state が audit cutoff 以下であることを fail-closed に検証します。 */
function assertAnalyticsWorkItemsAtCutoff(
  workItems: readonly CanonicalWorkItem[],
  historyReadAt: string,
) {
  const cutoff = Date.parse(historyReadAt)
  if (
    Number.isNaN(cutoff) ||
    workItems.some((workItem) => {
      const updatedAt = Date.parse(workItem.updatedAt)
      return Number.isNaN(updatedAt) || updatedAt > cutoff
    })
  ) {
    throw createAnalyticsReadBarrierError()
  }
}

/** ACL allowlist と canonical Work Item 集合の順序非依存 fingerprint を返します。 */
function createAnalyticsAccessibleDataFingerprint(
  accessible: Awaited<ReturnType<typeof readAccessibleAnalyticsWorkItems>>,
) {
  const digest = createHash('sha256')
  for (const projectId of [...accessible.authorizedProjectIds].sort()) {
    digest.update(`project:${projectId}\0`)
  }
  const workItems = [...accessible.workItems].sort((left, right) =>
    createTeamIssueAuditEntityId(left.teamId, left.id).localeCompare(
      createTeamIssueAuditEntityId(right.teamId, right.id),
    )
  )
  for (const workItem of workItems) {
    digest.update(stableAnalyticsApiStringify(workItem))
    digest.update('\0')
  }
  return digest.digest('hex')
}

/** Object key の列挙順に依存しない canonical JSON 文字列を返します。 */
function stableAnalyticsApiStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined'
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableAnalyticsApiStringify).join(',')}]`
  }
  if (!isRecord(value)) {
    return JSON.stringify(value) ?? 'undefined'
  }
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) =>
      `${JSON.stringify(key)}:${stableAnalyticsApiStringify(entry)}`
    )
    .join(',')}}`
}

/**
 * Checks that every current canonical revision requiring history coverage has a matching event.
 *
 * @param workItems Current canonical Work Items selected for the request.
 * @param events Canonical audit events read for those Work Items.
 * @returns True when every relevant Work Item has its latest revision covered.
 */
function hasAnalyticsLatestAuditCoverage(
  workItems: readonly CanonicalWorkItem[],
  events: readonly AnalyticsHistoryEvent[],
) {
  // Group once so the check stays linear in the event count for reports of 10,000 Work Items.
  const eventsByEntityId = groupAnalyticsHistoryEventsByEntityId(events)
  return workItems.every((workItem) => {
    if (workItem.revision <= 1) return true
    const canonicalEntityId = createTeamIssueAuditEntityId(
      workItem.teamId,
      workItem.id,
    )
    const updatedAt = Date.parse(workItem.updatedAt)
    return (eventsByEntityId.get(canonicalEntityId) ?? []).some((event) =>
      Date.parse(event.occurredAt) === updatedAt &&
      isAnalyticsLatestWorkItemUpdate(event, workItem, canonicalEntityId) &&
      isCanonicalAnalyticsAuditEvent(event, canonicalEntityId)
    )
  })
}

/**
 * Groups history events by their entity ID.
 *
 * @param events Canonical audit events read for the request.
 * @returns The events of each entity, in input order.
 */
function groupAnalyticsHistoryEventsByEntityId(events: readonly AnalyticsHistoryEvent[]) {
  const grouped = new Map<string, AnalyticsHistoryEvent[]>()
  for (const event of events) {
    const group = grouped.get(event.entityId)
    if (group) group.push(event)
    else grouped.set(event.entityId, [event])
  }
  return grouped
}

/**
 * Checks whether an event represents the latest canonical Work Item revision.
 *
 * @param event Candidate audit event.
 * @param workItem Current canonical Work Item.
 * @param canonicalEntityId Expected canonical entity ID.
 * @returns True when event identity, metadata, revision, and action all match.
 */
function isAnalyticsLatestWorkItemUpdate(
  event: AnalyticsHistoryEvent,
  workItem: CanonicalWorkItem,
  canonicalEntityId: string,
) {
  if (
    event.eventType !== 'work-item.updated' ||
    event.action !== 'updated' ||
    event.targetType !== 'work-item' ||
    event.target.type !== 'work-item' ||
    event.targetId !== event.target.id ||
    event.targetId !== canonicalEntityId
  ) {
    return false
  }
  const metadataTeamId = readAnalyticsAuditMetadataText(event.metadata?.teamId)
  const metadataIssueId = readAnalyticsAuditMetadataText(event.metadata?.issueId)
  return event.metadata?.adapter === 'canonical-work-item' &&
    event.metadata.afterRevision === workItem.revision &&
    metadataTeamId === workItem.teamId &&
    metadataIssueId === workItem.id
}

/** Creates the retryable error returned when bounded canonical/audit reads do not converge. */
function createAnalyticsReadBarrierError() {
  return new AnalyticsError(
    503,
    'AnalyticsReadBarrierUnavailable',
    'Analytics data changed while its audit history was being read. Retry the request.',
  )
}

/**
 * Reads only canonical Work Item entities selected by the current ACL from the entity GSI.
 *
 * @param workspaceId Workspace whose audit history is being read.
 * @param workItems ACL-filtered canonical Work Items.
 * @param historyReadAt Exclusive upper bound for the history query.
 * @returns Canonical audit events read from the authorized entity timelines.
 * @throws When the query or event limits are exceeded, or an audit query fails.
 */
async function readAuthorizedAnalyticsAuditEvents(
  workspaceId: string,
  workItems: readonly TeamIssueResponseItem[],
  historyReadAt: string,
) {
  const entityIds = [...new Set(workItems.map((workItem) =>
    createTeamIssueAuditEntityId(workItem.teamId, workItem.id)
  ))].sort()
  if (entityIds.length > ANALYTICS_AUDIT_ENTITY_QUERY_LIMIT) {
    throw new AnalyticsError(
      413,
      'AnalyticsHistoryLimitExceeded',
      `Analytics history requires more than ${ANALYTICS_AUDIT_ENTITY_QUERY_LIMIT} entity timeline queries. Narrow the report scope.`,
    )
  }
  const events: AuditEventV1[] = []
  let nextEntityIndex = 0
  let pageQueryCount = 0
  let readEventCount = 0
  let failure: unknown
  const workerCount = Math.min(ANALYTICS_AUDIT_QUERY_CONCURRENCY, entityIds.length)

  /** Reads the next assigned canonical entity timeline and accumulates its events. */
  const readNextEntity = async () => {
    while (failure === undefined) {
      const entityIndex = nextEntityIndex
      nextEntityIndex += 1
      const entityId = entityIds[entityIndex]
      if (!entityId) return

      try {
        let cursor: string | undefined
        let pageCount = 0
        do {
          if (
            pageCount >= ANALYTICS_AUDIT_MAX_PAGES ||
            pageQueryCount >= ANALYTICS_AUDIT_PAGE_QUERY_LIMIT
          ) {
            throw createAnalyticsHistoryLimitExceededError()
          }
          pageQueryCount += 1
          const page = await workspaceDependencies.auditEvents.query({
            workspaceId,
            entityType: 'work-item',
            entityId,
            to: historyReadAt,
            limit: ANALYTICS_AUDIT_PAGE_SIZE,
            cursor,
            direction: 'ascending',
          })
          pageCount += 1
          readEventCount += page.events.length
          if (readEventCount > ANALYTICS_AUDIT_EVENT_LIMIT) {
            throw createAnalyticsHistoryLimitExceededError()
          }
          for (const event of page.events) {
            if (!isCanonicalAnalyticsAuditEvent(event, entityId)) continue

            events.push(event)
            if (events.length > ANALYTICS_AUDIT_EVENT_LIMIT) {
              throw createAnalyticsHistoryLimitExceededError()
            }
          }
          cursor = page.nextCursor
        } while (cursor)
      } catch (error) {
        failure ??= error
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, readNextEntity))
  if (failure !== undefined) throw failure
  return events
}

/**
 * Checks that an entity-scoped query result matches the requested canonical Work Item entity.
 *
 * @param event Candidate audit event.
 * @param canonicalEntityId Entity ID used by the query.
 * @returns True when both persisted entity IDs exactly match the query identity.
 */
function isCanonicalAnalyticsAuditEvent(
  event: AnalyticsHistoryEvent,
  canonicalEntityId: string,
) {
  return event.entityType === 'work-item' &&
    event.entity.type === 'work-item' &&
    event.entityId === canonicalEntityId &&
    event.entity.id === canonicalEntityId
}

/** Returns a trimmed non-empty Analytics audit metadata string. */
function readAnalyticsAuditMetadataText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Relevant entity history が安全上限を超えた場合の fail-closed error を返します。 */
function createAnalyticsHistoryLimitExceededError() {
  return new AnalyticsError(
    413,
    'AnalyticsHistoryLimitExceeded',
    'Analytics history for the authorized Work Items exceeds the safe query limit. Narrow the report scope.',
  )
}

/**
 * Snapshot ACL 再検証では audit history/metric を再計算せず、current accessible Work Item
 * key、active readable Project allowlist、snapshot `asOf` から同じ permission scope hash
 * を作ります。Milestone を読んだ snapshot では、現在読める Milestone ID も同じ規則で加えます。
 *
 * @param principal - Authenticated Workspace member.
 * @param query - Stored snapshot query.
 * @param readsMilestones - Whether the stored snapshot fixed the readable Milestones.
 * @param cache - Accessible Work Item and Milestone reads shared by the snapshots of one response.
 * @param readsPlanningGroups - Whether the stored snapshot fixed the readable Cycles and Milestones
 *   of its Cycle or Milestone grouped widgets.
 * @param readsAgentCost - Whether the stored snapshot fixed the Teams whose Agent Run cost the
 *   viewer could see.
 * @param readsEarnedValue - Whether the stored snapshot fixed the Projects whose earned value the
 *   viewer could see.
 * @param readsInvestment - Whether the stored snapshot fixed the Teams whose time by investment
 *   category it counted.
 * @returns The current permission scope hash.
 */
async function readCurrentAnalyticsPermissionScopeHash(
  principal: WorkspacePrincipal,
  query: AnalyticsQueryInput,
  readsMilestones: boolean,
  cache: AnalyticsPermissionScopeReadCache = createAnalyticsPermissionScopeReadCache(),
  readsPlanningGroups = false,
  readsAgentCost = false,
  readsEarnedValue = false,
  readsInvestment = false,
) {
  const normalized = normalizeAnalyticsQueryInput(query)
  const current = await readCachedAccessibleAnalyticsWorkItems(principal, normalized.filter, cache)
  if (readsMilestones && !cache.milestones) {
    cache.milestones = readReadableAnalyticsMilestones(principal)
  }
  let milestones: PlanningEntity[] | undefined
  if (readsMilestones) {
    try {
      milestones = await readVisibleAnalyticsMilestones(
        principal,
        normalized.filter,
        normalized.asOf,
        cache.milestones,
      )
    } catch (error) {
      // More Milestones than one query reads can no longer match the saved scope; only this
      // snapshot fails its check, and the list keeps the others.
      if (error instanceof AnalyticsError && error.code === 'AnalyticsMilestoneLimitExceeded') {
        return ANALYTICS_UNMATCHED_PERMISSION_SCOPE_HASH
      }
      throw error
    }
  }
  let earnedValueProjectKeys: string[] | undefined
  if (readsEarnedValue) {
    // The same Team and Project scope as the query, without its Work Item list (ADR 0110).
    const projectScope = normalized.filter.workItems === undefined
      ? current
      : await readCachedAccessibleAnalyticsWorkItems(principal, withoutAnalyticsWorkItemList(normalized.filter), cache)
    try {
      earnedValueProjectKeys = (await readAnalyticsEarnedValueProjects(
        principal,
        projectScope.workItems,
        current.authorizedProjectIds,
        normalized.filter.projectIds,
      )).managed.map((project) => createAnalyticsEarnedValueProjectKey(project.teamId, project.projectId))
    } catch (error) {
      // A scope that grew past the Project limit can no longer match the saved one.
      if (error instanceof AnalyticsError && error.code === 'AnalyticsEarnedValueLimitExceeded') {
        return ANALYTICS_UNMATCHED_PERMISSION_SCOPE_HASH
      }
      throw error
    }
  }
  let investmentTeamKeys: string[] | undefined
  if (readsInvestment) {
    try {
      investmentTeamKeys = (await readAnalyticsInvestmentScope(principal, normalized.filter)).teamScopeKeys
    } catch (error) {
      // A scope that grew past the Team limit can no longer match the saved one.
      if (error instanceof AnalyticsError && error.code === 'AnalyticsInvestmentLimitExceeded') {
        return ANALYTICS_UNMATCHED_PERMISSION_SCOPE_HASH
      }
      throw error
    }
  }
  return createAnalyticsPermissionScopeHash(
    current.workItems,
    Date.parse(normalized.asOf),
    current.authorizedProjectIds,
    milestones?.map(createAnalyticsMilestoneScopeKey),
    readsPlanningGroups
      ? (await readAuthorizedAnalyticsPlanningGroups(principal, current.workItems)).entityScopeKeys
      : undefined,
    readsAgentCost ? (await readAnalyticsAgentCostAccess(principal, current.workItems, normalized.asOf)).scopeKeys : undefined,
    earnedValueProjectKeys,
    investmentTeamKeys,
  )
}

/**
 * Reads the accessible Work Items of a filter scope once for the snapshots of one response.
 *
 * @param principal - Viewer.
 * @param filter - Normalized query filter.
 * @param cache - Reads shared by the snapshots of one response.
 * @returns The accessible Work Items and readable Project IDs.
 */
async function readCachedAccessibleAnalyticsWorkItems(
  principal: WorkspacePrincipal,
  filter: AnalyticsQueryInput['filter'],
  cache: AnalyticsPermissionScopeReadCache,
): Promise<Awaited<ReturnType<typeof readAccessibleAnalyticsWorkItems>>> {
  const cacheKey = JSON.stringify({
    teamIds: filter.teamIds ?? null,
    projectIds: filter.projectIds ?? null,
    includeArchived: filter.includeArchived === true,
    workItems: filter.workItems ?? null,
  })
  let accessible = cache.workItems.get(cacheKey)
  if (!accessible) {
    accessible = readAccessibleAnalyticsWorkItems(principal, filter)
    cache.workItems.set(cacheKey, accessible)
  }
  return await accessible
}

/**
 * Returns the filter without its Work Item list, the Team and Project scope that earned value
 * measures whole Projects in.
 *
 * @param filter - Normalized query filter.
 * @returns The filter without `workItems`.
 */
function withoutAnalyticsWorkItemList(filter: AnalyticsQueryInput['filter']): AnalyticsQueryInput['filter'] {
  const { workItems: listed, ...scope } = filter
  void listed
  return scope
}

/**
 * Reads the Teams the investment metrics count: the report's Team and Project scope without its
 * Work Item list, since the time is recorded per Team and not per listed Work Item (ADR 0150).
 *
 * @param principal - Viewer.
 * @param filter - Normalized query filter.
 * @returns The Teams the viewer manages as a whole among the scope's Teams.
 */
async function readAnalyticsInvestmentScope(
  principal: WorkspacePrincipal,
  filter: AnalyticsQueryInput['filter'],
): Promise<AnalyticsInvestmentTeamAccess> {
  const { selectedTeams } = await readAnalyticsScopeTeams(principal, withoutAnalyticsWorkItemList(filter))
  // The same partition bound as the Work Item read, before each Team's access is read.
  assertAnalyticsPartitionCount(selectedTeams.length)
  return await readAnalyticsInvestmentTeamAccess(principal, selectedTeams.map((team) => team.id))
}

/** Permission scope hash that no saved snapshot has. */
const ANALYTICS_UNMATCHED_PERMISSION_SCOPE_HASH = 'unmatched-milestone-scope'

/** Reads shared by the permission checks of the snapshots in one response. */
type AnalyticsPermissionScopeReadCache = {
  /** Accessible Work Item reads keyed by their scope filter. */
  workItems: Map<string, ReturnType<typeof readAccessibleAnalyticsWorkItems>>
  /** Readable Milestones, read once when a snapshot needs them. */
  milestones?: Promise<PlanningEntity[]>
}

/**
 * Creates an empty permission check read cache.
 *
 * @returns The cache.
 */
function createAnalyticsPermissionScopeReadCache(): AnalyticsPermissionScopeReadCache {
  return { workItems: new Map() }
}

/**
 * Export selector を current ACL で再実行できる snapshot へ解決します。
 *
 * @returns Snapshot、それを作った query、report から作った場合は report 名です。
 */
async function resolveAnalyticsExportSnapshot(
  principal: WorkspacePrincipal,
  input: Record<string, unknown>,
): Promise<{ snapshot: AnalyticsSnapshot; query: AnalyticsQueryInput; title?: string }> {
  const selectorCount = Number(input.query !== undefined) +
    Number(input.reportId !== undefined) +
    Number(input.snapshotId !== undefined)
  if (selectorCount !== 1) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsExport',
      'Analytics export requires exactly one query, reportId, or snapshotId.',
    )
  }
  if (input.query !== undefined) {
    const executed = await executeNormalizedAnalyticsQuery(principal, input.query)
    if (input.titleReportId === undefined) return executed
    const report = await requireAnalyticsReport(
      principal,
      readAnalyticsIdentifier(input.titleReportId, 'Analytics report ID'),
    )
    return { ...executed, title: report.name }
  }
  if (input.titleReportId !== undefined) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsExport',
      'Analytics export accepts titleReportId only with query.',
    )
  }
  if (input.reportId !== undefined) {
    const report = await requireAnalyticsReport(
      principal,
      readAnalyticsIdentifier(input.reportId, 'Analytics report ID'),
    )
    const calendar = await readWorkspaceCalendarSettingsOf(principal.directoryId)
    return {
      ...await executeNormalizedAnalyticsQuery(
        principal,
        createAnalyticsReportQuery(report, {}, calendar),
        calendar,
      ),
      title: report.name,
    }
  }

  const snapshotId = readAnalyticsIdentifier(input.snapshotId, 'Analytics snapshot ID')
  const stored = await workItemDependencies.analytics.getSnapshot(principal.directoryId, snapshotId)
  if (!stored) {
    throw new AnalyticsError(404, 'AnalyticsSnapshotNotFound', 'Analytics snapshot was not found.')
  }
  let title: string | undefined
  if (stored.reportId) {
    title = (await requireAnalyticsReport(principal, stored.reportId)).name
  } else if (stored.createdByMemberKey !== principal.userKey) {
    throw new AnalyticsError(
      403,
      'AnalyticsSnapshotForbidden',
      'Analytics snapshot access is denied.',
    )
  }
  const currentPermissionScopeHash = await readCurrentAnalyticsPermissionScopeHash(
    principal,
    stored.query,
    analyticsSnapshotReadMilestones(stored.snapshot),
    undefined,
    analyticsSnapshotReadPlanningGroups(stored.query, stored.snapshot),
    analyticsSnapshotReadAgentCost(stored.snapshot),
    analyticsSnapshotReadEarnedValue(stored.snapshot),
    analyticsSnapshotReadInvestment(stored.snapshot),
  )
  if (currentPermissionScopeHash !== stored.snapshot.permissionScopeHash) {
    throw new AnalyticsError(
      403,
      'AnalyticsSnapshotScopeChanged',
      'Analytics snapshot authorization scope has changed.',
    )
  }
  return {
    snapshot: stored.snapshot,
    query: stored.query,
    ...(title === undefined ? {} : { title }),
  }
}

/** Analytics export format を検証します。 */
function readAnalyticsExportFormat(value: unknown): 'csv' | 'pdf' {
  if (value === 'csv' || value === 'pdf') return value
  throw new AnalyticsError(
    400,
    'InvalidAnalyticsExport',
    'Analytics export format must be csv or pdf.',
  )
}

/** Report を取得し、current visibility policy を満たすことを保証します。 */
async function requireAnalyticsReport(
  principal: WorkspacePrincipal,
  reportId: string,
) {
  const report = await workItemDependencies.analytics.getReport(principal.directoryId, reportId)
  if (!report) {
    throw new AnalyticsError(404, 'AnalyticsReportNotFound', 'Analytics report was not found.')
  }
  const context = await createWorkspaceSearchContext(principal)
  if (!canReadAnalyticsReport(principal, context, report)) {
    throw new AnalyticsError(403, 'AnalyticsReportForbidden', 'Analytics report access is denied.')
  }
  return report
}

/** Existing report の visibility に応じた write role を要求します。 */
async function requireAnalyticsReportWrite(
  principal: WorkspacePrincipal,
  report: AnalyticsReport,
) {
  await requireAnalyticsVisibilityWrite(
    principal,
    report.visibility,
    report.teamId,
    report.projectId,
    report.ownerMemberKey,
  )
}

/**
 * Applies the create, update, and delete policy of a personal, Team, Project, or shared report.
 *
 * @param principal - Authenticated Workspace principal.
 * @param visibility - Visibility the report has or will have.
 * @param teamId - Team of a Team report, or the owner Team of a Project report.
 * @param projectId - Project of a Project report.
 * @param ownerMemberKey - Owner of the report.
 */
async function requireAnalyticsVisibilityWrite(
  principal: WorkspacePrincipal,
  visibility: unknown,
  teamId: unknown,
  projectId: unknown,
  ownerMemberKey: string,
) {
  if (visibility === 'personal') {
    if (
      ownerMemberKey !== principal.userKey ||
      principal.enterprisePermissions !== undefined &&
        principal.enterpriseGrantedRoutePermissions?.includes('work-items.write') !== true
    ) {
      throw new AnalyticsError(
        403,
        'AnalyticsReportForbidden',
        'Only the personal report owner can change this report.',
      )
    }
    return
  }
  if (visibility === 'team') {
    const normalizedTeamId = readAnalyticsIdentifier(teamId, 'Analytics report Team ID')
    if (principal.enterprisePermissions !== undefined) {
      const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
        principal.directoryId,
        'ja',
      )
      if (!directory.teams.some((team) => team.id === normalizedTeamId)) {
        throw new ProjectDataError(
          404,
          'TeamNotFound',
          `Team "${normalizedTeamId}" was not found.`,
        )
      }
      if (
        hasEnterpriseWorkspacePermission(principal, 'teams.manage') ||
        principal.enterpriseTeamAccesses?.some((access) =>
          access.teamId === normalizedTeamId &&
          access.permissions.includes('teams.manage')
        )
      ) {
        return
      }
      throw new AnalyticsError(
        403,
        'AnalyticsReportForbidden',
        'Target Team management permission is required to change this report.',
      )
    }
    await requireTeamPermission(principal, normalizedTeamId, 'manager')
    return
  }
  if (visibility === 'project') {
    await requireAnalyticsProjectReportWrite(
      principal,
      readAnalyticsIdentifier(teamId, 'Analytics report Team ID'),
      readAnalyticsIdentifier(projectId, 'Analytics report Project ID'),
    )
    return
  }
  if (visibility === 'shared') {
    if (principal.enterprisePermissions !== undefined) {
      if (hasEnterpriseWorkspacePermission(principal, 'workspace.manage')) return
      throw new AnalyticsError(
        403,
        'AnalyticsReportForbidden',
        'Workspace management permission is required to change this report.',
      )
    }
    requireWorkspaceAdministration(principal)
    return
  }
  throw new AnalyticsError(
    400,
    'InvalidAnalyticsReport',
    'Analytics report visibility is invalid.',
  )
}

/**
 * Requires management of the Project that a Project report is shared with.
 *
 * The Project must be an active Project of the named Team. A Project manager, or an Enterprise
 * principal who manages the Team or every Team, may change the report.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project the report is shared with.
 */
async function requireAnalyticsProjectReportWrite(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    'ja',
  )
  const team = directory.teams.find((candidate) => candidate.id === teamId)
  if (!team?.projects.some((project) => project.id === projectId)) {
    throw new ProjectDataError(
      404,
      'ProjectNotFound',
      `Project "${projectId}" was not found in Team "${teamId}".`,
    )
  }
  if (
    principal.enterprisePermissions !== undefined && (
      hasEnterpriseWorkspacePermission(principal, 'teams.manage') ||
      principal.enterpriseTeamAccesses?.some((access) =>
        access.teamId === teamId && access.permissions.includes('teams.manage')
      ) === true
    )
  ) {
    return
  }
  await requireProjectPermission(principal, projectId, 'manager', teamId)
}

/** Analytics route identifier を path/storage keyに安全な形式へ制限します。 */
function readAnalyticsIdentifier(value: unknown, label: string) {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value)
  ) {
    throw new AnalyticsError(400, 'InvalidAnalyticsInput', `${label} is invalid.`)
  }
  return value
}

/** Analytics report list の page size を API 上限内に制限します。 */
function readAnalyticsReportListLimit(value: string | undefined) {
  if (value === undefined) return 200
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsInput',
      'Analytics report list limit must be an integer between 1 and 200.',
    )
  }
  return parsed
}

/** Analytics report list の opaque cursor を空白なしの bounded token として返します。 */
function readAnalyticsReportListCursor(value: string | undefined) {
  if (value === undefined) return undefined
  const cursor = value.trim()
  if (!cursor || cursor.length > 16_384) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsInput',
      'Analytics report list cursor is invalid.',
    )
  }
  return cursor
}

/** Analytics snapshot list の opaque cursor を data read 前に検証します。 */
function readAnalyticsSnapshotListCursor(value: string | undefined) {
  if (value === undefined) return undefined
  const cursor = value.trim()
  if (
    !cursor ||
    cursor.length > 16_384 ||
    !/^[A-Za-z0-9_-]+$/u.test(cursor)
  ) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsInput',
      'Analytics snapshot list cursor is invalid.',
    )
  }
  return cursor
}

/** Report mutation の positive optimistic revision を検証します。 */
function readAnalyticsExpectedRevision(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new AnalyticsError(
      400,
      'InvalidAnalyticsReport',
      'Analytics expectedRevision must be a positive safe integer.',
    )
  }
  return Number(value)
}

/** Snapshot retry を同じ immutable record ID へ収束させます。 */
function createAnalyticsSnapshotId(
  workspaceId: string,
  report: AnalyticsReport,
  snapshot: AnalyticsSnapshot,
  memberKey: string,
  idempotencyKey: string | undefined,
) {
  const operationKey = idempotencyKey?.trim() || crypto.randomUUID()
  const digest = createHash('sha256')
    .update(JSON.stringify({
      workspaceId,
      reportId: report.id,
      reportRevision: report.revision,
      queryHash: snapshot.queryHash,
      memberKey,
      operationKey,
    }))
    .digest('hex')
  return `snapshot_${digest.slice(0, 48)}`
}

/** Analytics domain/persistence error を公開可能な API response へ変換します。 */
function toAnalyticsErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) {
    return toCognitoDirectoryErrorResponse(c, error)
  }
  if (error instanceof WorkspaceAccessError) {
    return toWorkspaceAccessErrorResponse(c, error)
  }
  if (error instanceof ProjectDataError || isTeamIssueNotFoundError(error)) {
    return toProjectDataErrorResponse(c, error)
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return c.json({ code: 'InvalidAnalyticsInput', message: error.message }, 400)
  }
  if (!(error instanceof AnalyticsError)) {
    console.error(error)
    return c.json(
      { code: 'AnalyticsUnavailable', message: 'Analytics data is unavailable.' },
      502,
    )
  }
  if (error.status >= 500) {
    console.error(error)
  }
  const status = error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 409 ||
      error.status === 413 ||
      error.status === 422 ||
      error.status === 503
    ? error.status
    : 502
  return c.json({ code: error.code, message: error.message }, status)
}

/**
 * Applies an Analytics filter's Team and Project scope to the Workspace directory: the Teams a
 * query reads and the Projects the viewer may read.
 *
 * @param principal - Viewer.
 * @param filter - Normalized query filter; a Work Item list narrows the Teams to the listed ones.
 * @returns The selected Teams and the readable Project IDs.
 */
async function readAnalyticsScopeTeams(
  principal: ProjectPrincipal,
  filter: AnalyticsQueryInput['filter'],
) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    'ja',
    true,
  )
  const filteredTeamIds = filter.teamIds === undefined
    ? undefined
    : new Set(filter.teamIds)
  const filteredProjectIds = filter.projectIds === undefined
    ? undefined
    : new Set(filter.projectIds)
  const projectAccesses = principal.isSystemAdmin
    ? undefined
    : await getEffectiveProjectAccessList(principal)
  const authorizedTeamIds = new Set(principal.enterpriseAuthorizedTeamIds ?? [])
  const activeProjectIds = new Set(directory.teams.flatMap((team) =>
    team.projects.map((project) => project.id)
  ))
  const readableProjectIds = principal.isSystemAdmin
    ? activeProjectIds
    : new Set(
        (projectAccesses ?? [])
          .filter((access) =>
            activeProjectIds.has(access.projectId) &&
            projectAccessAllows(access, 'viewer')
          )
          .map((access) => access.projectId),
      )
  const listedTeamIds = filter.workItems === undefined
    ? undefined
    : new Set(filter.workItems.map((reference) => reference.teamId))
  const selectedTeams = directory.teams.filter((team) => {
    if (filteredTeamIds !== undefined && !filteredTeamIds.has(team.id)) return false
    if (listedTeamIds !== undefined && !listedTeamIds.has(team.id)) return false
    if (
      filteredProjectIds === undefined &&
      (principal.isSystemAdmin || authorizedTeamIds.has(team.id))
    ) {
      return true
    }
    return team.projects.some((project) => {
      return readableProjectIds.has(project.id) &&
        (filteredProjectIds === undefined || filteredProjectIds.has(project.id))
    })
  })
  return { selectedTeams, readableProjectIds }
}

/**
 * Analytics filter の Team/Project scope を read 前に適用し、current ACL の canonical
 * Work Item を通常一覧とは独立した安全上限まで返します。
 */
async function readAccessibleAnalyticsWorkItems(
  principal: ProjectPrincipal,
  filter: AnalyticsQueryInput['filter'],
) {
  const { selectedTeams, readableProjectIds } = await readAnalyticsScopeTeams(principal, filter)
  const workItemsById = new Map<string, TeamIssueResponseItem>()
  const addWorkItem = (workItem: TeamIssueResponseItem) => {
    workItemsById.set(`${workItem.teamId}\0${workItem.id}`, workItem)
    if (workItemsById.size > ANALYTICS_WORK_ITEM_LIMIT) {
      throw new AnalyticsError(
        413,
        'AnalyticsWorkItemLimitExceeded',
        `Analytics query has more than ${ANALYTICS_WORK_ITEM_LIMIT} accessible Work Items. Narrow the report scope.`,
      )
    }
  }
  const readOptions: WorkItemListReadOptions = {
    limit: ANALYTICS_WORK_ITEM_PARTITION_SCAN_LIMIT + 1,
    consistentRead: true,
    includeArchived: true,
  }

  assertAnalyticsPartitionCount(selectedTeams.length)
  for (const team of selectedTeams) {
    const response = await workItemDependencies.teamIssues.getTeamIssues(
      principal.directoryId,
      team.id,
      readOptions,
    )
    assertAnalyticsPartitionSize(response.issues, `Team "${team.id}"`)
    for (const workItem of response.issues) {
      if (
        workItem.teamId === team.id &&
        analyticsFilterIncludesWorkItem(filter, workItem.teamId, workItem.id) &&
        (
          workItem.assignedProjectId === undefined ||
          readableProjectIds.has(workItem.assignedProjectId)
        )
      ) {
        addWorkItem(workItem)
      }
    }
  }
  return {
    workItems: [...workItemsById.values()],
    authorizedProjectIds: readableProjectIds,
  }
}

/** Analytics data read が評価する partition 数を fail-closed 上限内に制限します。 */
function assertAnalyticsPartitionCount(count: number) {
  if (count > ANALYTICS_WORK_ITEM_PARTITION_COUNT_LIMIT) {
    throw new AnalyticsError(
      413,
      'AnalyticsWorkItemLimitExceeded',
      `Analytics query spans more than ${ANALYTICS_WORK_ITEM_PARTITION_COUNT_LIMIT} data partitions. Narrow the report scope.`,
    )
  }
}

/** Analytics data read が一つの partition から部分結果を返さないよう probe 結果を検証します。 */
function assertAnalyticsPartitionSize(
  workItems: readonly TeamIssueResponseItem[],
  scope: string,
) {
  if (workItems.length > ANALYTICS_WORK_ITEM_PARTITION_SCAN_LIMIT) {
    throw new AnalyticsError(
      413,
      'AnalyticsWorkItemLimitExceeded',
      `${scope} has more than ${ANALYTICS_WORK_ITEM_PARTITION_SCAN_LIMIT} Work Items. Narrow the report scope.`,
    )
  }
}

/**
 * Registers the analytics HTTP routes on the shared route application.
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerAnalyticsRoutes(routeApp: Hono): void {
  routeApp.route('/', createAnalyticsRouter({
    readBearerAccessToken,
    authenticate: async (accessToken, context) =>
      await authenticateWorkspacePrincipal(accessToken, undefined, context),
    readJson: readAnalyticsJson,
    executeQuery: executeAnalyticsHttpQuery,
    executeEvidence: executeAnalyticsHttpEvidence,
    createExport: createAnalyticsHttpExport,
    listReports: listAnalyticsHttpReports,
    listDeliveries: listAnalyticsHttpDeliveries,
    createReport: createAnalyticsHttpReport,
    updateReport: updateAnalyticsHttpReport,
    deleteReport: deleteAnalyticsHttpReport,
    listSnapshots: listAnalyticsHttpSnapshots,
    createSnapshot: createAnalyticsHttpSnapshot,
    mapError: toAnalyticsErrorResponse,
  }))
}
