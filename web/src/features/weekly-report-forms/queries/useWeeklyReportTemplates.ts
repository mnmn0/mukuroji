import useSWR from 'swr'
import { listWeeklyReportTemplates } from '../api/weeklyReportTemplates'
import { weeklyReportFormQueryConfig } from './useProjectWeeklyReportForm'

/**
 * Loads the Workspace's weekly report templates, which a manager copies and an administrator
 * publishes.
 *
 * @param accessToken - Bearer token, or `undefined` while signed out.
 * @param enabled - Whether the query may run.
 * @returns The SWR state of the template list.
 */
export function useWeeklyReportTemplates(accessToken: string | undefined, enabled = true) {
  const key = accessToken && enabled ? ['weekly-report-templates', accessToken] as const : null
  return useSWR(key, ([, token]) => listWeeklyReportTemplates(token), weeklyReportFormQueryConfig)
}
