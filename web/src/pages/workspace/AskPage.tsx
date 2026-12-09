import { useMemo, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router'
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
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  // The question being edited, tied to the navigation it was typed in, so a new address starts over.
  const [draft, setDraft] = useState<{ locationKey: string, value: string }>()
  const question = searchParams.get(ASK_QUESTION_PARAM)?.trim() ?? ''
  // The tabs carry what is in the question box, sent or not (#865).
  const tabQuestion = draft?.locationKey === location.key ? draft.value.trim() : question
  return (
    <WorkspaceRouteContent>
      <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
        <SearchModeTabs active="status" t={t} {...(tabQuestion ? { question: tabQuestion } : {})} />
        <AskWorkspaceContainer
          accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
          answerEnabled={workspace.isAiAssistanceTaskEnabled?.('ask') ?? false}
          // Each navigation here, even back to the same question from the command menu,
          // starts with a fresh draft, lookup, and answer.
          key={location.key}
          locale={workspace.locale}
          onAsk={(next) => setSearchParams({ [ASK_QUESTION_PARAM]: next })}
          onDraftChange={(value) => setDraft({ locationKey: location.key, value })}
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
