/**
 * Formats a moment as the calendar date the member sees on their own clock, in `YYYY-MM-DD`, so
 * a copy made just after local midnight starts today and not on the UTC date before it.
 *
 * @param date - Moment to format.
 * @returns The local calendar date.
 */
export function formatLocalIsoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}
