import { queryAnalytics } from '../api'
import { createTeamScorecardQuery, type TeamScorecardPeriod } from '../model/teamScorecard'
import { useAnalyticsQuery } from './useAnalyticsQueries'

/**
 * Reads a Team's AI-driven development scorecard.
 *
 * The cache key leaves out the time and the loader reads the clock when it runs, so every refresh (a period
 * switch, a retry, focus revalidation) asks for the scorecard up to now.
 *
 * @param accessToken - Bearer token for the analytics API.
 * @param teamId - Team to measure, or undefined while the route has none.
 * @param period - Days up to today the scorecard covers.
 * @param timeZone - IANA time zone the days are counted in.
 * @param enabled - Whether the scorecard should load.
 * @returns The analytics query state of the scorecard snapshot.
 */
export function useTeamScorecard(
  accessToken: string | undefined,
  teamId: string | undefined,
  period: TeamScorecardPeriod,
  timeZone: string,
  enabled: boolean,
) {
  return useAnalyticsQuery(
    accessToken,
    teamId ? JSON.stringify({ scope: 'team-scorecard', teamId, period, timeZone }) : 'null',
    enabled && teamId !== undefined,
    (token) => teamId
      ? queryAnalytics(token, createTeamScorecardQuery(teamId, period, new Date(), timeZone))
      : Promise.reject(new Error('No Team')),
  )
}
