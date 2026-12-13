import { useMemo } from 'react'
import useSWR from 'swr'
import type { DocumentDetail, DocumentNode } from '@mukuroji/contracts'
import { getDocument } from '../api'
import {
  collectOpenActionItems,
  selectActionItemDocuments,
  type ProjectActionItem,
} from '../model/projectActionItems'

/**
 * Open action items of one Project and how completely they were read.
 */
export type ProjectActionItemsResult = {
  /** Unchecked checklist items, earliest deadline first. */
  items: ProjectActionItem[]
  /** Pages that could not be read, so their items are missing. */
  failedCount: number
  /** Pages left out by the read limit among the Documents read so far. */
  skippedCount: number
}

/**
 * Reads the open action items in a Project's recently updated pages.
 *
 * Each chosen page is read through the Document detail API, which applies the
 * viewer's permissions, so the list never shows an item the viewer could not
 * open. A page that fails to load is counted rather than failing the list.
 *
 * @param accessToken - Workspace API token; omission disables the query.
 * @param documents - Project Documents read so far, or undefined while they load.
 * @returns The action items, the read error, whether they are loading, and a reload. The
 *   skipped count follows the Documents read so far even when the chosen pages stay the same.
 */
export function useProjectActionItems(
  accessToken: string | undefined,
  documents: readonly DocumentNode[] | undefined,
) {
  const selection = documents ? selectActionItemDocuments(documents) : undefined
  // Revisions are part of the key so an edited page is read again.
  const documentKey = selection?.documents
    .map((document) => `${document.id}@${document.revision}`)
    .join('\n')
  const key = accessToken && selection
    ? ['project-action-items', accessToken, documentKey ?? ''] as const
    : null
  const query = useSWR(
    key,
    async ([, token]): Promise<Omit<ProjectActionItemsResult, 'skippedCount'>> => {
      const chosen = selection?.documents ?? []
      const results = await Promise.allSettled(
        chosen.map((document) => getDocument(token, document.id)),
      )
      const details: DocumentDetail[] = []
      let failedCount = 0
      for (const result of results) {
        if (result.status === 'fulfilled') details.push(result.value)
        else failedCount += 1
      }
      // Every page failing is a load failure the viewer can retry, not an
      // empty list.
      if (chosen.length > 0 && details.length === 0) {
        const failure = results.find((result) => result.status === 'rejected')
        throw failure?.reason instanceof Error
          ? failure.reason
          : new Error('Project action items could not be read.')
      }
      return {
        failedCount,
        items: collectOpenActionItems(details),
      }
    },
    { revalidateOnFocus: false, shouldRetryOnError: false },
  )
  // Loading more older pages leaves the chosen pages and the key unchanged, so the skipped count
  // comes from the current selection rather than from the last read.
  const skippedCount = selection?.skippedCount ?? 0
  const fetched = query.data
  const data = useMemo<ProjectActionItemsResult | undefined>(
    () => fetched && { ...fetched, skippedCount },
    [fetched, skippedCount],
  )
  return { data, error: query.error, isLoading: query.isLoading, mutate: query.mutate }
}
