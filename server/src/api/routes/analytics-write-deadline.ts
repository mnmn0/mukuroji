/**
 * Milliseconds a request waits for its write to the S3 analytics store (ADR 0118), well under the
 * 20-second API function timeout. The SDK retries a request that times out, so only this deadline
 * bounds the whole write.
 */
export const ANALYTICS_WRITE_DEADLINE_MILLISECONDS = 4_000

/**
 * Waits for a best-effort analytics write at most {@link ANALYTICS_WRITE_DEADLINE_MILLISECONDS}.
 * Neither a failure nor a write that is still running at the deadline reaches the caller: both are
 * logged with the given context, and a late write is left to finish or fail on its own.
 *
 * @param write - Starts the write.
 * @param message - Log message naming what was not written.
 * @param context - Secret-free values logged with a failure.
 * @returns Resolves when the write settled or the deadline passed.
 */
export async function waitForAnalyticsWrite(
  write: () => Promise<void>,
  message: string,
  context: Readonly<Record<string, unknown>>,
): Promise<void> {
  const settled = (async (): Promise<'settled'> => {
    try {
      await write()
    } catch (error) {
      console.error(message, { ...context, error: error instanceof Error ? error.name : 'UnknownError' })
    }
    return 'settled'
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), ANALYTICS_WRITE_DEADLINE_MILLISECONDS)
  })
  try {
    if (await Promise.race([settled, deadline]) === 'timed-out') {
      console.error(message, { ...context, error: 'DeadlineExceeded', deadlineMilliseconds: ANALYTICS_WRITE_DEADLINE_MILLISECONDS })
    }
  } finally {
    clearTimeout(timer)
  }
}
