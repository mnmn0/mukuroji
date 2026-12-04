import { useRef, useState } from 'react'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createDocument, type CreateDocumentInput } from '../api'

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
 * A retry after a lost response reuses the same idempotency key, because the
 * create body only changes with the Project and the title.
 *
 * @param options - API token and what to do with the created page.
 * @returns The create action, whether a create is pending, and whether the last one failed.
 */
export function useProjectPageCreation({ accessToken, onCreated }: UseProjectPageCreationOptions) {
  const [mutationRunner] = useState(createMutationRequestRunner)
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
      const created = await mutationRunner.run(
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
