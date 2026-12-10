import type { MyRequestPage } from '@mukuroji/contracts'
import useSWR from 'swr'
import useSWRInfinite from 'swr/infinite'
import {
  getRequestForm,
  getRequestFormManagementScopes,
  getRequestForms,
} from '../api/forms'
import { getTriageFormSubmission } from '../api/submissions'
import { getMyRequest, getMyRequests } from '../api/myRequests'

const requestIntakeQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * 管理可能な Request form 一覧を取得します。
 *
 * @param accessToken - Request API の access token です。
 * @param enabled - Forms view を表示しているかどうかです。
 * @returns Request form 一覧の SWR state です。
 */
export function useRequestForms(accessToken?: string, enabled = true) {
  const key = accessToken && enabled
    ? ['request-forms', accessToken] as const
    : null

  return useSWR(
    key,
    ([, token]) => getRequestForms(token),
    requestIntakeQueryConfig,
  )
}

/**
 * Loads the form submission behind the selected Team intake entry.
 *
 * @param accessToken - Access token for the API.
 * @param teamId - Team that owns the intake entry.
 * @param entryId - Form-sourced intake entry, or undefined for other sources.
 * @param enabled - Whether the detail view is showing a fully visible form entry.
 * @returns SWR state for the submission.
 */
export function useTriageFormSubmission(
  accessToken: string | undefined,
  teamId: string | undefined,
  entryId: string | undefined,
  enabled = true,
) {
  const key = accessToken && teamId && entryId && enabled
    ? ['triage-form-submission', accessToken, teamId, entryId] as const
    : null

  return useSWR(
    key,
    ([, token, currentTeamId, currentEntryId]) =>
      getTriageFormSubmission(currentTeamId, currentEntryId, token),
    requestIntakeQueryConfig,
  )
}

/**
 * 編集対象の Request form を取得します。
 *
 * @param accessToken - Request API の access token です。
 * @param formId - 取得対象の form ID です。
 * @param enabled - Forms view を表示しているかどうかです。
 * @returns Request form 詳細の SWR state です。
 */
export function useRequestForm(
  accessToken: string | undefined,
  formId: string | undefined,
  enabled = true,
) {
  const key = accessToken && formId && formId !== 'new' && enabled
    ? ['request-form', accessToken, formId] as const
    : null

  return useSWR(
    key,
    ([, token, currentFormId]) => getRequestForm(currentFormId, token),
    requestIntakeQueryConfig,
  )
}

/**
 * Reads which request form scopes the caller can change (ADR 0087).
 *
 * @param accessToken - Request API access token.
 * @param enabled - Whether the caller may hold Team scopes; Workspace administrators skip it.
 * @returns The SWR state of the form management scopes.
 */
export function useRequestFormManagementScopes(accessToken?: string, enabled = true) {
  const key = accessToken && enabled
    ? ['request-form-management-scopes', accessToken] as const
    : null

  return useSWR(
    key,
    ([, token]) => getRequestFormManagementScopes(token),
    requestIntakeQueryConfig,
  )
}

/**
 * Loads the requests the signed-in member sent, newest first, page by page.
 *
 * @param accessToken - Workspace access token.
 * @param enabled - Whether the "My requests" page is shown.
 * @returns SWR Infinite state of the member's request pages.
 */
export function useMyRequests(accessToken?: string, enabled = true) {
  return useSWRInfinite(
    (pageIndex, previousPage: MyRequestPage | null) => {
      if (!accessToken || !enabled) return null
      if (pageIndex > 0 && !previousPage?.nextCursor) return null
      return ['my-requests', accessToken, pageIndex === 0 ? '' : previousPage?.nextCursor ?? ''] as const
    },
    ([, token, cursor]) => getMyRequests(token, { cursor: cursor || undefined, limit: 20 }),
    requestIntakeQueryConfig,
  )
}

/**
 * Loads one of the signed-in member's requests with its conversation.
 *
 * @param accessToken - Workspace access token.
 * @param requestId - Selected request ID.
 * @returns SWR state of the request detail.
 */
export function useMyRequest(accessToken: string | undefined, requestId: string | undefined) {
  return useSWR(
    accessToken && requestId ? ['my-request', accessToken, requestId] as const : null,
    ([, token, id]) => getMyRequest(token, id),
    requestIntakeQueryConfig,
  )
}
