import type { PlanningUpdateTarget } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { getAuthSession, isSameAuthSessionToken } from '../../auth/session'
import { DocumentsApiError } from '../../documents/api/errors'
import { useProjectActionItems } from '../../documents/queries/useProjectActionItems'
import { useProjectDocuments } from '../../documents/queries/useProjectDocuments'
import { useTeamAgentRunBoard } from '../../features/factory-board/queries/useFactoryBoard'
import { floorPortfolioBudgetConsumption, listPortfolioDashboardErrors } from '../../features/portfolio-dashboard/model/portfolioDashboard'
import { usePortfolioDashboard } from '../../features/portfolio-dashboard/queries/usePortfolioDashboard'
import { TeamIssuesApiError } from '../../issues/api'
import { useProjectIssues } from '../../issues/queries/useWorkItems'
import { PlanningApiError } from '../../planning/api/errors'
import { canPublishPlanningUpdateTarget, createPlanningAccessSnapshot } from '../../planning/model/permissions'
import { selectCurrentSessionPublishError, usePublishPlanningUpdate } from '../../planning/mutations/usePublishPlanningUpdate'
import { usePlanningSnapshot } from '../../planning/queries/usePlanningSnapshot'
import { usePlanningUpdateTemplate } from '../../planning/queries/usePlanningUpdates'
import { createPlanningLabels } from '../../planning/ui/labels'
import { useProjectCustomerLinks } from '../../customers/queries/useCustomers'
import { isActiveProjectAssignmentCandidate, ProjectDirectoryApiError } from '../../projects/api'
import {
  findProjectOverviewUpdateTarget,
  selectProjectOverviewSchedule,
  summarizeProjectOverviewActionItems,
  summarizeProjectOverviewAgentRuns,
  summarizeProjectOverviewRaid,
  summarizeProjectOverviewWorkItems,
} from '../../projects/model/projectOverview'
import { createProjectOverviewDraftPhrases, selectProjectOverviewActivity } from '../../projects/model/projectOverviewStatus'
import { createProjectCharterDraftStore, createProjectCharterPersonCandidates } from '../../projects/model/projectCharterView'
import { buildProjectStatusReport, PROJECT_STATUS_REPORT_ROW_LIMIT } from '../../projects/model/projectStatusReport'
import { useProjectMembers } from '../../projects/queries/useProjectMembers'
import { useProjectRaidLog } from '../../projects/queries/useProjectRaidLog'
import { ProjectCharterSection } from '../../projects/ui/ProjectCharterSection'
import { ProjectStatusReportDialog } from '../../projects/ui/ProjectStatusReportDialog'
import {
  ProjectOverviewView,
  type ProjectOverviewAgentRunsError,
  type ProjectOverviewRaidError,
  type ProjectOverviewUpdateComposer,
  type ProjectOverviewWorkItemsError,
} from '../../projects/ui/ProjectOverviewView'
import { createTranslator } from '../../shared/i18n/i18n'
import { useSlackDestination } from '../../notifications/mutations/useSlackDestination'
import { SlackDestinationPanel } from '../../notifications/ui/SlackDestinationPanel'
import { WorkItemConfigurationApiError } from '../../work-items/api/errors'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceAccess } from '../../workspace/queries/useWorkspaceAccess'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the Team-qualified Project overview route.
 *
 * The overview reads the Project's Work Items, the Planning snapshot, the Team portfolio, the
 * Project log, the Factory board, and the Project's members in parallel, so each section shows its
 * own loading or failure state and a failed read never hides the others. Members decide who may
 * edit the charter and publish the update. The Project's Documents and their action items are read
 * only for the status report, once it is opened.
 *
 * @returns Project overview content rendered inside the shared Workspace shell.
 */
export function ProjectOverviewPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const projectId = params.projectId
  const teamId = searchParams.get('teamId') ?? undefined
  const team = workspace.teams.find((candidate) => candidate.id === teamId)
  const project = team?.projects.find((candidate) => candidate.id === projectId)
  const canRead = workspace.canLoadWorkspaceData && Boolean(team && project)
  const workItems = useProjectIssues(workspace.accessToken, projectId, canRead)
  // The overview reads the Project's Team, not the whole Workspace graph: the blocked count needs
  // the status of blockers in the Team's other Projects too.
  const planningScope = useMemo(
    () => team ? { type: 'team' as const, teamId: team.id } : undefined,
    [team],
  )
  const planning = usePlanningSnapshot(workspace.accessToken, canRead, planningScope)
  const raidLog = useProjectRaidLog(workspace.accessToken, team?.id, projectId ?? '', canRead && Boolean(projectId))
  const customerLinks = useProjectCustomerLinks(canRead ? workspace.accessToken : undefined, Boolean(projectId))
  const [isReportOpen, setIsReportOpen] = useState(false)
  // Documents and their action items feed only the status report, so they are read once it opens.
  const readsReport = canRead && isReportOpen
  // Members are read with the overview: they decide who may edit the charter and publish the
  // update, and the status report lists them.
  const members = useProjectMembers(workspace.accessToken, projectId, canRead, team?.id)
  const currentUser = useCurrentUser(workspace.accessToken)
  const workspaceAccess = useWorkspaceAccess(workspace.accessToken, canRead)
  const [projectCharterDraftStore] = useState(createProjectCharterDraftStore)
  // A charter save that failed on an expired session goes to the shared session guard below.
  const [charterSessionError, setCharterSessionError] = useState<unknown>()
  const canMutateContent = workspace.canMutateTeamConfiguration
  const isWorkspaceAdministrator = workspaceAccess.data?.currentMember.status === 'active' && (
    workspaceAccess.data.currentMember.role === 'owner' ||
    workspaceAccess.data.currentMember.role === 'admin'
  )
  const canManageProjectMembers = canMutateContent && (
    Boolean(currentUser.data?.isSystemAdmin) ||
    (members.data ?? []).some((member) => member.id === workspace.userKey && member.role === 'manager')
  )
  const projectCharterCandidates = useMemo(
    () => createProjectCharterPersonCandidates(workspaceAccess.data?.members ?? []),
    [workspaceAccess.data?.members],
  )
  const projectDocuments = useProjectDocuments(readsReport ? workspace.accessToken : undefined, projectId)
  // Action items are read once the first page of Project Documents is in, so
  // a slow later page never holds the list back.
  const actionItemsQuery = useProjectActionItems(
    readsReport ? workspace.accessToken : undefined,
    projectDocuments.isLoading || projectDocuments.error ? undefined : projectDocuments.documents,
  )
  const timeZone = useMemo(() => readBrowserTimeZone(), [])
  const portfolioTeamIds = useMemo(() => team ? [team.id] : [], [team])
  const portfolio = usePortfolioDashboard(canRead ? workspace.accessToken : undefined, portfolioTeamIds, timeZone, false)
  const portfolioRead = portfolio.data?.teams[0]
  const portfolioMetrics = portfolioRead?.portfolio?.projects.find((metrics) => metrics.projectId === projectId)
  // A failed read, or a Team the portfolio cannot cover, leaves the delay and budget unknown.
  const isPortfolioError = Boolean(portfolio.error) || portfolioRead?.error !== undefined ||
    portfolio.data?.tooManyTeams === true
  // A read that succeeded but left this Project out (Enterprise readers without Work Item access)
  // checks nothing, so the delay is unchecked rather than on schedule.
  const isPortfolioUnchecked = !isPortfolioError && portfolioRead?.portfolio !== undefined && portfolioMetrics === undefined
  const updateTemplate = usePlanningUpdateTemplate(workspace.accessToken, canRead)
  const agentRunBoard = useTeamAgentRunBoard(
    canRead && workspace.softwareFactoryEnabled ? workspace.accessToken : undefined,
    team?.id,
  )
  const activity = useMemo(
    () => workItems.data && team ? selectProjectOverviewActivity(workItems.data, team.id) : undefined,
    [team, workItems.data],
  )
  const workItemSummary = useMemo(
    () => workItems.data && team
      ? summarizeProjectOverviewWorkItems(workItems.data, team.id, new Date(), planning.data?.workItems)
      : undefined,
    [planning.data?.workItems, team, workItems.data],
  )
  const raid = useMemo(
    () => raidLog.data ? summarizeProjectOverviewRaid(raidLog.data.entries, toLocalDate(new Date())) : undefined,
    [raidLog.data],
  )
  const raidError: ProjectOverviewRaidError | undefined = raidLog.error
    ? raidLog.error instanceof ProjectDirectoryApiError && raidLog.error.status === 403
      ? 'denied'
      : 'load'
    : undefined
  const workItemsError: ProjectOverviewWorkItemsError | undefined = workItems.error
    ? workItems.error instanceof TeamIssuesApiError && workItems.error.code === 'WorkItemListLimitExceeded'
      ? 'limit'
      : 'load'
    : undefined
  const agentRunsError: ProjectOverviewAgentRunsError | undefined = agentRunBoard.error
    ? agentRunBoard.error instanceof WorkItemConfigurationApiError && agentRunBoard.error.status === 403
      ? 'denied'
      : 'load'
    : undefined
  // The board hook keeps the previous Team's board while another Team's board loads or after its
  // read fails, so the counts need a successful read of the current Team's board.
  const agentRuns = useMemo(
    () => agentRunBoard.data && projectId && !agentRunBoard.isLoading && !agentRunBoard.error
      ? summarizeProjectOverviewAgentRuns(agentRunBoard.data, projectId)
      : undefined,
    [agentRunBoard.data, agentRunBoard.error, agentRunBoard.isLoading, projectId],
  )
  const updateTarget = team && projectId && planning.data
    ? findProjectOverviewUpdateTarget(planning.data.updateTargets, team.id, projectId)
    : undefined
  const schedule = useMemo(
    () => team && projectId && planning.data
      ? selectProjectOverviewSchedule(planning.data.entities, team.id, projectId)
      : undefined,
    [planning.data, projectId, team],
  )
  // The draft's next action reads every schedule item, so finished ones shown first never hide it.
  const draftSchedule = useMemo(
    () => team && projectId && planning.data
      ? selectProjectOverviewSchedule(planning.data.entities, team.id, projectId, Number.MAX_SAFE_INTEGER)
      : undefined,
    [planning.data, projectId, team],
  )
  const slackChannelOwner = useMemo(
    () => team && projectId && canRead ? { teamId: team.id, projectId } : undefined,
    [canRead, projectId, team],
  )
  const slackChannel = useSlackDestination(workspace.accessToken, slackChannelOwner, workspace.locale)
  const draftPhrases = useMemo(() => createProjectOverviewDraftPhrases(t), [t])
  const planningLabels = useMemo(() => createPlanningLabels(workspace.locale), [workspace.locale])
  const planningSnapshot = planning.data
  const accessToken = workspace.accessToken
  const updateTargetRef = useMemo<PlanningUpdateTarget | undefined>(
    () => team && projectId ? { type: 'project', teamId: team.id, projectId } : undefined,
    [projectId, team],
  )
  // The current user's role on this Project, from its members, decides publishing the same way
  // the Planning screen does: the cadence owner as a member, anyone else as a manager.
  const planningAccess = useMemo(() => {
    const role = (members.data ?? []).find((member) => member.id === workspace.userKey)?.role
    // Team-qualified, so a Project ID that another Team also uses still resolves to this Project.
    return createPlanningAccessSnapshot(
      workspace.teams,
      role && team && projectId ? { [`${team.id}\0${projectId}`]: role } : {},
      planningSnapshot?.viewerTeamGrants,
    )
  }, [members.data, planningSnapshot?.viewerTeamGrants, projectId, team, workspace.teams, workspace.userKey])
  const canPublishUpdate = Boolean(
    workspace.canMutateTeamConfiguration &&
    planningSnapshot &&
    updateTargetRef &&
    canPublishPlanningUpdateTarget(
      currentUser.data,
      updateTargetRef,
      planningSnapshot.entities,
      planningSnapshot.updateTargets,
      planningAccess,
    ),
  )
  const updatePublisher = usePublishPlanningUpdate({
    accessToken,
    canPublish: canPublishUpdate,
    expectedRevision: planningSnapshot?.revision,
    refresh: () => planning.mutate(),
    target: updateTargetRef,
  })
  const updateComposer: ProjectOverviewUpdateComposer | undefined = planningSnapshot && updateTargetRef
    ? {
        labels: planningLabels,
        onPublish: updatePublisher.publish,
        draftSchedule,
        errorMessage: updatePublisher.errorMessageKey ? t(updatePublisher.errorMessageKey) : undefined,
        hasCadence: updateTarget?.cadence !== undefined,
        permissionError: members.error ? { onRetry: () => void members.mutate() } : undefined,
        template: updateTemplate.data,
        templateLoadState: updateTemplate.data !== undefined
          ? undefined
          : updateTemplate.error !== undefined
            ? { status: 'error', onRetry: () => void updateTemplate.mutate() }
            : updateTemplate.isLoading
              ? { status: 'loading' }
              : undefined,
      }
    : undefined
  // Budget is shown only to readers who may see the Project's costs; the portfolio hides it otherwise.
  const budgetPercent = portfolioMetrics?.budget ? floorPortfolioBudgetConsumption(portfolioMetrics.budget) : undefined
  // A failed read must not turn into a report that silently lacks the section, so the report
  // waits for a retry. Only a denied read (and the Work Item list limit) leaves its section out,
  // because those do not change on a retry and the creator cannot see that data either.
  const isPlanningDenied = planning.error instanceof PlanningApiError && planning.error.status === 403
  const reportReadFailed = (Boolean(planning.error) && !isPlanningDenied) ||
    (Boolean(workItems.error) && workItemsError !== 'limit' &&
      !(workItems.error instanceof TeamIssuesApiError && workItems.error.status === 403)) ||
    raidError === 'load' ||
    resolveDocumentsError(projectDocuments.error, actionItemsQuery.error) === 'load'
  const retryReport = () => {
    if (planning.error) void planning.mutate()
    if (workItems.error) void workItems.mutate()
    if (raidLog.error) void raidLog.mutate()
    if (projectDocuments.error) void projectDocuments.refresh()
    else if (actionItemsQuery.error) void actionItemsQuery.mutate()
  }
  // The report reads more rows than the overview widgets show, and only once it is opened.
  const report = useMemo(() => {
    if (!isReportOpen || !team || !project || !projectId || reportReadFailed) return undefined
    if (planning.data === undefined && !isPlanningDenied) return undefined
    if (workItems.isLoading || raidLog.isLoading || projectDocuments.isLoading || actionItemsQuery.isLoading) return undefined
    // SWR keeps the last data after a failed revalidation, so a source whose latest read failed
    // (for example a permission removed since the page opened) is left out even when data remains.
    const planningData = planning.error ? undefined : planning.data
    const raidData = raidLog.error ? undefined : raidLog.data
    const actionItemsData = actionItemsQuery.error || projectDocuments.error ? undefined : actionItemsQuery.data
    const today = toLocalDate(new Date())
    const activeMembers = (members.data ?? []).filter(isActiveProjectAssignmentCandidate)
    return buildProjectStatusReport({
      locale: workspace.locale === 'en' ? 'en' : 'ja',
      projectName: project.name,
      teamName: team.name,
      asOf: new Date(),
      updateTarget: planningData ? findProjectOverviewUpdateTarget(planningData.updateTargets, team.id, projectId) : undefined,
      schedule: planningData
        ? selectProjectOverviewSchedule(planningData.entities, team.id, projectId, PROJECT_STATUS_REPORT_ROW_LIMIT)
        : undefined,
      // The Work Item summary reads blockers from Planning, so stale Planning data is left out of it too.
      workItemSummary: workItems.error || !workItems.data
        ? undefined
        : summarizeProjectOverviewWorkItems(workItems.data, team.id, new Date(), planningData?.workItems),
      raid: raidData
        ? summarizeProjectOverviewRaid(raidData.entries, today, PROJECT_STATUS_REPORT_ROW_LIMIT)
        : undefined,
      actionItems: actionItemsData
        ? summarizeProjectOverviewActionItems(
            actionItemsData.items,
            {
              failedDocumentCount: actionItemsData.failedCount,
              hasMoreDocuments: projectDocuments.hasMore,
              skippedDocumentCount: actionItemsData.skippedCount,
            },
            activeMembers,
            today,
            PROJECT_STATUS_REPORT_ROW_LIMIT,
          )
        : undefined,
      members: activeMembers,
    })
  }, [
    actionItemsQuery.data,
    actionItemsQuery.error,
    actionItemsQuery.isLoading,
    isPlanningDenied,
    isReportOpen,
    members.data,
    planning.data,
    planning.error,
    project,
    projectDocuments.error,
    projectDocuments.hasMore,
    projectDocuments.isLoading,
    projectId,
    raidLog.data,
    raidLog.error,
    raidLog.isLoading,
    reportReadFailed,
    team,
    workItems.data,
    workItems.error,
    workItems.isLoading,
    workspace.locale,
  ])

  return (
    <WorkspaceRouteContent
      isLoading={workspace.isLoading}
      sessionErrors={[
        workItems.error,
        planning.error,
        members.error,
        agentRunBoard.error,
        raidLog.error,
        projectDocuments.error,
        actionItemsQuery.error,
        portfolio.error,
        selectCurrentSessionPublishError(
          updatePublisher.error,
          updatePublisher.errorAccessToken,
          getAuthSession()?.accessToken,
          isSameAuthSessionToken,
        ),
        charterSessionError,
        workspaceAccess.error,
        ...listPortfolioDashboardErrors(portfolio.data?.teams ?? []),
      ]}
    >
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <ProjectOverviewView
          activity={activity}
          agentRuns={agentRuns}
          agentRunsError={agentRunsError}
          budgetPercent={budgetPercent}
          budgetHasOtherCurrencyCost={budgetPercent !== undefined && portfolioMetrics?.budget?.hasOtherCurrencyCost === true}
          charterPanel={team && projectId ? (
            <ProjectCharterSection
              accessToken={workspace.accessToken}
              canDecideProposal={canMutateContent && isWorkspaceAdministrator}
              canEdit={canMutateContent && (canManageProjectMembers || isWorkspaceAdministrator)}
              canMutate={canMutateContent}
              draftStore={projectCharterDraftStore}
              enabled={canRead}
              members={projectCharterCandidates}
              onRetryMembers={workspaceAccess.error ? () => void workspaceAccess.mutate() : undefined}
              projectId={projectId}
              t={t}
              teamId={team.id}
              onSessionError={(error, requestAccessToken) => {
                // A late failure of a request sent with a replaced token must not end the current session.
                if (isSameAuthSessionToken(getAuthSession()?.accessToken, requestAccessToken)) setCharterSessionError(error)
              }}
            />
          ) : undefined}
          draftPhrases={draftPhrases}
          headerActions={team && project ? (
            <button
              className="workbench-button-secondary min-h-10 px-4"
              data-testid="project-overview-status-report"
              onClick={() => setIsReportOpen(true)}
              type="button"
            >
              {t('projects.statusReport.open')}
            </button>
          ) : undefined}
          isAgentRunsLoading={agentRunBoard.isLoading}
          isPlanningError={Boolean(planning.error)}
          isPlanningLoading={Boolean(planning.key) && planning.data === undefined && !planning.error}
          isRaidLoading={raidLog.isLoading}
          isWorkItemsLoading={workItems.isLoading}
          linkedCustomers={customerLinks.data
            ? customerLinks.data.items.find((links) => links.projectId === projectId)?.customers ?? []
            : undefined}
          linkedCustomersError={Boolean(customerLinks.error)}
          locale={workspace.locale}
          isPortfolioError={isPortfolioError}
          isPortfolioLoading={portfolio.isLoading}
          isPortfolioUnchecked={isPortfolioUnchecked}
          hasScheduleBaseline={portfolioMetrics?.schedule.hasBaseline}
          maxDelayDays={portfolioMetrics?.schedule.maxDelayDays}
          onRetryPortfolio={() => void portfolio.mutate()}
          onRetryAgentRuns={() => void agentRunBoard.mutate()}
          onRetryLinkedCustomers={() => void customerLinks.mutate()}
          onRetryPlanning={() => void planning.mutate()}
          onRetryRaid={() => void raidLog.mutate()}
          onRetryWorkItems={() => void workItems.mutate()}
          project={project}
          raid={raid}
          raidError={raidError}
          schedule={schedule}
          showAgentRuns={workspace.softwareFactoryEnabled}
          t={t}
          team={team}
          updateComposer={updateComposer}
          updateTarget={updateTarget}
          workItemSummary={workItemSummary}
          workItemsError={workItemsError}
        />
        {isReportOpen && team && projectId ? (
          <ProjectStatusReportDialog
            accessToken={workspace.accessToken}
            hasReportError={reportReadFailed}
            onClose={() => setIsReportOpen(false)}
            onRetryReport={retryReport}
            projectId={projectId}
            report={report}
            t={t}
            teamId={team.id}
          />
        ) : null}
        {slackChannelOwner ? (
          <div className="mt-5">
            <SlackDestinationPanel controller={slackChannel} key={`${team?.id ?? ''}/${projectId ?? ''}`} kind="project" t={t} />
          </div>
        ) : null}
      </div>
    </WorkspaceRouteContent>
  )
}

/**
 * Reads the browser's IANA time zone, which budget periods are measured in.
 *
 * @returns The time zone, or UTC when the browser does not report one.
 */
function readBrowserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/**
 * Formats a date as `YYYY-MM-DD` in the viewer's time zone.
 *
 * @param date - Date to format.
 * @returns The local calendar date.
 */
function toLocalDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Decides how the status report treats failed Document reads.
 *
 * A 403 from either source means the viewer's role may not read Documents, which reading
 * again cannot fix; any other failure is a load failure the viewer can retry.
 *
 * @param errors - Errors of the backlink and Project scope reads.
 * @returns The widget error, or `undefined` when neither read failed.
 */
function resolveDocumentsError(...errors: readonly unknown[]): 'load' | 'denied' | undefined {
  const failures = errors.filter((error) => error !== undefined && error !== null)
  if (failures.length === 0) return undefined
  if (failures.some((error) => !(error instanceof DocumentsApiError && error.status === 403))) return 'load'
  return 'denied'
}
