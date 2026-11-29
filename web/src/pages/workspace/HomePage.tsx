import type { CanonicalWorkItem, FocusItem } from '@mukuroji/contracts'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { createHomeQueue } from '../../features/focus-queue/model/homeQueue'
import { resolveFocusSnoozeUntil } from '../../features/focus-queue/model/focusQueue'
import { useFocusQueueActions } from '../../features/focus-queue/mutations/useFocusQueueActions'
import { useFocusQueue } from '../../features/focus-queue/queries/useFocusQueue'
import { HomeQueue } from '../../features/focus-queue/ui/HomeQueue'
import { createHomeAgentRuns } from '../../features/factory-board/model/homeAgentRuns'
import { useHomeAgentRunBoards } from '../../features/factory-board/queries/useHomeAgentRuns'
import { HomeAgentRuns } from '../../features/factory-board/ui/HomeAgentRuns'
import { createTeamIssuesPath } from '../../shared/routing/paths'
import { useNotificationInbox } from '../../notifications/mutations/useNotifications'
import { HomeNotifications } from '../../notifications/ui/HomeNotifications'
import { usePullRequestInboxQuery } from '../../features/github-reviews/queries/useGitHubReviewsQueries'
import { createTranslator } from '../../shared/i18n/i18n'
import { resolveWorkItemTypeWorkflow } from '../../work-items/model/workItemDisplay'
import { useTeamWorkItemConfigurations } from '../../work-items/queries/useWorkItemConfigurations'
import { WorkspaceConfigurationLoadNotice } from '../../workspace/ui/WorkspaceDataNotices'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders Home: the member's work in one column, with what others wait on first.
 *
 * @returns Home content rendered inside the shared Workspace shell.
 */
export function HomePage() {
  const workspace = useWorkspaceRouteContext()
  const navigate = useNavigate()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const focusQuery = useFocusQueue(workspace.accessToken, workspace.canLoadWorkspaceData)
  const toReview = usePullRequestInboxQuery(
    workspace.canLoadWorkspaceData ? workspace.accessToken : undefined,
    'to-review',
  )
  const created = usePullRequestInboxQuery(
    workspace.canLoadWorkspaceData ? workspace.accessToken : undefined,
    'created',
  )
  const notifications = useNotificationInbox(workspace.accessToken, workspace.canLoadWorkspaceData, {
    initialFilter: 'unread',
  })
  const teamIds = useMemo(
    () => Array.from(new Set(
      focusQuery.data?.sections.flatMap((group) => group.items.map((item) => item.workItem.teamId)) ?? [],
    )).sort(),
    [focusQuery.data],
  )
  const agentBoards = useHomeAgentRunBoards(
    workspace.accessToken,
    teamIds,
    workspace.canLoadWorkspaceData && workspace.softwareFactoryEnabled,
  )
  const agentRuns = useMemo(
    () => createHomeAgentRuns(agentBoards.data?.boards ?? [], workspace.userIdentityAliases),
    [agentBoards.data, workspace.userIdentityAliases],
  )
  const agentBoardsReadAt = agentBoards.data?.boards[0]?.board.generatedAt
  const configurationQuery = useTeamWorkItemConfigurations(
    workspace.accessToken,
    'focus',
    teamIds,
    workspace.canLoadWorkspaceData,
  )
  const configurationsByTeam = configurationQuery.data?.configurationsByTeam
  const mutations = useFocusQueueActions({
    accessToken: workspace.accessToken,
    configurationsByTeam,
    guardAuthenticatedRequest: workspace.guardEnterpriseSession,
    mutateFocusQueue: focusQuery.mutate,
    t,
  })

  /** Finds the completed status of a Focus item's workflow, when its Team configuration is loaded. */
  const resolveCompletedStatusId = (item: FocusItem) =>
    resolveWorkItemTypeWorkflow(
      configurationsByTeam?.[item.workItem.teamId]?.configuration,
      item.workItem.workItemTypeId,
    )?.statuses.find((status) => status.category === 'completed')?.id

  const queue = createHomeQueue(
    focusQuery.data,
    {
      ...(toReview.data?.configured ? { toReview: toReview.data.items } : {}),
      ...(created.data?.configured ? { created: created.data.items } : {}),
      ...(toReview.data?.githubLogin ? { githubLogin: toReview.data.githubLogin } : {}),
    },
    (item) => resolveCompletedStatusId(item) !== undefined,
  )
  const teamsById = useMemo(
    () => new Map(workspace.teams.map((team) => [team.id, team])),
    [workspace.teams],
  )

  /** Describes where a Work Item belongs, as "Team · Project". */
  const describeWorkItem = (workItem: CanonicalWorkItem) => {
    const team = teamsById.get(workItem.teamId)
    const project = workItem.assignedProjectId
      ? team?.projects.find((candidate) => candidate.id === workItem.assignedProjectId)
      : undefined
    return [team?.name, project?.name].filter(Boolean).join(' · ') || undefined
  }

  const configurationResult = configurationQuery.data
  const failedConfigurationTeamCount = configurationQuery.error
    ? Math.max(teamIds.length, configurationResult?.failedTeamIds.length ?? 0)
    : configurationResult?.failedTeamIds.length ?? 0

  return (
    <WorkspaceRouteContent
      sessionErrors={[
        focusQuery.error,
        configurationQuery.error,
        ...(configurationResult?.errors ?? []),
        ...(notifications.sessionErrors ?? []),
        agentBoards.data?.error,
        toReview.error,
        created.error,
      ]}
    >
      <div className="grid gap-4 px-[clamp(16px,3vw,32px)] py-4">
        <WorkspaceConfigurationLoadNotice
          failedTeamCount={failedConfigurationTeamCount}
          onRetry={() => void configurationQuery.mutate()}
          t={t}
          testId="home-configuration-error"
        />
        {toReview.error || created.error ? (
          <div
            className="mx-auto flex w-full max-w-[880px] flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]"
            data-testid="home-pull-requests-error"
            role="alert"
          >
            <span>{t('githubReviews.loadError')}</span>
            <button
              className="min-h-[44px] px-3 font-semibold"
              onClick={() => {
                if (toReview.error) void toReview.mutate()
                if (created.error) void created.mutate()
              }}
              type="button"
            >
              {t('githubReviews.retry')}
            </button>
          </div>
        ) : null}
        {toReview.data?.incomplete || created.data?.incomplete ? (
          <p
            className="mx-auto w-full max-w-[880px] rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-4 py-2 text-app-meta text-[var(--workbench-muted)]"
            data-testid="home-pull-requests-incomplete"
            role="status"
          >
            {t('githubReviews.incomplete')}
          </p>
        ) : null}
        <HomeQueue
          afterMine={(
            <HomeAgentRuns
              hasLoadError={Boolean(agentBoards.error) || (agentBoards.data?.failedTeamIds.length ?? 0) > 0}
              incomplete={agentBoards.data?.incomplete === true}
              now={agentBoardsReadAt ? new Date(agentBoardsReadAt) : new Date()}
              onOpenRun={(run) => navigate(createTeamIssuesPath(run.teamId, run.workItem.id))}
              onRetry={() => void agentBoards.mutate()}
              runs={agentRuns}
              t={t}
            />
          )}
          describeWorkItem={describeWorkItem}
          footer={(
            <HomeNotifications
              controller={notifications}
              locale={workspace.locale}
              onOpenPath={(path) => navigate(path)}
              t={t}
            />
          )}
          hasError={Boolean(focusQuery.error)}
          isActionPending={mutations.isPending}
          isLoading={focusQuery.isLoading}
          locale={workspace.locale}
          mutationError={mutations.error}
          onComplete={async (item) => {
            const completedStatusId = resolveCompletedStatusId(item)
            if (completedStatusId) await mutations.complete(item, completedStatusId)
          }}
          onDismissMutationError={mutations.clearError}
          onDismissSnoozeFeedback={mutations.dismissSnoozeFeedback}
          onOpenItem={(item) => workspace.onOpenTask(item.workItem)}
          onOpenPath={(path) => navigate(path)}
          onRetry={() => void focusQuery.mutate()}
          onSnooze={mutations.updateSnooze}
          onUndoSnooze={mutations.undoSnooze}
          onUpdatePolicy={mutations.updatePolicy}
          policyError={mutations.policyError}
          queue={queue}
          resolveLaterUntil={() => resolveFocusSnoozeUntil('tomorrow', new Date())}
          snoozeFeedback={mutations.snoozeFeedback}
          t={t}
          {...(focusQuery.data ? { response: focusQuery.data } : {})}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
