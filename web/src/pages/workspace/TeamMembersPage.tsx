import { useEffect, useMemo, useRef } from 'react'
import { Link, useParams } from 'react-router'
import type { ProjectDirectoryProject } from '../../projects/api'
import { useWorkspaceProjectMembers } from '../../projects/queries/useProjectMembers'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import { useWorkspaceCalendarSettings } from '../../workspace/queries/useWorkspaceCalendarSettings'
import {
  createTeamCapacityOverview,
  createTeamCapacityRange,
  checkSnapshotWeekStart,
  type CapacityDirectoryMember,
} from '../../workload/model/teamCapacity'
import { useTeamWorkload } from '../../workload/queries/useTeamWorkload'
import { useMoveWorkloadAssignment } from '../../workload/mutations/useMoveWorkloadAssignment'
import { TeamCapacityView } from '../../workload/ui/TeamCapacityView'
import { WorkloadPlanningControls } from '../../workload/ui/WorkloadPlanningControls'
import { useTeamReminderSettings } from '../../notifications/mutations/useTeamReminderSettings'
import { TeamReminderSettingsPanel } from '../../notifications/ui/TeamReminderSettingsPanel'
import { useSlackDestination } from '../../notifications/mutations/useSlackDestination'
import { SlackDestinationPanel } from '../../notifications/ui/SlackDestinationPanel'

const emptyTeamProjects: ProjectDirectoryProject[] = []

/**
 * Renders the Team member screen: six weeks of load, what changes it, and the roles that lack time.
 *
 * @returns Team member content rendered inside the shared Workspace shell.
 */
export function TeamMembersPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const activeTeam = workspace.teams.find((team) => team.id === params.teamId)
  const projects = activeTeam?.projects ?? emptyTeamProjects
  const canLoad = workspace.canLoadWorkspaceData && Boolean(activeTeam)
  const projectMembers = useWorkspaceProjectMembers(workspace.accessToken, activeTeam?.id, projects, canLoad)
  const calendar = useWorkspaceCalendarSettings(workspace.accessToken, canLoad)
  // The server buckets weeks by the Workspace week start, so the columns wait for it; a failed read shows a retry.
  const weekStartDay = calendar.settings?.weekStartDay
  const today = formatDeviceDate(new Date())
  const range = useMemo(
    () => weekStartDay === undefined ? undefined : createTeamCapacityRange(today, weekStartDay),
    [today, weekStartDay],
  )
  const workload = useTeamWorkload(workspace.accessToken, activeTeam?.id, range, canLoad)
  const directoryMembers = useMemo<CapacityDirectoryMember[]>(() => {
    const members = new Map<string, CapacityDirectoryMember>()
    for (const { member } of projectMembers.data?.members ?? []) {
      if (member.enabled !== false && !members.has(member.id)) members.set(member.id, { id: member.id, name: member.name ?? member.email })
    }
    return [...members.values()]
  }, [projectMembers.data?.members])
  // A snapshot bucketed on another week start than the columns would leave every week empty, so it is
  // not shown; the week start setting changed in between, so both reads are refreshed once per mismatch.
  const refreshedWeekStartKey = useRef<string | undefined>(undefined)
  const weekStartCheck = checkSnapshotWeekStart(workload.data?.weekStartDay, weekStartDay, refreshedWeekStartKey.current)
  const isStaleWeekStart = weekStartCheck.key !== undefined
  const weekStartError = weekStartCheck.failed && !workload.isValidating ? new Error('Workspace week start changed') : undefined
  const { retry: retryCalendar } = calendar
  const { mutate: refreshWorkload } = workload
  useEffect(() => {
    if (weekStartCheck.key === undefined) {
      refreshedWeekStartKey.current = undefined
      return
    }
    if (!weekStartCheck.refresh) return
    refreshedWeekStartKey.current = weekStartCheck.key
    retryCalendar()
    void refreshWorkload()
  }, [refreshWorkload, retryCalendar, weekStartCheck.key, weekStartCheck.refresh])
  const overview = useMemo(
    () => workload.data && !isStaleWeekStart ? createTeamCapacityOverview(workload.data, directoryMembers) : undefined,
    [directoryMembers, isStaleWeekStart, workload.data],
  )
  const assignmentMutation = useMoveWorkloadAssignment({
    accessToken: workspace.accessToken,
    refresh: async () => { await workload.mutate() },
    snapshot: workload.data,
    teamId: activeTeam?.id,
  })
  const slackChannelOwner = useMemo(() => activeTeam ? { teamId: activeTeam.id } : undefined, [activeTeam])
  const slackChannel = useSlackDestination(
    workspace.canLoadWorkspaceData ? workspace.accessToken : undefined,
    slackChannelOwner,
    workspace.locale,
  )
  const reminderSettings = useTeamReminderSettings(workspace.accessToken, activeTeam?.id, canLoad)

  return (
    <WorkspaceRouteContent
      sessionErrors={[
        projectMembers.error,
        ...(projectMembers.data?.errors ?? []),
        workload.error,
        ...reminderSettings.sessionErrors,
      ]}
    >
      <div className="grid gap-6 px-[clamp(16px,3vw,34px)] py-5">
        <TeamCapacityView
          canManage={workload.data?.viewer?.canManage !== false}
          directoryFailedCount={projectMembers.error ? projects.length : projectMembers.data?.failedProjectIds.length ?? 0}
          error={calendar.error ?? workload.error ?? weekStartError}
          isLoading={Boolean(workload.key && workload.isLoading) || (!range && !calendar.error) ||
            (isStaleWeekStart && !weekStartError)}
          isMutationPending={assignmentMutation.isPending}
          locale={workspace.locale}
          mutationError={assignmentMutation.error}
          overview={overview}
          redactedAssignmentCount={workload.data?.redactedAssignmentCount ?? 0}
          t={t}
          onChangeAssignmentStatus={assignmentMutation.setStatus}
          onMoveAssignment={assignmentMutation.move}
          onRetryDirectory={() => { void projectMembers.mutate() }}
          onRetry={() => {
            // A mismatch that stayed is read again by hand; the check stays a failure if it still does not match.
            if (weekStartError) {
              calendar.retry()
              void workload.mutate()
            } else if (calendar.error) calendar.retry()
            else void workload.mutate()
          }}
        />
        <Link
          className="mx-auto flex min-h-11 w-full max-w-[1120px] items-center text-app-body font-semibold text-[var(--workbench-primary-text)] underline"
          to="/workload"
        >
          {t('workload.crossTeam.link')}
        </Link>
        <details className="mx-auto w-full max-w-[1120px]" data-testid="team-capacity-edit">
          <summary className="flex min-h-11 cursor-pointer items-center text-app-body font-semibold text-[var(--workbench-text)]">
            {t('workload.team.edit')}
          </summary>
          <WorkloadPlanningControls
            accessToken={workspace.accessToken}
            members={directoryMembers}
            projects={projects.map((project) => ({ id: project.id, name: project.name }))}
            snapshot={workload.data}
            t={t}
            teamId={activeTeam?.id}
            onSaved={async () => { await workload.mutate() }}
          />
        </details>
        {activeTeam && !reminderSettings.isUnavailable
          ? <TeamReminderSettingsPanel controller={reminderSettings} t={t} />
          : null}
        {activeTeam ? <SlackDestinationPanel controller={slackChannel} key={activeTeam.id} kind="team" t={t} /> : null}
      </div>
    </WorkspaceRouteContent>
  )
}

/**
 * Formats the device's local date.
 *
 * @param date - Moment to format.
 * @returns Local `YYYY-MM-DD` date.
 */
function formatDeviceDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
