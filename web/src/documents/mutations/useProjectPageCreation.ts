import { useRef, useState } from 'react'
import { readAccessTokenSubject } from '../../auth/session'
import { onSessionDraftsDiscarded } from '../../auth/sessionDrafts'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createDocument, type CreateDocumentInput } from '../api'

/**
 * Runners of page creates, by signed-in account. A create whose response was lost keeps its
 * idempotency context here until it is answered, so creating again after leaving the tab opens
 * that page instead of making another. Signing out drops them.
 */
const pageCreateRunners = new Map<string, MutationRequestRunner>()
onSessionDraftsDiscarded(() => pageCreateRunners.clear())

/**
 * Returns the page create runner of the account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account's runner, made on first use.
 */
function pageCreateRunnerFor(accessToken: string) {
  const account = readAccessTokenSubject(accessToken) ?? accessToken
  const existing = pageCreateRunners.get(account)
  if (existing) return existing
  const runner = createMutationRequestRunner()
  pageCreateRunners.set(account, runner)
  return runner
}

/**
 * Options for creating an empty page in one Project.
 */
export type UseProjectPageCreationOptions = {
  /** Workspace API token; omission makes every create a no-op. */
  accessToken?: string
  /** Opens the created page. Creation stays pending until it settles. */
  onCreated: (documentId: string) => Promise<unknown> | void
}

/**
 * Creates an empty page owned by a Project, as the documents tab does.
 *
 * A retry after a lost response reuses the same idempotency key, even after
 * leaving and coming back, because the context is kept per account and the
 * create body only changes with the Project and the title.
 *
 * @param options - API token and what to do with the created page.
 * @returns The create action, whether a create is pending, and whether the last one failed.
 */
export function useProjectPageCreation({ accessToken, onCreated }: UseProjectPageCreationOptions) {
  const pendingRef = useRef(false)
  const [isCreating, setIsCreating] = useState(false)
  const [failed, setFailed] = useState(false)

  /**
   * Creates an empty page in the Project and opens it.
   *
   * @param projectId - Project that owns the page.
   * @param title - Title of the new page.
   */
  const createPage = async (projectId: string, title: string): Promise<void> => {
    if (!accessToken || pendingRef.current) return
    pendingRef.current = true
    setIsCreating(true)
    setFailed(false)
    const input: CreateDocumentInput = {
      blocks: [],
      kind: 'page',
      scope: { projectId, type: 'project' },
      title,
    }
    try {
      const created = await pageCreateRunnerFor(accessToken).run(
        `project-documents:create:${projectId}`,
        JSON.stringify(input),
        (context) => createDocument(accessToken, input, context),
      )
      await onCreated(created.id)
    } catch {
      setFailed(true)
    } finally {
      pendingRef.current = false
      setIsCreating(false)
    }
  }

  return { createPage, failed, isCreating }
}
