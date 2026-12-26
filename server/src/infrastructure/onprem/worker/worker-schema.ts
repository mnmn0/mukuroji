import type { PostgresDatabase, PostgresQueryable } from '../dynamodb-compat/postgres-store'

/** Table that records which worker schema versions were applied. */
const SCHEMA_TABLE = 'mukuroji_worker_schema'

/** One forward-only change to the worker tables. */
export interface WorkerSchemaMigration {
  /** Version the database has after this migration. */
  readonly version: number
  /**
   * Oldest code version that still runs correctly on the database after this migration.
   * Adding a table or a nullable column keeps the earlier value; anything an earlier release cannot
   * read or write raises it, which makes a rollback past it fail instead of corrupting data.
   */
  readonly compatibleFrom: number
  /** Statements that apply the change, in order. */
  readonly statements: readonly string[]
}

/** Every worker schema migration, oldest first. Applied migrations are never edited. */
export const workerSchemaMigrations: readonly WorkerSchemaMigration[] = [
  {
    version: 1,
    compatibleFrom: 1,
    statements: [
      `create table mukuroji_worker_leases (
        name text primary key,
        holder text not null,
        token bigint not null,
        expires_at timestamptz not null
      )`,
      `create table mukuroji_worker_schedule_runs (
        name text primary key,
        slot bigint not null,
        finished_at timestamptz not null,
        error text
      )`,
      `create table mukuroji_worker_stream_checkpoints (
        consumer text not null,
        stream_arn text not null,
        shard_id text not null,
        sequence_number text,
        finished boolean not null,
        failed_sequence_number text,
        failed_attempts integer not null,
        updated_at timestamptz not null,
        primary key (consumer, stream_arn, shard_id)
      )`,
      `create table mukuroji_worker_dead_letters (
        consumer text not null,
        stream_arn text not null,
        shard_id text not null,
        sequence_number text not null,
        event_id text,
        item_keys jsonb,
        error text not null,
        attempts integer not null,
        failed_at timestamptz not null,
        primary key (consumer, stream_arn, shard_id, sequence_number)
      )`,
    ],
  },
]

/** Worker schema version of this release, which the worker logs when it starts. */
export const workerSchemaVersion = latestVersion(workerSchemaMigrations)

/** Error raised when the database and this release's worker schema cannot work together. */
export class WorkerSchemaError extends Error {
  /**
   * @param message - What is wrong and what the operator has to do.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WorkerSchemaError'
  }
}

/** Versions stored in the database. */
export interface StoredSchemaState {
  /** Newest applied version, 0 before the first migration. */
  readonly version: number
  /** Oldest code version the database still supports. */
  readonly compatibleFrom: number
}

/**
 * Applies the worker schema migrations this release knows and the database lacks.
 *
 * Runs in one transaction under an advisory lock, so concurrent calls apply each migration once and
 * a failed migration leaves nothing behind. A database that a newer release already migrated is left
 * as it is when it still supports this release.
 *
 * A migration that ends support for an older release is applied only when the operator allows it.
 * Pods of the release being replaced keep running while it commits, and nothing here can tell
 * which release they are, so the operator has to stop them first if they are too old. The refusal
 * names the bound the database has after all pending migrations, not only after the first of them.
 *
 * @param database - PostgreSQL database.
 * @param migrations - Migrations to apply, overridden by tests.
 * @param allowIncompatible - Whether the operator allowed migrations that end support for older releases.
 * @returns The versions applied by this call.
 * @throws WorkerSchemaError when a newer release made the database unusable for this one, or a
 *   migration would end support for an older release without the operator's permission.
 */
export async function migrateWorkerSchema(
  database: PostgresDatabase,
  migrations: readonly WorkerSchemaMigration[] = workerSchemaMigrations,
  allowIncompatible = false,
): Promise<readonly number[]> {
  return await database.transaction(async (transaction) => {
    await transaction.query(`select pg_advisory_xact_lock(hashtextextended('${SCHEMA_TABLE}', 0))`, [])
    await transaction.query(`create table if not exists ${SCHEMA_TABLE} (
      version integer primary key,
      compatible_from integer not null,
      applied_at timestamptz not null
    )`, [])
    const stored = await readSchemaState(transaction)
    requireCompatible(stored, latestVersion(migrations))
    const pending = migrations.filter((migration) => migration.version > stored.version)
    // Every pending migration commits together, so the bound that counts is the strictest of them.
    const compatibleFrom = Math.max(stored.compatibleFrom, ...pending.map((migration) => migration.compatibleFrom))
    // On an empty database no older release exists.
    if (stored.version !== 0 && compatibleFrom > stored.compatibleFrom && !allowIncompatible) {
      throw new WorkerSchemaError(
        `Upgrading the worker schema from version ${stored.version} to ${latestVersion(pending)} ` +
          `ends support for releases older than schema version ${compatibleFrom}, ` +
          'and a rollback past it needs the database backup. Stop the API and the worker if such a release still runs, ' +
          'then upgrade once with initialization.allowIncompatibleSchema=true.',
      )
    }
    for (const migration of pending) {
      for (const statement of migration.statements) await transaction.query(statement, [])
      await transaction.query(
        `insert into ${SCHEMA_TABLE} (version, compatible_from, applied_at) values ($1, $2, clock_timestamp())`,
        [migration.version, migration.compatibleFrom],
      )
    }
    return pending.map((migration) => migration.version)
  })
}

/**
 * Checks, without changing anything, that no newer release made the database unusable for this one.
 *
 * @param database - PostgreSQL database.
 * @param migrations - Migrations this release knows, overridden by tests.
 * @returns The stored state, version 0 before the first migration.
 * @throws WorkerSchemaError when this release is too old for the database.
 */
export async function assertWorkerSchemaCompatible(
  database: PostgresQueryable,
  migrations: readonly WorkerSchemaMigration[] = workerSchemaMigrations,
): Promise<StoredSchemaState> {
  const [table] = await database.query(`select to_regclass('${SCHEMA_TABLE}') is not null as present`, [])
  const stored = table?.present === true ? await readSchemaState(database) : { version: 0, compatibleFrom: 0 }
  requireCompatible(stored, latestVersion(migrations))
  return stored
}

/**
 * Checks that the initialization Job prepared the database for this release.
 *
 * @param database - PostgreSQL database.
 * @param migrations - Migrations this release needs, overridden by tests.
 * @throws WorkerSchemaError when a migration is missing or a newer one is incompatible.
 */
export async function assertWorkerSchema(
  database: PostgresQueryable,
  migrations: readonly WorkerSchemaMigration[] = workerSchemaMigrations,
): Promise<void> {
  const stored = await assertWorkerSchemaCompatible(database, migrations)
  const required = latestVersion(migrations)
  if (stored.version < required) {
    throw new WorkerSchemaError(
      `The worker schema is at version ${stored.version} but this release needs ${required}. Run the initialization Job first.`,
    )
  }
}

/**
 * Reads the newest applied version and the strictest compatibility bound.
 *
 * @param database - PostgreSQL connection or transaction.
 * @returns The stored state.
 */
async function readSchemaState(database: PostgresQueryable): Promise<StoredSchemaState> {
  const [row] = await database.query(
    `select coalesce(max(version), 0)::integer as version, coalesce(max(compatible_from), 0)::integer as compatible_from
     from ${SCHEMA_TABLE}`,
    [],
  )
  return { version: Number(row?.version ?? 0), compatibleFrom: Number(row?.compatible_from ?? 0) }
}

/**
 * Stops a release that is older than the database supports.
 *
 * @param stored - State read from the database.
 * @param codeVersion - Newest version this release knows.
 * @throws WorkerSchemaError when this release is too old.
 */
function requireCompatible(stored: StoredSchemaState, codeVersion: number): void {
  if (stored.compatibleFrom <= codeVersion) return
  throw new WorkerSchemaError(
    `The worker schema (version ${stored.version}) needs a release with schema version ${stored.compatibleFrom} or later, ` +
      `but this release has ${codeVersion}. Deploy a newer release, or restore the database backup taken before the upgrade.`,
  )
}

/**
 * Returns the version a list of migrations ends at.
 *
 * @param migrations - Migrations, oldest first.
 * @returns The newest version, or 0 for an empty list.
 */
function latestVersion(migrations: readonly WorkerSchemaMigration[]): number {
  return Math.max(0, ...migrations.map((migration) => migration.version))
}
