import { useEffect, useRef, useState } from 'react'
import type { IssueCollaborationController } from '../mutations/useIssueCollaboration'
import { createActivityAnchorId } from '../model/activityAnchor'
import {
  advanceDeepLinkTraversal,
  type DeepLinkTraversalState,
} from '../model/deepLinkTraversal'

/** State of a link to one activity event on the timeline. */
export type ActivityDeepLinkState = {
  /** Whether every page was read and the event was not found. */
  exhausted: boolean
}

/**
 * Reads activity pages until the linked event is on screen, then scrolls to it.
 *
 * @param controller - Collaboration controller that owns activity pagination.
 * @param focusedActivityEventId - Activity event a link points at.
 * @returns Whether the event could not be found.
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
  const [deepLinkExhausted, setDeepLinkExhausted] = useState(false)
  const deepLinkTraversalRef = useRef<DeepLinkTraversalState>({
    requestedPages: 0,
  })

  useEffect(() => {
    if (!focusedActivityEventId) {
      handledFocusTargetRef.current = undefined
      deepLinkTraversalRef.current = { requestedPages: 0 }
      queueMicrotask(() => setDeepLinkExhausted(false))
      return
    }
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
      queueMicrotask(() => setDeepLinkExhausted(traversal.exhausted))
      return
    }
    queueMicrotask(() => setDeepLinkExhausted(false))
    handledFocusTargetRef.current = focusedActivityEventId
    const enclosingDetails = target.closest('details')
    if (enclosingDetails) enclosingDetails.open = true
    const frameId = window.requestAnimationFrame(() => {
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

  return { exhausted: deepLinkExhausted }
}
