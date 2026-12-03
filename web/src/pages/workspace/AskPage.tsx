import { useMemo } from 'react'
import { useSearchParams } from 'react-router'
import { ASK_QUESTION_PARAM } from '../../features/ai-assistance/model/askPath'
import { AskWorkspaceContainer } from '../../features/ai-assistance/ui/AskWorkspaceContainer'
import { SearchModeTabs } from '../../search/ui/SearchModeTabs'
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
  const [searchParams, setSearchParams] = useSearchParams()
  const question = searchParams.get(ASK_QUESTION_PARAM)?.trim() ?? ''
  return (
    <WorkspaceRouteContent>
      <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
        <SearchModeTabs active="status" t={t} {...(question ? { question } : {})} />
        <AskWorkspaceContainer
          accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
          answerEnabled={workspace.isAiAssistanceTaskEnabled?.('ask') ?? false}
          // Another question, or none, starts with a fresh draft, lookup, and answer.
          key={question}
          locale={workspace.locale}
          onAsk={(next) => setSearchParams({ [ASK_QUESTION_PARAM]: next })}
          onAuthenticatedApiError={(error) => {
            const action = workspace.resolveSessionErrors([error])
            if (action) workspace.onSessionErrorAction(action)
          }}
          question={question}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
