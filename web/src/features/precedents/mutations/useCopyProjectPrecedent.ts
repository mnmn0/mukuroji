import type { CreateProjectFromPrecedentRequest, CreateProjectFromPrecedentResponse } from '@mukuroji/contracts'
import { useEffect, useRef, useState } from 'react'
import { createMutationRequestContext, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import { createProjectFromPrecedent, ProjectPrecedentApiError } from '../api/projectPrecedent'
import { readPrecedentCopyRefusal, type PrecedentCopyRefusal } from '../model/precedentCopyRefusal'
import { runPrecedentCopy } from './runPrecedentCopy'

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
  /** Why the server refused the last copy, when the same request cannot succeed. */
  refusal?: PrecedentCopyRefusal
  /** Creates the new Project from the request and opens it. */
  copy: (request: CreateProjectFromPrecedentRequest) => Promise<void>
}

/**
 * Creates a Project with the same steps as a past one, reloads the Project directory, and opens
 * the new Project. One submission keeps its idempotency key across retries, so a retry after a
 * lost response finishes the same Project instead of creating a second one. Mount it once per
 * past Project, for example in a screen keyed by Team and Project: a copy whose screen unmounted
 * finishes without opening the new Project or showing its result.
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
  const [refusal, setRefusal] = useState<PrecedentCopyRefusal>()
  const [pending, setPending] = useState<{ request: string, context: MutationRequestContext }>()
  // A copy keeps running after the screen is left; it then only finishes its writes and reload.
  // The page gives each past Project its own screen, so leaving this one also covers moving to
  // another past Project.
  const mounted = useRef(false)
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
    setRefusal(undefined)
    /** Tells whether the member is still on this screen for the past Project the copy was sent for. */
    const isCurrent = () => mounted.current
    const outcome = await runPrecedentCopy({
      send: () => createProjectFromPrecedent(accessToken, teamId, projectId, request, context),
      onProjectCreated,
      onOpen,
      isCurrent,
    })
    if (outcome.kind === 'failed') onError(outcome.error)
    // A screen that was left keeps no state of the copy.
    if (!isCurrent()) return
    setIsCopying(false)
    // Cleared only once the Project is open, so a retry after a failed reload replays the same copy.
    if (outcome.kind === 'opened') {
      setPending(undefined)
      return
    }
    if (outcome.kind !== 'failed') return
    const { error } = outcome
    // Only this conflict means the key can no longer finish its copy, so the next submission
    // starts a new one; any other failure keeps the key so a retry resumes the same Project.
    if (error instanceof ProjectPrecedentApiError && error.code === 'PrecedentCopyConflict') setPending(undefined)
    setHasError(true)
    setRefusal(error instanceof ProjectPrecedentApiError ? readPrecedentCopyRefusal(error.code) : undefined)
  }

  return { isCopying, hasError, ...(refusal ? { refusal } : {}), copy }
}
