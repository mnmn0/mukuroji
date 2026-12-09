import { useMemo, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import { PRECEDENTS_QUESTION_PARAM } from '../../features/precedents/model/precedentsPath'
import { PrecedentSearchContainer } from '../../features/precedents/ui/PrecedentSearchContainer'
import { SearchModeTabs } from '../../search/ui/SearchModeTabs'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the `/precedents` route: closed Projects close to what the member is about to do (#865, ADR 0136).
 *
 * The question lives in `?q=`, so each question searched here is a history entry that can be shared or reopened.
 *
 * @returns The precedent search inside the shared Workspace shell.
 */
export function PrecedentsPage() {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  // The question being edited, tied to the navigation it was typed in, so a new address starts over.
  const [draft, setDraft] = useState<{ locationKey: string, value: string }>()
  const question = searchParams.get(PRECEDENTS_QUESTION_PARAM)?.trim() ?? ''
  // The tabs carry what is in the question box, sent or not (#865).
  const tabQuestion = draft?.locationKey === location.key ? draft.value.trim() : question
  return (
    <WorkspaceRouteContent>
      <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
        <SearchModeTabs active="precedents" t={t} {...(tabQuestion ? { question: tabQuestion } : {})} />
        <PrecedentSearchContainer
          accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
          // Each navigation here, even back to the same question from the command menu,
          // starts with a fresh draft and search.
          key={location.key}
          locale={workspace.locale}
          onDraftChange={(value) => setDraft({ locationKey: location.key, value })}
          onAuthenticatedApiError={(error) => {
            const action = workspace.resolveSessionErrors([error])
            if (action) workspace.onSessionErrorAction(action)
          }}
          onSearch={(next) => setSearchParams({ [PRECEDENTS_QUESTION_PARAM]: next })}
          question={question}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
