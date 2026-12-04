import useSWR from 'swr'
import { readProjectWeeklyReportForm } from '../api/projectWeeklyReportForms'

/** SWR options shared by the weekly report form queries; a failed read is retried from the screen. */
export const weeklyReportFormQueryConfig = { shouldRetryOnError: false, revalidateOnFocus: false } as const

/**
 * Loads the weekly report items of one Project.
 *
 * @param accessToken - Bearer token, or `undefined` while signed out.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @param enabled - Whether the query may run.
 * @returns The SWR state of the Project's items.
 */
export function useProjectWeeklyReportForm(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string | undefined,
  enabled = true,
) {
  const key = accessToken && teamId && projectId && enabled
    ? ['weekly-report-form', accessToken, teamId, projectId] as const
    : null
  return useSWR(
    key,
    ([, token, team, project]) => readProjectWeeklyReportForm(token, team, project),
    weeklyReportFormQueryConfig,
  )
}
