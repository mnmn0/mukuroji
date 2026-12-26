import { SQL } from 'bun'
import type { PostgresDatabase, PostgresQueryable } from './postgres-store'

/** A PostgreSQL database on Bun's built-in client, with a way to close its pool. */
export type BunPostgresDatabase = PostgresDatabase & {
  /** Closes every pooled connection. */
  close(): Promise<void>
}

/** The part of a Bun transaction the database uses. */
export interface BunPostgresTransaction {
  /** Runs one parameterized statement and resolves to its rows. */
  unsafe(text: string, params: unknown[]): PromiseLike<unknown>
}

/** The part of a single-connection Bun client the database uses. */
export interface BunPostgresConnection extends BunPostgresTransaction {
  /** Runs work in a transaction that commits when the work resolves. */
  begin(work: (transaction: BunPostgresTransaction) => Promise<void>): PromiseLike<unknown>
  /** Closes the connection. */
  close(): Promise<void>
}

/** Most connections one process opens, the same as the default of Bun's own pool. */
const MAXIMUM_CONNECTIONS = 10

/**
 * Connects to PostgreSQL with Bun's built-in client.
 *
 * Each connection is its own client and serves one query or transaction at a time. Bun 1.3 returns
 * rows of other queries, drops writes, or hangs when concurrent work shares a client with several
 * connections, so its built-in pool is not used.
 *
 * @param url - PostgreSQL connection URL.
 * @param connect - Creates a client with one connection, overridden by tests.
 * @returns The database.
 */
export function createBunPostgresDatabase(
  url: string,
  connect: (url: string) => BunPostgresConnection = (target) => new SQL(target, { max: 1 }),
): BunPostgresDatabase {
  const clients: BunPostgresConnection[] = []
  const idle: BunPostgresConnection[] = []
  const waiting: ((client: BunPostgresConnection) => void)[] = []

  /** Gives work a client that nothing else uses until the work settles. */
  const withClient = async <T>(work: (client: BunPostgresConnection) => Promise<T>): Promise<T> => {
    let client = idle.pop()
    if (client === undefined && clients.length < MAXIMUM_CONNECTIONS) {
      client = connect(url)
      clients.push(client)
    }
    client ??= await new Promise<BunPostgresConnection>((resolve) => waiting.push(resolve))
    try {
      return await work(client)
    } finally {
      const next = waiting.shift()
      if (next) next(client)
      else idle.push(client)
    }
  }

  return {
    query: (text, params) => withClient((client) => runQuery(client, text, params)),
    transaction: <T>(work: (transaction: PostgresQueryable) => Promise<T>): Promise<T> => withClient(async (client) => {
      const outcomes: { value: T }[] = []
      await client.begin(async (transaction) => {
        outcomes.push({ value: await work({ query: (text, params) => runQuery(transaction, text, params) }) })
      })
      const [outcome] = outcomes
      if (!outcome) throw new Error('The PostgreSQL transaction ended without running its work')
      return outcome.value
    }),
    close: async () => {
      await Promise.all(clients.map((client) => client.close()))
    },
  }
}

/**
 * Runs one parameterized statement and checks the rows are objects.
 *
 * @param sql - Client or transaction.
 * @param text - SQL text.
 * @param params - Placeholder values.
 * @returns Result rows.
 */
async function runQuery(sql: BunPostgresTransaction, text: string, params: Parameters<PostgresQueryable['query']>[1]): Promise<Record<string, unknown>[]> {
  const rows: unknown = await sql.unsafe(text, [...params])
  if (!Array.isArray(rows)) throw new TypeError('PostgreSQL returned no row list')
  return rows.map((row: unknown) => {
    if (typeof row !== 'object' || row === null) throw new TypeError('PostgreSQL returned a row that is not an object')
    return Object.fromEntries(Object.entries(row))
  })
}
