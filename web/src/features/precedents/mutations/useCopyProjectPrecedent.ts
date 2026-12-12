import type { CreateProjectFromPrecedentRequest, CreateProjectFromPrecedentResponse } from '@mukuroji/contracts'
import { useEffect, useRef, useState } from 'react'
import { createMutationRequestContext, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import { createProjectFromPrecedent, ProjectPrecedentApiError } from '../api/projectPrecedent'

/** Inputs of the precedent copy controller. */
export type UseCopyProjectPrecedentOptions = {
  /** Access token, or undefined while the session is not ready. */
  accessToken?: string
  /** Team that owns the past Project. */
  teamId?: string
  /** The past Project. */
  projectId?: string
  /** Reloads the shared Project directory, so the new Project can be opened right away. */
  onProjectCreated: () => Promise<void>
  /** Opens the new Project after the directory was reloaded. */
  onOpen: (created: CreateProjectFromPrecedentResponse) => Promise<void> | void
  /** Hands a failed request to the session guard. */
  onError: (error: unknown) => void
}

/** State and action of the precedent copy controller. */
export type CopyProjectPrecedentController = {
  /** Whether a copy is running. */
  isCopying: boolean
  /** Whether the last copy failed. */
  hasError: boolean
  /** Whether the server refused the last copy's input, so the same request cannot succeed. */
  isInvalidRequest: boolean
  /** Creates the new Project from the request and opens it. */
  copy: (request: CreateProjectFromPrecedentRequest) => Promise<void>
}

/**
 * Creates a Project with the same steps as a past one, reloads the Project directory, and opens
 * the new Project. One submission keeps its idempotency key across retries, so a retry after a
 * lost response finishes the same Project instead of creating a second one.
 *
 * @param options - Session, scope, and callbacks.
 * @returns The controller.
 */
export function useCopyProjectPrecedent({
  accessToken,
  onError,
  onOpen,
  onProjectCreated,
  projectId,
  teamId,
}: UseCopyProjectPrecedentOptions): CopyProjectPrecedentController {
  const [isCopying, setIsCopying] = useState(false)
  const [hasError, setHasError] = useState(false)
  const [isInvalidRequest, setIsInvalidRequest] = useState(false)
  const [pending, setPending] = useState<{ request: string, context: MutationRequestContext }>()
  // A copy keeps running after the screen is left; it then only finishes its writes and reload.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** Sends the request, reusing the key of an unfinished identical submission. */
  const copy = async (request: CreateProjectFromPrecedentRequest) => {
    if (!accessToken || !teamId || !projectId) return
    const key = JSON.stringify(request)
    const context = pending?.request === key ? pending.context : createMutationRequestContext()
    setPending({ request: key, context })
    setIsCopying(true)
    setHasError(false)
    setIsInvalidRequest(false)
    try {
      const created = await createProjectFromPrecedent(accessToken, teamId, projectId, request, context)
      await onProjectCreated()
      // Only a member still on this screen is taken to the new Project.
      if (mounted.current) await onOpen(created)
      // Cleared only once the Project is open, so a retry after a failed reload replays the same copy.
      setPending(undefined)
    } catch (error) {
      // Only this conflict means the key can no longer finish its copy, so the next submission
      // starts a new one; any other failure keeps the key so a retry resumes the same Project.
      if (error instanceof ProjectPrecedentApiError && error.code === 'PrecedentCopyConflict') setPending(undefined)
      onError(error)
      setHasError(true)
      setIsInvalidRequest(error instanceof ProjectPrecedentApiError && error.code === 'InvalidPrecedentCopy')
    } finally {
      setIsCopying(false)
    }
  }

  return { isCopying, hasError, isInvalidRequest, copy }
}
