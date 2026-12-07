import { useMemo } from 'react'
import { createTranslator } from '../../shared/i18n/i18n'
import { HelpWorkspaceView } from '../../workspace/ui/HelpWorkspaceView'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import { useWorkspaceLastTeamId } from '../../workspace/ui/workspaceLastTeam'

/**
 * Renders the URL-specific Workspace help route.
 *
 * @returns Help content rendered inside the shared Workspace shell.
 */
export function HelpPage() {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const lastTeamId = useWorkspaceLastTeamId()
  // Team links open the Team the sidebar shows as selected, or the first Team before any is chosen.
  const teamId = workspace.teams.find((team) => team.id === lastTeamId)?.id ?? workspace.teams[0]?.id

  return (
    <WorkspaceRouteContent>
      <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
        <HelpWorkspaceView
          showCodingAgentGuide={workspace.softwareFactoryEnabled}
          t={t}
          teamId={teamId}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
