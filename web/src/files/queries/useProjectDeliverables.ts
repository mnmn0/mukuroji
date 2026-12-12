import type {
  ProjectDeliverable,
  ProjectDeliverableApprovalFilter,
  ProjectDeliverableKindFilter,
  ProjectDeliverablePage,
} from '@mukuroji/contracts'
import { useCallback, useState } from 'react'
import useSWRInfinite from 'swr/infinite'
import { getProjectDeliverables } from '../api/deliverables'

/**
 * Filters of the Project deliverables list.
 */
export type ProjectDeliverableFilters = {
  /**
   * Approval state filter.
   */
  approval: ProjectDeliverableApprovalFilter
  /**
   * Deliverable kind filter.
   */
  kind: ProjectDeliverableKindFilter
  /**
   * Whether only files with unresolved annotations are listed.
   */
  unresolvedOnly: boolean
}

/**
 * Deliverables list state and actions for one Project.
 */
export type ProjectDeliverablesController = {
  /**
   * Deliverables of every loaded page.
   */
  deliverables: ProjectDeliverable[]
  /**
   * Current filters.
   */
  filters: ProjectDeliverableFilters
  /**
   * Replaces the filters and reloads from the first page.
   */
  setFilters: (filters: ProjectDeliverableFilters) => void
  /**
   * Whether the list has a Team and Project to read. Without one, nothing is read and the list
   * asks for a Team instead of showing an empty result.
   */
  isScoped: boolean
  /**
   * Whether the first page is loading.
   */
  isLoading: boolean
  /**
   * Whether a further page is loading.
   */
  isLoadingMore: boolean
  /**
   * Whether loading failed.
   */
  hasError: boolean
  /**
   * Raw failure of the last read, so the shell can send an expired Enterprise session to sign-in.
   */
  loadError?: unknown
  /**
   * Whether more Work Items remain to be read.
   */
  hasMore: boolean
  /**
   * Whether the server left pinned Document versions out of the first page because a read bound
   * stopped it. The list shows a note instead of presenting the result as complete.
   */
  hasTruncatedPinnedVersions: boolean
  /**
   * Whether a loaded page reported a Work Item whose older run reports were left unread before
   * the pull request limit was reached, so some of its pull requests may be missing.
   */
  hasTruncatedPullRequests: boolean
  /**
   * Whether the server could not check the approval of some pinned versions on the first page
   * because a read bound stopped it, so their state may be wrong.
   */
  hasTruncatedPinnedVersionApprovals: boolean
  /**
   * Loads the next page.
   */
  loadMore: () => void
  /**
   * Reloads every loaded page.
   */
  refresh: () => Promise<void>
  /**
   * Reads every page with the current filters, for an export.
   */
  loadAll: () => Promise<ProjectDeliverableExport>
}

/**
 * Every deliverable an export read, and whether a server read bound left some out.
 */
export type ProjectDeliverableExport = {
  /** Every matching deliverable, page by page. */
  deliverables: ProjectDeliverable[]
  /** Whether any page reported that pinned versions, their approvals, or pull requests were cut off. */
  isIncomplete: boolean
}

/**
 * Reads every page of a Project's deliverables.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose deliverables are listed.
 * @param accessToken - Files API access token.
 * @param filters - Filters of the list.
 * @returns Every matching deliverable, page by page, and whether a read bound cut any page short.
 * @throws Error when the server returns a cursor it already returned, which would loop forever.
 */
export async function loadAllProjectDeliverables(
  teamId: string,
  projectId: string,
  accessToken: string,
  filters: ProjectDeliverableFilters,
): Promise<ProjectDeliverableExport> {
  const deliverables: ProjectDeliverable[] = []
  let isIncomplete = false
  // A healthy continuation is read to its end however long it is; only a cursor that comes back
  // a second time is a loop, and it fails the export instead of writing a partial CSV.
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const result = await getProjectDeliverables(teamId, projectId, accessToken, {
      ...filters,
      ...(cursor ? { cursor } : {}),
    })
    deliverables.push(...result.deliverables)
    if (
      result.pinnedVersionsTruncated === true
      || result.pinnedVersionApprovalsTruncated === true
      || result.pullRequestsTruncated === true
    ) {
      isIncomplete = true
    }
    if (!result.nextCursor) return { deliverables, isIncomplete }
    if (seenCursors.has(result.nextCursor)) {
      throw new Error('Project deliverables returned a repeated cursor.')
    }
    seenCursors.add(result.nextCursor)
    cursor = result.nextCursor
  }
}

/**
 * Number of deliverables lists mounted so far, used to key each visit's pages apart.
 */
let deliverablesVisits = 0

/**
 * Returns a key part unique to one mount of the deliverables list.
 *
 * @returns The visit number.
 */
function nextDeliverablesVisit(): number {
  deliverablesVisits += 1
  return deliverablesVisits
}

/**
 * Reads a Project's deliverables page by page with the filters the list shows.
 *
 * @param accessToken - Files API access token.
 * @param scope - Project to list; the query is idle without it.
 * @returns The deliverables list controller.
 */
export function useProjectDeliverables(
  accessToken: string | undefined,
  scope: { teamId: string; projectId: string } | undefined,
): ProjectDeliverablesController {
  const [filters, setFilters] = useState<ProjectDeliverableFilters>({
    approval: 'all',
    kind: 'all',
    unresolvedOnly: false,
  })
  // revalidateFirstPage is off, so pages cached by an earlier visit would stay as they were and
  // hide attachments and approvals changed on the plan tab. Each mount reads under its own key.
  const [visit] = useState(nextDeliverablesVisit)
  const query = useSWRInfinite(
    (pageIndex, previousPage: ProjectDeliverablePage | null) => {
      if (!accessToken || !scope) return null
      if (pageIndex > 0 && !previousPage?.nextCursor) return null
      return [
        'project-deliverables',
        visit,
        accessToken,
        scope.teamId,
        scope.projectId,
        filters.approval,
        filters.kind,
        filters.unresolvedOnly,
        pageIndex === 0 ? '' : previousPage?.nextCursor ?? '',
      ] as const
    },
    ([, , token, teamId, projectId, approval, kind, unresolvedOnly, cursor]) => getProjectDeliverables(
      teamId,
      projectId,
      token,
      { approval, kind, unresolvedOnly, ...(cursor ? { cursor } : {}) },
    ),
    { dedupingInterval: 5_000, revalidateFirstPage: false, shouldRetryOnError: false },
  )
  const pages = query.data
  const lastPage = pages?.at(-1)
  const { mutate, setSize } = query
  const refresh = useCallback(async () => {
    await mutate()
  }, [mutate])
  const loadMore = useCallback(() => {
    void setSize((size) => size + 1)
  }, [setSize])
  const loadAll = useCallback(async () => {
    if (!accessToken || !scope) return { deliverables: [], isIncomplete: false }
    return await loadAllProjectDeliverables(scope.teamId, scope.projectId, accessToken, filters)
  }, [accessToken, filters, scope])

  return {
    deliverables: pages?.flatMap((page) => page.deliverables) ?? [],
    filters,
    setFilters,
    isScoped: scope !== undefined,
    isLoading: Boolean(accessToken && scope) && query.isLoading,
    isLoadingMore: query.isValidating && pages !== undefined && query.size > pages.length,
    hasError: query.error !== undefined,
    ...(query.error === undefined ? {} : { loadError: query.error }),
    hasMore: Boolean(lastPage?.nextCursor),
    // Pinned versions are read on the first page alone, so only that page can report the bound.
    hasTruncatedPinnedVersions: pages?.[0]?.pinnedVersionsTruncated === true,
    hasTruncatedPinnedVersionApprovals: pages?.[0]?.pinnedVersionApprovalsTruncated === true,
    hasTruncatedPullRequests: pages?.some((page) => page.pullRequestsTruncated === true) === true,
    loadMore,
    refresh,
    loadAll,
  }
}
