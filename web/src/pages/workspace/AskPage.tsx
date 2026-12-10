import { useMemo } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import { ASK_QUESTION_PARAM } from '../../features/ai-assistance/model/askPath'
import { AskWorkspaceContainer } from '../../features/ai-assistance/ui/AskWorkspaceContainer'
import { SearchModeScreen } from '../../search/ui/SearchModeTabs'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the `/ask` route: the current state of work, answered only from what the member can read (#829, #865).
 *
 * The question lives in `?q=`, so a question typed in the search menu opens here already looked up,
 * and each question asked here is a history entry that can be shared or reopened.
 *
 * @returns The question screen inside the shared Workspace shell.
 */
export function AskPage() {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const question = searchParams.get(ASK_QUESTION_PARAM)?.trim() ?? ''
  return (
    <WorkspaceRouteContent>
      <SearchModeScreen
        active="status"
        // Each navigation here, even back through the history or to the same question from the
        // command menu, starts over from the address with a fresh draft and search.
        key={location.key}
        question={question}
        t={t}
      >
        {({ draft, onDraftChange }) => (
          <AskWorkspaceContainer
            accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
            answerEnabled={workspace.isAiAssistanceTaskEnabled?.('ask') ?? false}
            locale={workspace.locale}
            onAsk={(next) => setSearchParams({ [ASK_QUESTION_PARAM]: next })}
            draft={draft}
            onDraftChange={onDraftChange}
            onAuthenticatedApiError={(error) => {
              const action = workspace.resolveSessionErrors([error])
              if (action) workspace.onSessionErrorAction(action)
            }}
            question={question}
          />
        )}
      </SearchModeScreen>
    </WorkspaceRouteContent>
  )
}
