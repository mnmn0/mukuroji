import { AskWorkspaceContainer } from '../../features/ai-assistance/ui/AskWorkspaceContainer'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the `/ask` route: questions answered only from what the member can read (#829).
 *
 * @returns The question screen inside the shared Workspace shell.
 */
export function AskPage() {
  const workspace = useWorkspaceRouteContext()
  return (
    <WorkspaceRouteContent>
      <div className="px-[clamp(20px,3vw,34px)] py-5">
        <AskWorkspaceContainer
          accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
          answerEnabled={workspace.isAiAssistanceTaskEnabled?.('ask') ?? false}
          locale={workspace.locale}
          onAuthenticatedApiError={(error) => {
            const action = workspace.resolveSessionErrors([error])
            if (action) workspace.onSessionErrorAction(action)
          }}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
