import type { SlackChannelSummary, SlackChannelTarget, SlackIngestStatusResponse } from '@mukuroji/contracts'
import { useMemo, useRef, useState } from 'react'
import { createMutationRequestRunner, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import { getSlackIngestStatus, SlackIngestApiError, updateSlackChannelTarget, updateSlackIngestSettings } from '../api/slackIngest'
import { useSlackIngestStatus } from '../queries/useSlackIngestStatus'

/** Slack ingest status with the administrator's changes. */
export type SlackIngestChanges = {
  /** Status, or `undefined` while loading. */
  status?: SlackIngestStatusResponse
  /** Whether the status failed to load. */
  hasLoadError: boolean
  /** Whether the status shown is out of date because loading it again failed. */
  hasReloadError: boolean
  /** Whether the last change failed. */
  hasOperationError: boolean
  /** Key of the running change. */
  busyOperation?: string
  /** Loads the status again. */
  reload: () => void
  /** Saves the retention, resolving to whether it was saved and the status reloaded. */
  saveRetention: (retentionDays: number) => Promise<boolean>
  /** Maps or unmaps a channel, resolving to whether it was saved and the status reloaded. */
  setTarget: (channel: SlackChannelSummary, target: SlackChannelTarget | null) => Promise<boolean>
}

/**
 * Loads the status again and stores it in the query cache. SWR's bound `mutate()` resolves even
 * when revalidation fails, so the load runs here, where its failure can be seen.
 *
 * @param load - Status request.
 * @param store - Writes the loaded status to the cache without loading it again.
 * @param isLatest - Whether no later reload started; an older response is not stored over a
 * newer one. Defaults to always latest.
 * @returns The loaded status, or `undefined` when the load failed.
 */
export async function reloadSlackIngestStatus(
  load: () => Promise<SlackIngestStatusResponse>,
  store: (status: SlackIngestStatusResponse) => Promise<unknown>,
  isLatest: () => boolean = () => true,
): Promise<SlackIngestStatusResponse | undefined> {
  let status: SlackIngestStatusResponse
  try {
    status = await load()
  } catch {
    return undefined
  }
  if (isLatest()) await store(status)
  return status
}

/**
 * Returns whether a failed change may be sent again with the same idempotency key.
 *
 * @param error - Thrown error.
 * @returns Whether the request did not reach the server or failed transiently.
 */
function isRetryable(error: unknown): boolean {
  return error instanceof SlackIngestApiError && (error.status === 0 || error.status === 503)
}

/**
 * Reads the Slack ingest status and runs the administrator's changes, reloading the status after
 * each one.
 *
 * @param accessToken - Administrator access token.
 * @returns The status and the change actions.
 */
export function useSlackIngestChanges(accessToken: string): SlackIngestChanges {
  const { data, error, mutate } = useSlackIngestStatus(accessToken)
  const requestRunner = useMemo(() => createMutationRequestRunner(), [])
  const [busyOperation, setBusyOperation] = useState<string>()
  const [hasOperationError, setHasOperationError] = useState(false)
  const [reloadFailed, setReloadFailed] = useState(false)
  // A retention save whose outcome is unknown keeps its revision, so the retry sends the same
  // request with the same idempotency key even after the reload shows the saved revision. A save
  // that succeeded but could not reload is not sent again; the retry only reloads.
  const pendingRetention = useRef<{ retentionDays: number, revision: number, saved: boolean }>(undefined)
  // Reloads can overlap (a retry click during a save's reload), and only the latest one may
  // update the cache and the reload error.
  const reloadGeneration = useRef(0)

  /**
   * Loads the status again, keeping whether it failed for the panel.
   *
   * @returns The loaded status, or `undefined` when the load failed.
   */
  async function reloadStatus(): Promise<SlackIngestStatusResponse | undefined> {
    reloadGeneration.current += 1
    const generation = reloadGeneration.current
    const isLatest = () => generation === reloadGeneration.current
    const reloaded = await reloadSlackIngestStatus(
      () => getSlackIngestStatus(accessToken),
      (status) => mutate(status, { revalidate: false }),
      isLatest,
    )
    if (!isLatest()) return reloaded
    setReloadFailed(reloaded === undefined)
    // Once a reload shows the current retention, a saved change no longer needs a reload-only
    // retry: the next save is a new change against the revision now shown.
    if (reloaded && pendingRetention.current?.saved) pendingRetention.current = undefined
    return reloaded
  }

  /**
   * Runs one change, then reloads the status.
   *
   * @param operationKey - Logical change key.
   * @param fingerprint - Payload fingerprint.
   * @param request - API call.
   * @returns Whether the change was saved, whether its outcome is unknown, and whether the
   * status was loaded again.
   */
  async function run(
    operationKey: string,
    fingerprint: string,
    request: (context: MutationRequestContext) => Promise<void>,
  ): Promise<{ saved: boolean, unknown: boolean, reloaded: boolean }> {
    setBusyOperation(operationKey)
    setHasOperationError(false)
    let saved = true
    let unknown = false
    try {
      await requestRunner.run(operationKey, fingerprint, request, isRetryable)
    } catch (caught) {
      saved = false
      unknown = isRetryable(caught)
      setHasOperationError(true)
    }
    const reloaded = await reloadStatus().finally(() => setBusyOperation(undefined))
    return { saved, unknown, reloaded: reloaded !== undefined }
  }

  return {
    ...(data ? { status: data } : {}),
    hasLoadError: Boolean(error) && !data,
    hasReloadError: Boolean(data) && (reloadFailed || Boolean(error)),
    hasOperationError,
    ...(busyOperation ? { busyOperation } : {}),
    reload: () => void reloadStatus(),
    saveRetention: async (retentionDays) => {
      if (!data) return false
      const pending = pendingRetention.current?.retentionDays === retentionDays ? pendingRetention.current : undefined
      if (pending?.saved) {
        setBusyOperation('retention')
        const reloaded = await reloadStatus().finally(() => setBusyOperation(undefined))
        // Another administrator may have changed it since; then the draft stays to save again.
        return reloaded?.retentionDays === retentionDays
      }
      const revision = pending?.revision ?? data.settingsRevision
      const result = await run('retention', `${retentionDays}:${revision}`, async (context) => {
        await updateSlackIngestSettings(accessToken, retentionDays, revision, context)
      })
      const unresolved = result.unknown || (result.saved && !result.reloaded)
      pendingRetention.current = unresolved ? { retentionDays, revision, saved: result.saved } : undefined
      return result.saved && result.reloaded
    },
    setTarget: async (channel, target) => {
      const result = await run(`channel:${channel.channelId}`, JSON.stringify(target), async (context) => {
        await updateSlackChannelTarget(accessToken, channel.channelId, target, context)
      })
      return result.saved && result.reloaded
    },
  }
}
