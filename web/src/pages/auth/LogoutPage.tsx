import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { getAuthSession } from '../../auth/session'
import { signOutWithPushCleanup } from '../../notifications/mutations/usePushDevice'

/**
 * Signs the member out and returns to the login page.
 *
 * Workspace screens open this route instead of signing out in place, so the leave guard of the
 * current screen (an unsaved document, a draft form) runs before any sign-out side effect.
 *
 * @returns An empty busy page while the sign-out runs.
 */
export function LogoutPage() {
  const navigate = useNavigate()
  const startedRef = useRef(false)

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void signOutWithPushCleanup(getAuthSession()?.accessToken).then(() => {
      navigate('/', { replace: true })
    })
  }, [navigate])

  return <div aria-busy="true" className="min-h-svh" />
}
