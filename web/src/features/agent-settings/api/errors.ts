/**
 * Failure of a Team Agent settings request, carrying the HTTP status and the server's stable code.
 */
export class AgentSettingsApiError extends Error {
  /** HTTP status of the response; `502` when the response body could not be trusted. */
  readonly status: number

  /** Stable error code the server returned, such as `conflict` or `validation_failed`. */
  readonly code?: string

  /**
   * Creates a classified Agent settings API error.
   *
   * @param status - HTTP response status.
   * @param message - Message safe to show the operator.
   * @param code - Stable server error code, if any.
   */
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'AgentSettingsApiError'
    this.status = status
    this.code = code
  }
}

/** Server codes of a `404` that names the Work Item's Team or Project, archived or gone, as the missing part. */
const archivedScopeCodes: ReadonlySet<string> = new Set(['ProjectNotFound', 'TeamNotFound'])

/**
 * Tells whether a request failed because the Work Item's Team or Project is archived or gone. Repeating
 * it fails the same way until that Team or Project is restored; every other `404` means the Work Item
 * itself is gone or no longer visible.
 *
 * Once the directory shows an archived Project, though, only a caller who sees every Project can still
 * reach its Work Items, and anyone else gets the `404` of a Work Item they cannot see. After a save was
 * refused for the archive, that `404` is the same archive.
 *
 * @param error - Failure of a request about one Work Item.
 * @param refusedForArchive - Whether the latest save was refused because the Team or Project is archived.
 * @returns Whether an archived Team or Project caused the failure.
 */
export function isArchivedScopeError(error: unknown, refusedForArchive: boolean): boolean {
  return error instanceof AgentSettingsApiError && error.status === 404 &&
    (refusedForArchive || archivedScopeCodes.has(error.code ?? ''))
}
