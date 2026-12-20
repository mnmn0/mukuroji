import { useState } from 'react'
import useSWR from 'swr'
import { getCurrentUser } from '../api/currentUser'
import { readAccessTokenSubject } from '../session'

const currentUserQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * 認証済みユーザーを取得します。
 *
 * @param accessToken - Current user API の access token です。
 * @param enabled - Query を実行できる認証状態かどうかです。
 * @param loader - Storybook やテストで差し替える取得関数です。
 * @returns Current user の SWR state と共有 key です。
 */
export function useCurrentUser(
  accessToken?: string,
  enabled = true,
  loader = getCurrentUser,
) {
  const key = accessToken && enabled
    ? ['current-user', accessToken] as const
    : null
  const query = useSWR(
    key,
    ([, token]) => loader(token),
    currentUserQueryConfig,
  )
  // A refreshed access token for the same account changes the key, which would empty the user
  // while it is read again and take down every page under the workspace with its state. The last
  // user of the same subject is kept until the new read answers.
  const subject = accessToken && enabled ? readAccessTokenSubject(accessToken) : undefined
  const [held, setHeld] = useState<HeldCurrentUser<Awaited<ReturnType<typeof loader>>>>()
  if (query.data && subject && (held?.data !== query.data || held.subject !== subject)) {
    setHeld({ data: query.data, subject })
  }
  const keepHeld = shouldKeepHeldCurrentUser({ data: query.data, error: query.error, heldSubject: held?.subject, subject })

  return {
    ...query,
    data: keepHeld ? held?.data : query.data,
    isLoading: keepHeld ? false : query.isLoading,
    key,
  }
}

/** The last current user read for one account, kept while a refreshed token reads it again. */
type HeldCurrentUser<TUser> = {
  /** Current user last read. */
  data: TUser
  /** Subject of the access token it was read with. */
  subject: string
}

/**
 * Tells whether the last user read for an account stands in while a new token for it is read.
 *
 * @param state - The current read's data and error, the held user's subject, and the token's subject.
 * @returns Whether the held user is shown.
 */
export function shouldKeepHeldCurrentUser(state: {
  /** Data of the current read. */
  data: unknown
  /** Error of the current read. */
  error: unknown
  /** Subject of the token the held user was read with. */
  heldSubject: string | undefined
  /** Subject of the current token. */
  subject: string | undefined
}): boolean {
  return state.data === undefined && state.error === undefined &&
    state.subject !== undefined && state.heldSubject === state.subject
}
