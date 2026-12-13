import { useMemo } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import { PRECEDENTS_QUESTION_PARAM } from '../../features/precedents/model/precedentsPath'
import { PrecedentSearchContainer } from '../../features/precedents/ui/PrecedentSearchContainer'
import { SearchModeScreen } from '../../search/ui/SearchModeTabs'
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
  const question = searchParams.get(PRECEDENTS_QUESTION_PARAM)?.trim() ?? ''
  return (
    <WorkspaceRouteContent>
      <SearchModeScreen
        active="precedents"
        // Each navigation here, even back through the history or to the same question from the
        // command menu, starts over from the address with a fresh draft and search.
        key={location.key}
        question={question}
        t={t}
      >
        {({ draft, onDraftChange }) => (
          <PrecedentSearchContainer
            accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
            locale={workspace.locale}
            draft={draft}
            onDraftChange={onDraftChange}
            onAuthenticatedApiError={(error) => {
              const action = workspace.resolveSessionErrors([error])
              if (action) workspace.onSessionErrorAction(action)
            }}
            onSearch={(next) => setSearchParams({ [PRECEDENTS_QUESTION_PARAM]: next })}
            question={question}
          />
        )}
      </SearchModeScreen>
    </WorkspaceRouteContent>
  )
}
