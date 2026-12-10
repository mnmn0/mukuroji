import useSWRInfinite from 'swr/infinite'
import type { DocumentRecord, DocumentSummary } from '../api'
import {
  getProjectDocumentsPage,
  type ProjectDocumentsPage,
} from './projectDocumentsLoader'

/**
 * Loads the active Documents in one Project scope, page by page. The pages already
 * loaded are read again each time a view using them mounts.
 *
 * @param accessToken - Workspace API token; omission disables the query.
 * @param projectId - Project whose Documents are listed; omission disables it.
 * @returns Documents read so far, whether the viewer may create one, loading and error state,
 *   and pagination and retry entry points.
 */
export function useProjectDocuments(
  accessToken: string | undefined,
  projectId: string | undefined,
) {
  const query = useSWRInfinite(
    (pageIndex, previousPage: ProjectDocumentsPage | null) => {
      if (!accessToken || !projectId) return null
      if (pageIndex > 0 && !previousPage?.nextCursor) return null
      return [
        'project-documents',
        accessToken,
        projectId,
        pageIndex === 0 ? '' : previousPage?.nextCursor ?? '',
      ] as const
    },
    ([, token, currentProjectId, cursor]) =>
      getProjectDocumentsPage(token, currentProjectId, cursor || undefined),
    // Read every loaded page again on mount, so a page created or changed elsewhere (such as
    // one made from the documents tab, whose editor is opened next) shows on coming back. No
    // deduplication window, so coming back right after a read still reads again.
    { dedupingInterval: 0, revalidateFirstPage: false, revalidateOnFocus: false, revalidateOnMount: true },
  )
  const pages = query.data
  const isEnabled = Boolean(accessToken && projectId)

  return {
    /** Whether the viewer may create a page in the Project, from the first page read. */
    canCreate: pages?.[0]?.canCreate === true,
    documents: pages?.flatMap((page) => page.documents) ?? [],
    error: query.error,
    hasMore: Boolean(pages?.at(-1)?.nextCursor),
    isLoading: isEnabled && query.isLoading,
    isLoadingMore: Boolean(
      query.isValidating && query.size > (pages?.length ?? 0),
    ),
    loadMore: () => query.setSize((current) => current + 1),
    refresh: () => query.mutate(),
    /**
     * Shows a page this viewer just created at the top of the list, before the list is read
     * again, so coming straight back from the new page already lists it.
     *
     * @param created - The created Document.
     * @returns A promise that settles once the cached list holds the Document.
     */
    addCreated: (created: DocumentRecord) => query.mutate((current) => {
      const document = toCreatedDocumentSummary(created)
      const [first, ...rest] = current ?? []
      if (!first) return current
      return [
        { ...first, documents: [document, ...first.documents.filter((entry) => entry.id !== document.id)] },
        ...rest.map((page) => ({ ...page, documents: page.documents.filter((entry) => entry.id !== document.id) })),
      ]
    }, { revalidate: false }),
  }
}

/**
 * Lists a Document just created as the tree lists it. A new Document has no children yet.
 *
 * @param document - The created Document.
 * @returns Its tree row.
 */
function toCreatedDocumentSummary(document: DocumentRecord): DocumentSummary {
  return {
    schemaVersion: document.schemaVersion,
    id: document.id,
    kind: document.kind,
    scope: document.scope,
    ...(document.parentId === undefined ? {} : { parentId: document.parentId }),
    title: document.title,
    position: document.position,
    revision: document.revision,
    favorite: document.favorite,
    ...(document.lastOpenedAt === undefined ? {} : { lastOpenedAt: document.lastOpenedAt }),
    ...(document.archivedAt === undefined ? {} : { archivedAt: document.archivedAt }),
    capabilities: document.capabilities,
    childCount: 0,
    createdByUserId: document.createdByUserId,
    updatedByUserId: document.updatedByUserId,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  }
}
