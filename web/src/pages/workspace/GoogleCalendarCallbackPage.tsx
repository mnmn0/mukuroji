import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import {
  completeGoogleCalendarConnectionOnce,
  forgetGoogleCalendarCallback,
  takeGoogleCalendarCallback,
} from '../../features/calendar-time-off/mutations/completeGoogleCalendarConnection'
import { GoogleCalendarCallbackView } from '../../features/calendar-time-off/ui/GoogleCalendarCallbackView'
import { createTranslator } from '../../shared/i18n/i18n'
import { settingsPanelPath } from '../../workspace/model/settingsSections'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/** Settings panel the member returns to after connecting Google Calendar. */
const calendarSettingsPath = settingsPanelPath('calendar-integration')

/**
 * Renders the page Google returns to after the member approves reading their calendar.
 *
 * The API callback hands the state and code to this page in the URL fragment. Completing the
 * connection here, with the member's access token, lets the server require that the member who
 * started the connection is the one finishing it. The callback outlives this page's mount, so a
 * remount after the shared Workspace error view still finishes with the same result.
 *
 * @returns Connection progress or failure inside the shared Workspace shell.
 */
export function GoogleCalendarCallbackPage() {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const location = useLocation()
  const navigate = useNavigate()
  const [callback] = useState(() => takeGoogleCalendarCallback(location.hash))
  const [failed, setFailed] = useState(callback === undefined)
  const hasFragment = location.hash !== ''
  const accessToken = workspace.accessToken

  useEffect(() => {
    // Keep the authorization code out of browser history and router state once it has been read.
    if (hasFragment) {
      void navigate({ pathname: location.pathname, search: location.search }, { replace: true })
    }
  }, [hasFragment, location.pathname, location.search, navigate])

  useEffect(() => {
    if (!callback || !accessToken) return undefined
    let active = true
    completeGoogleCalendarConnectionOnce(accessToken, callback).then(
      () => {
        if (!active) return
        forgetGoogleCalendarCallback(callback)
        void navigate(calendarSettingsPath, { replace: true })
      },
      () => {
        if (active) setFailed(true)
      },
    )
    return () => {
      active = false
    }
  }, [accessToken, callback, navigate])

  return (
    <WorkspaceRouteContent>
      <GoogleCalendarCallbackView failed={failed} settingsPath={calendarSettingsPath} t={t} />
    </WorkspaceRouteContent>
  )
}
