/** Bounded fields of one worker log line. */
export type WorkerLogFields = Readonly<Record<string, string | number | boolean | undefined>>

/**
 * Writes one structured worker log line.
 *
 * @param level - `error` for something an operator should look at.
 * @param event - Stable event name such as `worker.schedule.finished`.
 * @param fields - Event fields, which must not hold record contents or secrets.
 */
export type WorkerLog = (level: 'info' | 'error', event: string, fields?: WorkerLogFields) => void

/**
 * Creates a logger that writes JSON lines naming the worker process.
 *
 * @param holder - Worker process name, as stored in its leases.
 * @returns The logger.
 */
export function createWorkerLog(holder: string): WorkerLog {
  return (level, event, fields = {}) => {
    const line = JSON.stringify({ time: new Date().toISOString(), level, event, holder, ...fields })
    if (level === 'error') console.error(line)
    else console.info(line)
  }
}

/**
 * Describes an error for logs and for the `error` columns.
 *
 * @param error - Thrown value.
 * @returns `Name: message` in at most 500 characters.
 */
export function describeWorkerError(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : typeof error).slice(0, 500)
}
