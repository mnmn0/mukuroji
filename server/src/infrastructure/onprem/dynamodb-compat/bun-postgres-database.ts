import { SQL } from 'bun'
import type { PostgresDatabase, PostgresQueryable } from './postgres-store'

/** A PostgreSQL database on Bun's built-in client, with a way to close its pool. */
export type BunPostgresDatabase = PostgresDatabase & {
  /** Closes every pooled connection. */
  close(): Promise<void>
}

/**
 * Connects to PostgreSQL with Bun's built-in client.
 *
 * @param url - PostgreSQL connection URL.
 * @returns The database.
 */
export function createBunPostgresDatabase(url: string): BunPostgresDatabase {
  const sql = new SQL(url)
  return {
    query: (text, params) => runQuery(sql, text, params),
    transaction: async <T>(work: (transaction: PostgresQueryable) => Promise<T>): Promise<T> => {
      const outcomes: { value: T }[] = []
      await sql.begin(async (transaction) => {
        outcomes.push({ value: await work({ query: (text, params) => runQuery(transaction, text, params) }) })
      })
      const [outcome] = outcomes
      if (!outcome) throw new Error('The PostgreSQL transaction ended without running its work')
      return outcome.value
    },
    close: () => sql.close(),
  }
}

/**
 * Runs one parameterized statement and checks the rows are objects.
 *
 * @param sql - Pool or transaction.
 * @param text - SQL text.
 * @param params - Placeholder values.
 * @returns Result rows.
 */
async function runQuery(sql: SQL, text: string, params: Parameters<PostgresQueryable['query']>[1]): Promise<Record<string, unknown>[]> {
  const rows: unknown = await sql.unsafe(text, [...params])
  if (!Array.isArray(rows)) throw new TypeError('PostgreSQL returned no row list')
  return rows.map((row: unknown) => {
    if (typeof row !== 'object' || row === null) throw new TypeError('PostgreSQL returned a row that is not an object')
    return Object.fromEntries(Object.entries(row))
  })
}
