import { useMemo } from 'react'
import { Navigate, useLocation, useParams, useSearchParams } from 'react-router'
import { PlanScreen } from '../pages/workspace/TeamTasksPage'
import {
  createProjectPlanWorkItemTarget,
  opensProjectPlanWorkItem,
  withProjectPlanTeam,
} from '../projects/model/projectPlanMode'
import { listProjectTeams, resolveProjectTabsTarget } from '../projects/model/projectTabs'
import { ProjectTeamChoice } from '../projects/ui/ProjectTeamChoice'
import { createTranslator } from '../shared/i18n/i18n'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project. A URL
 * that opens a Work Item or the create form goes on to the owning Team's page, where the Work
 * Item opens on its own page and the create form starts in this Project. When several Teams own
 * the Project and the URL names none, the Teams are offered to choose from.
 *
 * The plan writes the Team it shows into the URL as `teamId`, in place and beside the mounted
 * plan, so the URL alone says which Team's plan is open: a Project directory reload that adds a
 * second owner cannot change it, and a copied link opens the same plan.
 *
 * @returns The Project plan, the Teams to choose from, or the move to the Team's page.
 */
export function ProjectPlanRoute() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const queryTeamId = searchParams.get('teamId') || undefined
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  const teamId = target?.team.id ?? queryTeamId ?? ''
  if (teamId && opensProjectPlanWorkItem(location.search)) {
    return <Navigate replace to={createProjectPlanWorkItemTarget(location.search, projectId, teamId)} />
  }
  const owners = listProjectTeams(workspace.teams, projectId)
  if (!teamId && owners.length > 1) {
    return (
      <div className="px-[clamp(16px,3vw,32px)] py-4">
        {/* A Work Item or the create form the link asked for goes on with the chosen Team. */}
        <ProjectTeamChoice carriedSearch={location.search} options={owners} projectId={projectId} t={t} tab="plan" />
      </div>
    )
  }
  const namesTeam = queryTeamId !== undefined || teamId === ''
  return (
    <>
      {namesTeam ? null : (
        <Navigate
          replace
          to={{ pathname: location.pathname, search: withProjectPlanTeam(location.search, teamId), hash: location.hash }}
        />
      )}
      <PlanScreen projectId={projectId} teamId={teamId} />
    </>
  )
}
