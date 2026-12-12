/**
 * Wraps an authenticated request so a rejection caused by the Enterprise session is reported to the
 * shared session handling; the rejection still reaches the caller.
 */
export type GuardEnterpriseSession = <Result>(request: Promise<Result>) => Promise<Result>

/**
 * Leaves the request as it is, for callers that have no shared session handling to report to.
 *
 * @param request - Authenticated request.
 * @returns The same request.
 */
export async function passThroughSession<Result>(request: Promise<Result>): Promise<Result> {
  return await request
}
