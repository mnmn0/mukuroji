import { useRef, useState } from 'react'
import { readAccessTokenSubject } from '../../auth/session'
import { onSessionDraftsDiscarded } from '../../auth/sessionDrafts'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createDocument, DocumentsApiError, type CreateDocumentInput, type DocumentRecord } from '../api'

/**
 * Runners of page creates, by signed-in account. A create whose response was lost keeps its
 * idempotency context here until it is answered, so creating again after leaving the tab opens
 * that page instead of making another. Signing out drops them.
 */
const pageCreateRunners = new Map<string, MutationRequestRunner>()

/**
 * What a page create whose result is unknown sent, by account and Project. Sending it again
 * unchanged keeps its idempotency key even when the title would now differ, such as after the
 * language was changed. Signing out drops them.
 */
const uncertainPageCreates = new Map<string, CreateDocumentInput>()
onSessionDraftsDiscarded(() => {
  pageCreateRunners.clear()
  uncertainPageCreates.clear()
})

/**
 * Names the account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account subject, or the token when it has none.
 */
function accountOf(accessToken: string) {
  return readAccessTokenSubject(accessToken) ?? accessToken
}

/**
 * Returns the page create runner of the account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account's runner, made on first use.
 */
function pageCreateRunnerFor(accessToken: string) {
  const account = accountOf(accessToken)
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
  /** Shows and opens the created page. Creation stays pending until it settles. */
  onCreated: (document: DocumentRecord) => Promise<unknown> | void
}

/**
 * Creates an empty page owned by a Project, as the documents tab does.
 *
 * A retry after a lost response reuses the same idempotency key, even after
 * leaving and coming back or changing the language, because the context and
 * the body first sent are kept per account and Project until a create succeeds.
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
    const uncertainKey = JSON.stringify([accountOf(accessToken), projectId])
    const earlier = uncertainPageCreates.get(uncertainKey)
    const input: CreateDocumentInput = earlier ?? {
      blocks: [],
      kind: 'page',
      scope: { projectId, type: 'project' },
      title,
    }
    // Kept from before it is sent, so a run started while this one is still waiting, such as after
    // leaving the tab and changing the language, sends the same input under the same key.
    uncertainPageCreates.set(uncertainKey, input)
    try {
      const created = await pageCreateRunnerFor(accessToken).run(
        `project-documents:create:${projectId}`,
        JSON.stringify(input),
        (context) => createDocument(accessToken, input, context),
      ).catch((error: unknown) => {
        // Only a first attempt the API refused as a client error is known to have made nothing.
        // Once a create is in doubt, a later refusal does not settle it, so its input is kept.
        const refused = error instanceof DocumentsApiError && error.status >= 400 && error.status < 500
        if (refused && !earlier) uncertainPageCreates.delete(uncertainKey)
        throw error
      })
      uncertainPageCreates.delete(uncertainKey)
      await onCreated(created)
    } catch {
      setFailed(true)
    } finally {
      pendingRef.current = false
      setIsCreating(false)
    }
  }

  return { createPage, failed, isCreating }
}
