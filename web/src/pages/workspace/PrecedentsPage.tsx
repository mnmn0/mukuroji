import { useMemo } from 'react'
import { useSearchParams } from 'react-router'
import { PRECEDENTS_QUESTION_PARAM } from '../../features/precedents/model/precedentsPath'
import { PrecedentSearchContainer } from '../../features/precedents/ui/PrecedentSearchContainer'
import { SearchModeTabs } from '../../search/ui/SearchModeTabs'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the `/precedents` route: closed Projects close to what the member is about to do (#865, ADR 0136).
 *
 * @returns The precedent search inside the shared Workspace shell.
 */
export function PrecedentsPage() {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const [searchParams, setSearchParams] = useSearchParams()
  const question = searchParams.get(PRECEDENTS_QUESTION_PARAM) ?? undefined
  return (
    <WorkspaceRouteContent>
      <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
        <SearchModeTabs active="precedents" t={t} {...(question ? { question } : {})} />
        <PrecedentSearchContainer
          accessToken={workspace.canLoadWorkspaceData ? workspace.accessToken : undefined}
          locale={workspace.locale}
          onAuthenticatedApiError={(error) => {
            const action = workspace.resolveSessionErrors([error])
            if (action) workspace.onSessionErrorAction(action)
          }}
          onQuestionSearched={(next) => {
            if (next !== question) setSearchParams({ [PRECEDENTS_QUESTION_PARAM]: next }, { replace: true })
          }}
          {...(question ? { initialQuestion: question } : {})}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
