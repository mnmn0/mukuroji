import { useEffect, useRef, useState } from 'react'
import type { IssueCollaborationController } from '../mutations/useIssueCollaboration'
import { createActivityAnchorId } from '../model/activityAnchor'
import {
  advanceDeepLinkTraversal,
  type DeepLinkTraversalState,
} from '../model/deepLinkTraversal'

/** State of a link to one activity event on the timeline. */
export type ActivityDeepLinkState = {
  /**
   * Whether the event was not found: either every page was read, or the automatic reading stopped at
   * its page limit while older pages remain.
   */
  exhausted: boolean
  /** Whether the search stopped because every page was read, rather than at the page limit. */
  allPagesRead: boolean
}

/**
 * Reads activity pages until the linked event is on screen, then scrolls to it.
 *
 * @param controller - Collaboration controller that owns activity pagination.
 * @param focusedActivityEventId - Activity event a link points at.
 * @returns Whether the event could not be found, and whether every page was read.
 */
export function useActivityDeepLink(
  controller: IssueCollaborationController,
  focusedActivityEventId: string | undefined,
): ActivityDeepLinkState {
  const focusActivity = controller.activity
  const focusHasMoreActivity = controller.hasMoreActivity
  // The timeline renders nothing until both comments and activity have loaded, so activity links wait for both.
  const focusIsActivityLoading = controller.isActivityLoading || controller.isLoading
  const focusIsLoadingMoreActivity = controller.isLoadingMoreActivity
  const focusLoadMoreActivity = controller.loadMoreActivity
  const handledFocusTargetRef = useRef<string | undefined>(undefined)
  const [deepLinkMissing, setDeepLinkMissing] = useState<'page-limit' | 'all-pages' | undefined>(undefined)
  const deepLinkTraversalRef = useRef<DeepLinkTraversalState>({
    requestedPages: 0,
  })

  useEffect(() => {
    if (!focusedActivityEventId) {
      handledFocusTargetRef.current = undefined
      deepLinkTraversalRef.current = { requestedPages: 0 }
      queueMicrotask(() => setDeepLinkMissing(undefined))
      return
    }
    // A record of an earlier target no longer applies once another target was linked in between.
    if (handledFocusTargetRef.current !== focusedActivityEventId) handledFocusTargetRef.current = undefined
    if (
      handledFocusTargetRef.current === focusedActivityEventId ||
      focusIsActivityLoading
    ) {
      return
    }
    const target = document.getElementById(
      createActivityAnchorId(focusedActivityEventId),
    )

    const traversal = advanceDeepLinkTraversal(
      deepLinkTraversalRef.current,
      focusedActivityEventId,
      !target && focusHasMoreActivity && !focusIsLoadingMoreActivity,
    )
    deepLinkTraversalRef.current = traversal.state

    if (traversal.shouldLoad) {
      void focusLoadMoreActivity()
      return
    }

    if (!target) {
      const allPagesRead = !focusHasMoreActivity && !focusIsLoadingMoreActivity
      const missing = traversal.exhausted ? 'page-limit' : allPagesRead ? 'all-pages' : undefined
      queueMicrotask(() => setDeepLinkMissing(missing))
      return
    }
    queueMicrotask(() => setDeepLinkMissing(undefined))
    const enclosingDetails = target.closest('details')
    if (enclosingDetails) enclosingDetails.open = true
    // The target is marked as handled only when the move runs, so a frame cancelled by a re-run
    // (React StrictMode runs effects twice in development) is scheduled again.
    const frameId = window.requestAnimationFrame(() => {
      handledFocusTargetRef.current = focusedActivityEventId
      target.focus({ preventScroll: true })
      target.scrollIntoView({ behavior: 'auto', block: 'center' })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [
    focusActivity,
    focusHasMoreActivity,
    focusIsActivityLoading,
    focusIsLoadingMoreActivity,
    focusLoadMoreActivity,
    focusedActivityEventId,
  ])

  return { exhausted: deepLinkMissing !== undefined, allPagesRead: deepLinkMissing === 'all-pages' }
}
