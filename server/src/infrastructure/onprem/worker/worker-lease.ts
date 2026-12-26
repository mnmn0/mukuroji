import type { PostgresDatabase, PostgresQueryable } from '../dynamodb-compat/postgres-store'

/** Error raised when a write is attempted by a worker that no longer holds the lease. */
export class WorkerLeaseLostError extends Error {
  /**
   * @param leaseName - Name of the lost lease.
   */
  constructor(leaseName: string) {
    super(`The worker no longer holds the lease ${leaseName}.`)
    this.name = 'WorkerLeaseLostError'
  }
}

/** Timing and identity of one worker process's leases. */
export interface WorkerLeaseOptions {
  /** Name that identifies this process, unique per start. */
  readonly holder: string
  /** How long a lease lives without a renewal. */
  readonly ttlMilliseconds: number
  /**
   * Called once when a held lease is lost while its work may still run. The caller must stop the
   * process, because running handlers cannot be cancelled.
   *
   * @param leaseName - Name of the lost lease.
   */
  readonly onLost: (leaseName: string) => void
}

/** A lease held by this process while its work runs. */
export interface HeldWorkerLease {
  /** Lease name. */
  readonly name: string
  /**
   * Runs writes in one transaction that commits only while this lease is still held.
   *
   * @param work - Writes to run.
   * @returns What the work returned.
   * @throws WorkerLeaseLostError when the lease expired or another worker took it.
   */
  fenced<T>(work: (transaction: PostgresQueryable) => Promise<T>): Promise<T>
}

/** What `runWithLease` did. */
export type LeaseRunOutcome<T> =
  | {
      /** The lease was free and the work ran. */
      readonly acquired: true
      /** Result of the work. */
      readonly value: T
    }
  | {
      /** Another worker holds the lease. */
      readonly acquired: false
    }

/**
 * Gives named work to one worker process at a time through rows in PostgreSQL.
 *
 * A lease expires by the database clock when its holder stops renewing it, so another process takes
 * over after a crash. Every takeover raises the lease token, and `fenced` checks the token, so a
 * holder that wakes up late cannot store its progress over the new holder's.
 */
export class WorkerLeases {
  /** Database that stores the leases. */
  private readonly database: PostgresDatabase
  /** Identity and timing of this process. */
  private readonly options: WorkerLeaseOptions

  /**
   * @param database - PostgreSQL database with the worker schema.
   * @param options - Identity and timing of this process.
   */
  constructor(database: PostgresDatabase, options: WorkerLeaseOptions) {
    this.database = database
    this.options = options
  }

  /**
   * Runs work while holding a lease, renewing it until the work settles and then releasing it.
   *
   * @param name - Lease name.
   * @param work - Work that only one process may run at a time.
   * @returns The result, or that another process holds the lease.
   */
  async runWithLease<T>(
    name: string,
    work: (lease: HeldWorkerLease) => Promise<T>,
  ): Promise<LeaseRunOutcome<T>> {
    // The local deadline counts from before the request, so it never ends after the stored expiry.
    const requestedAt = performance.now()
    const token = await this.acquire(name)
    if (token === undefined) return { acquired: false }
    const stopHeartbeat = this.startHeartbeat(name, token, requestedAt)
    try {
      const value = await work({
        name,
        fenced: (writes) => this.fenced(name, token, writes),
      })
      return { acquired: true, value }
    } finally {
      stopHeartbeat()
      // A failed release only delays the next holder until the lease expires.
      await this.release(name, token).catch(() => undefined)
    }
  }

  /**
   * Takes a free or expired lease.
   *
   * @param name - Lease name.
   * @returns The new lease token, or `undefined` while another process holds the lease.
   */
  private async acquire(name: string): Promise<string | undefined> {
    const [row] = await this.database.query(
      `insert into mukuroji_worker_leases as lease (name, holder, token, expires_at)
       values ($1, $2, 1, clock_timestamp() + make_interval(secs => $3::double precision / 1000))
       on conflict (name) do update
         set holder = excluded.holder, token = lease.token + 1, expires_at = excluded.expires_at
         where lease.expires_at <= clock_timestamp()
       returning token::text as token`,
      [name, this.options.holder, this.options.ttlMilliseconds],
    )
    return row === undefined ? undefined : String(row.token)
  }

  /**
   * Extends a lease that is still held.
   *
   * @param name - Lease name.
   * @param token - Token from `acquire`.
   * @returns Whether the lease was still held.
   */
  private async renew(name: string, token: string): Promise<boolean> {
    const rows = await this.database.query(
      `update mukuroji_worker_leases
       set expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
       where name = $1 and token = $2::text::bigint and expires_at > clock_timestamp()
       returning name`,
      [name, token, this.options.ttlMilliseconds],
    )
    return rows.length > 0
  }

  /**
   * Ends a lease now so the next holder does not wait for it to expire.
   *
   * @param name - Lease name.
   * @param token - Token from `acquire`.
   */
  private async release(name: string, token: string): Promise<void> {
    await this.database.query(
      `update mukuroji_worker_leases set expires_at = clock_timestamp()
       where name = $1 and token = $2::text::bigint and expires_at > clock_timestamp()`,
      [name, token],
    )
  }

  /**
   * Runs writes while the lease row is locked and known to be held.
   *
   * @param name - Lease name.
   * @param token - Token from `acquire`.
   * @param work - Writes to run.
   * @returns What the work returned.
   */
  private async fenced<T>(
    name: string,
    token: string,
    work: (transaction: PostgresQueryable) => Promise<T>,
  ): Promise<T> {
    return await this.database.transaction(async (transaction) => {
      // The row lock makes a takeover wait until this transaction ends.
      const rows = await transaction.query(
        `select name from mukuroji_worker_leases
         where name = $1 and token = $2::text::bigint and expires_at > clock_timestamp() for update`,
        [name, token],
      )
      if (rows.length === 0) throw new WorkerLeaseLostError(name)
      return await work(transaction)
    })
  }

  /**
   * Renews a lease in the background and reports its loss.
   *
   * Loss is a renewal that finds the lease taken or expired, or no successful renewal until shortly
   * before the stored expiry, for example while PostgreSQL is unreachable.
   *
   * @param name - Lease name.
   * @param token - Token from `acquire`.
   * @param acquiredAt - Monotonic time before the lease was requested.
   * @returns Function that stops the renewals.
   */
  private startHeartbeat(name: string, token: string, acquiredAt: number): () => void {
    const { ttlMilliseconds, onLost } = this.options
    let stopped = false
    let expiry: ReturnType<typeof setTimeout> | undefined
    /** Ends the renewals and the local deadline. */
    const stop = () => {
      stopped = true
      clearInterval(renewals)
      clearTimeout(expiry)
    }
    /** Reports the loss once, unless the work already ended. */
    const lose = () => {
      if (stopped) return
      stop()
      onLost(name)
    }
    /** Moves the local deadline, which ends a tenth of the lifetime before the stored expiry. */
    const extend = (renewedAt: number) => {
      clearTimeout(expiry)
      expiry = setTimeout(lose, Math.max(0, renewedAt + ttlMilliseconds * 0.9 - performance.now()))
    }
    const renewals = setInterval(() => {
      const requestedAt = performance.now()
      this.renew(name, token).then((held) => {
        if (stopped) return
        if (held) extend(requestedAt)
        else lose()
      }, () => {
        // The next renewal retries until the local deadline ends the lease.
      })
    }, ttlMilliseconds / 3)
    extend(acquiredAt)
    return stop
  }
}
