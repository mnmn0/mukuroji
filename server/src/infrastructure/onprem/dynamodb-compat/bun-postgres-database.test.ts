import { expect, test } from 'bun:test'
import { createBunPostgresDatabase, type BunPostgresConnection } from './bun-postgres-database'

/** Connections the database opens at most. */
const CONNECTIONS = 10

/**
 * Creates a database on fake connections that record overlapping use. A statement named `fail`
 * rejects; any other statement returns its own text after a delay.
 *
 * @returns The database and what its connections observed.
 */
function createFakeDatabase() {
  const observed = { opened: 0, closed: 0, active: 0, mostActive: 0, overlaps: 0 }
  /** Opens one fake connection. */
  const connect = (): BunPostgresConnection => {
    observed.opened += 1
    let busy = false
    /** Marks the connection busy while work runs and counts work that starts meanwhile. */
    const occupy = async <T>(work: () => Promise<T>): Promise<T> => {
      if (busy) observed.overlaps += 1
      busy = true
      observed.active += 1
      observed.mostActive = Math.max(observed.mostActive, observed.active)
      try {
        return await work()
      } finally {
        busy = false
        observed.active -= 1
      }
    }
    /** Answers one statement. */
    const answer = async (text: string): Promise<unknown> => {
      await Bun.sleep(1)
      if (text === 'fail') throw new Error('statement failed')
      return [{ text }]
    }
    return {
      unsafe: (text) => occupy(() => answer(text)),
      begin: (work) => occupy(() => work({ unsafe: answer })),
      close: async () => { observed.closed += 1 },
    }
  }
  return { database: createBunPostgresDatabase('postgres://unused', connect), observed }
}

test('lends each connection to one query or transaction at a time and answers all of them', async () => {
  const { database, observed } = createFakeDatabase()
  const results = await Promise.all(Array.from({ length: CONNECTIONS * 5 }, async (_, index) => {
    if (index % 2 === 0) return await database.query(`query-${index}`, [])
    return await database.transaction(async (transaction) => {
      await transaction.query('first', [])
      return await transaction.query(`query-${index}`, [])
    })
  }))
  expect(results).toEqual(results.map((_, index) => [{ text: `query-${index}` }]))
  expect(observed).toMatchObject({ opened: CONNECTIONS, mostActive: CONNECTIONS, overlaps: 0 })
})

test('reuses an idle connection instead of opening another', async () => {
  const { database, observed } = createFakeDatabase()
  for (let index = 0; index < 5; index += 1) await database.query('one', [])
  expect(observed.opened).toBe(1)
})

test('returns a connection after failed queries and transactions', async () => {
  const { database, observed } = createFakeDatabase()
  const failures = await Promise.allSettled(Array.from({ length: CONNECTIONS * 3 }, (_, index) => index % 2 === 0
    ? database.query('fail', [])
    : database.transaction(async (transaction) => await transaction.query('fail', []))))
  expect(failures.every((failure) => failure.status === 'rejected')).toBe(true)
  expect(await database.query('after', [])).toEqual([{ text: 'after' }])
  expect(observed).toMatchObject({ opened: CONNECTIONS, active: 0, overlaps: 0 })
})

test('closes every connection it opened', async () => {
  const { database, observed } = createFakeDatabase()
  await Promise.all(Array.from({ length: 3 }, () => database.query('one', [])))
  await database.close()
  expect(observed).toMatchObject({ opened: 3, closed: 3 })
})
