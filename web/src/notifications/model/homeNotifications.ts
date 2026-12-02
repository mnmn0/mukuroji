/** Number of unread notifications Home shows before "show more". */
export const collapsedNotificationCount = 3

/**
 * Where focus goes after "show more" removes its own button: the first notification that was hidden,
 * the button that loads the next page when no new row appeared, or nowhere yet while that page loads.
 * With no page left and no new row, focus stays in the list on its last row.
 *
 * @param shownCount - Number of notification rows now shown.
 * @param hasMore - Whether another page can still be loaded.
 * @param isLoadingMore - Whether the next page is being loaded.
 * @returns The row index to focus, `'load-more'` for the next-page button, or `'wait'` to try again after the next render.
 */
export function resolveExpandedNotificationFocus(
  shownCount: number,
  hasMore: boolean,
  isLoadingMore: boolean,
): number | 'load-more' | 'wait' {
  if (shownCount > collapsedNotificationCount) return collapsedNotificationCount
  if (isLoadingMore) return 'wait'
  if (hasMore) return 'load-more'
  return shownCount > 0 ? shownCount - 1 : 'wait'
}
