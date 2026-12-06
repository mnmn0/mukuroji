import useSWR from 'swr'
import { getAutomationManagementScopes } from '../api'

/**
 * Reads which Automation definition scopes the caller can change (ADR 0087).
 *
 * @param accessToken - Automation API access token; nothing is read while it is absent.
 * @returns The SWR state of the Workspace flag and the manageable Team identifiers.
 */
export function useAutomationManagementScopes(accessToken: string | undefined) {
  return useSWR(
    accessToken ? ['automation-management-scopes', accessToken] : null,
    ([, token]) => getAutomationManagementScopes(token),
  )
}
