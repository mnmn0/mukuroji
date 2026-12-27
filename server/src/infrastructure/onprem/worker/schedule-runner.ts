import type { PostgresDatabase, PostgresQueryable } from '../dynamodb-compat/postgres-store'
import { describeWorkerError, type WorkerLog } from './worker-log'
import type { WorkerLeases } from './worker-lease'
import { storeHandlerOutcome, withWorkTimeout } from './work-timeout'

/** One periodic job of the onprem worker. */
export interface WorkerSchedule {
  /** Stable job name, also its lease name and progress key. */
  readonly name: string
  /** Interval in whole minutes, counted from the Unix epoch like the AWS dispatcher. */
  readonly everyMinutes: number
  /** Longest time one run may take. */
  readonly timeoutMilliseconds: number
  /**
   * Runs the job, including its own retries.
   *
   * @param scheduledAt - Start of the interval this run is for.
   */
  readonly run: (scheduledAt: Date) => Promise<unknown>
}

/** Collaborators of the schedule runner. */
export interface ScheduleRunnerOptions {
  /** Database that stores when each job last ran. */
  readonly database: PostgresDatabase
  /** Leases of this process. */
  readonly leases: WorkerLeases
  /** Jobs to run. */
  readonly schedules: readonly WorkerSchedule[]
  /** Worker logger. */
  readonly log: WorkerLog
  /** Stops the process after a job that cannot be cancelled ran too long. */
  readonly onTimeout: (name: string) => void
}

/** SQL for the current minute since the Unix epoch by the database clock. */
const CURRENT_MINUTE = 'floor(extract(epoch from clock_timestamp()) / 60)::bigint::text'

/**
 * Runs periodic jobs so that each interval of a job runs in one worker process.
 *
 * A job is due when the current interval by the database clock is later than the last one recorded.
 * The interval is recorded only after the run, so a process that dies during a run leaves the job
 * due for the next lease holder. Intervals missed while no worker ran are not made up one by one:
 * the job runs once for the current interval.
 */
export class ScheduleRunner {
  /** Collaborators given at construction. */
  private readonly options: ScheduleRunnerOptions
  /** Runs of this process that have not settled, by job name. */
  private readonly running = new Map<string, Promise<void>>()

  /**
   * @param options - Collaborators and jobs.
   */
  constructor(options: ScheduleRunnerOptions) {
    this.options = options
  }

  /**
   * Starts every due job that this process is not already running, without waiting for them.
   *
   * @returns Resolves once the due jobs are started.
   */
  async tick(): Promise<void> {
    const rows = await this.options.database.query(
      `select ${CURRENT_MINUTE} as minute, name, slot::text as slot
       from (select 1) as clock left join mukuroji_worker_schedule_runs on true`,
      [],
    )
    const minute = Number(rows[0]?.minute)
    const lastSlots = new Map(rows.flatMap((row) => row.name === null ? [] : [[String(row.name), Number(row.slot)]]))
    for (const schedule of this.options.schedules) {
      if (this.running.has(schedule.name)) continue
      if (!isDue(schedule, minute, lastSlots.get(schedule.name))) continue
      const run = this.runDue(schedule)
        .catch((error: unknown) => {
          this.options.log('error', 'worker.schedule.unrecorded', { job: schedule.name, error: describeWorkerError(error) })
        })
        .finally(() => this.running.delete(schedule.name))
      this.running.set(schedule.name, run)
    }
  }

  /**
   * Waits for the runs that are in progress.
   *
   * @returns Resolves when none is left.
   */
  async drain(): Promise<void> {
    await Promise.all(this.running.values())
  }

  /**
   * Runs one job if this process gets its lease and it is still due.
   *
   * @param schedule - Job to run.
   */
  private async runDue(schedule: WorkerSchedule): Promise<void> {
    const { database, leases, log, onTimeout } = this.options
    await leases.runWithLease(`schedule:${schedule.name}`, async (lease) => {
      // Another process may have run the interval between the check in `tick` and this lease.
      const [row] = await database.query(
        `select ${CURRENT_MINUTE} as minute,
           (select slot::text from mukuroji_worker_schedule_runs where name = $1) as slot`,
        [schedule.name],
      )
      const minute = Number(row?.minute)
      if (!isDue(schedule, minute, row?.slot == null ? undefined : Number(row.slot))) return
      const slot = currentSlot(schedule, minute)
      const startedAt = performance.now()
      let failure: unknown
      try {
        await withWorkTimeout(schedule.timeoutMilliseconds, () => schedule.run(new Date(slot * 60_000)))
      } catch (error) {
        failure = error
      }
      const error = failure === undefined ? null : describeWorkerError(failure)
      await storeHandlerOutcome(failure, async () => {
        await lease.fenced((transaction) => recordRun(transaction, schedule.name, slot, error))
        log(error === null ? 'info' : 'error', 'worker.schedule.finished', {
          job: schedule.name,
          slot: new Date(slot * 60_000).toISOString(),
          durationMilliseconds: Math.round(performance.now() - startedAt),
          ...(error === null ? {} : { error }),
        })
      }, () => onTimeout(schedule.name))
    })
  }
}

/**
 * Returns the minute the current interval of a job started at.
 *
 * @param schedule - Job.
 * @param minute - Current minute since the Unix epoch.
 * @returns Minute since the Unix epoch.
 */
function currentSlot(schedule: WorkerSchedule, minute: number): number {
  return Math.floor(minute / schedule.everyMinutes) * schedule.everyMinutes
}

/**
 * Returns whether the current interval of a job has not run yet.
 *
 * @param schedule - Job.
 * @param minute - Current minute since the Unix epoch.
 * @param lastSlot - Interval that ran last, if any.
 * @returns Whether to run the job now.
 */
function isDue(schedule: WorkerSchedule, minute: number, lastSlot: number | undefined): boolean {
  return lastSlot === undefined || currentSlot(schedule, minute) > lastSlot
}

/**
 * Records the interval a job ran for.
 *
 * @param transaction - Fenced transaction.
 * @param name - Job name.
 * @param slot - Interval start in minutes since the Unix epoch.
 * @param error - Failure text, or null after success.
 */
async function recordRun(
  transaction: PostgresQueryable,
  name: string,
  slot: number,
  error: string | null,
): Promise<void> {
  await transaction.query(
    `insert into mukuroji_worker_schedule_runs (name, slot, finished_at, error)
     values ($1, $2::text::bigint, clock_timestamp(), $3)
     on conflict (name) do update set slot = excluded.slot, finished_at = excluded.finished_at, error = excluded.error`,
    [name, String(slot), error],
  )
}
