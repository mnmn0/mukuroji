import { randomUUID } from 'node:crypto'
import { parseItem, type Item } from './attribute-value'
import { describeFailure, DynamoDbCompatError } from './errors'
import {
  itemSize,
  parseTableSchema,
  readAllIndexEntries,
  readPrimaryKey,
  type EncodedKeyValue,
  type IndexEntry,
  type KeyAttribute,
  type TableSchema,
} from './table-schema'

/** A PostgreSQL connection or transaction that runs parameterized SQL. */
export interface PostgresQueryable {
  /**
   * Runs one parameterized statement.
   *
   * @param text - SQL with `$1`-style placeholders.
   * @param params - Placeholder values: strings, numbers, booleans, or null.
   * @returns The result rows.
   */
  query(text: string, params: readonly (string | number | boolean | null)[]): Promise<Record<string, unknown>[]>
}

/** A PostgreSQL database that can also run a transaction. */
export interface PostgresDatabase extends PostgresQueryable {
  /**
   * Runs work in one transaction, committing when it resolves and rolling back when it throws.
   *
   * @param work - Statements to run in the transaction.
   * @returns What the work returned.
   */
  transaction<T>(work: (transaction: PostgresQueryable) => Promise<T>): Promise<T>
}

/** One item read from the store. */
export type StoredItem = {
  /** Stable item key text within the table. */
  itemKey: string
  /** Item attributes. */
  item: Item
}

/** One row change inside a write transaction. */
export type ItemWrite = {
  /** Table schema. */
  schema: TableSchema
  /** Stable item key text. */
  itemKey: string
  /** New item, or `undefined` to delete it. */
  item: Item | undefined
}

/** A ClientRequestToken that makes a retried transaction return its first result. */
export type RequestToken = {
  /** Token the caller sent. */
  token: string
  /** Digest of the request the token was first used with. */
  fingerprint: string
}

/** How long a ClientRequestToken is remembered after the request completes, like DynamoDB's 10 minutes. */
const REQUEST_TOKEN_MINUTES = 10

/**
 * How long after another request sees a committed token row without a completion time the row is
 * treated as completed. The owner sets its own time right after its commit, so a row still without
 * one this long after it was seen belongs to a process that stopped.
 */
const RECLAIM_AFTER_MINUTES = 60

/** SQL value of the completion time another request gives a committed row it sees without one. */
const RECLAIMED_COMPLETION = `clock_timestamp() + make_interval(mins => ${RECLAIM_AFTER_MINUTES - REQUEST_TOKEN_MINUTES})`

/** SQL condition for a token row that still makes a retry a replay. */
// A row without a completion time does not expire, so a slow commit is never cut short. Other
// transactions only see the row once it is committed, so whoever sees it may set the time: the
// next request with the token (a replay or not) and the cleanup in every tokened write do, which
// starts the window for a row left behind when the process stopped between the commit and setting
// the time. That time is set in the future, so the row expires an hour after it was seen and a
// slow owner still has its own 10 minutes after it finishes. Each write of a token row gets a new generation, and a stamp names the generation it
// saw, so it never starts the window of a later request that reused the token.
const LIVE_TOKEN = `(completed_at is null or completed_at > clock_timestamp() - make_interval(mins => ${REQUEST_TOKEN_MINUTES}))`

/** Which page of an index a Query or Scan reads. */
export type IndexRead = {
  /** Table schema. */
  schema: TableSchema
  /** Index name, the empty name for the table itself. */
  indexName: string
  /** Sort attribute of the index, for typed range conditions and order. */
  rangeAttribute: KeyAttribute | undefined
  /** Encoded partition key value; `undefined` for a Scan. */
  hash: EncodedKeyValue | undefined
  /** Sort key condition of a Query. */
  rangeCondition: RangeCondition | undefined
  /** Whether to read in ascending sort key order. */
  forward: boolean
  /** Resume point after this index position. */
  after: { range: EncodedKeyValue | undefined, itemKey: string } | undefined
  /** Most entries to read. */
  limit: number
  /** Most item bytes in a page; the item that would cross it starts the next page, so a page stays within DynamoDB's 1 MB. */
  maxBytes: number
  /** Parallel scan segment. */
  segment: { segment: number, total: number } | undefined
}

/** One page of index entries. */
export type IndexPage = {
  /** Items in index order. */
  items: StoredItem[]
  /** Whether entries remain after the page, by the entry limit or the byte budget. */
  more: boolean
}

/** A sort key condition of a Query. */
export type RangeCondition =
  | { /** Comparison. */ kind: 'compare', /** Operator. */ operator: '=' | '<' | '<=' | '>' | '>=', /** Bound. */ value: EncodedKeyValue }
  | { /** Inclusive range. */ kind: 'between', /** Lower bound. */ low: EncodedKeyValue, /** Upper bound. */ high: EncodedKeyValue }
  | { /** Prefix match. */ kind: 'begins_with', /** Prefix. */ prefix: EncodedKeyValue }

const TABLES = 'mukuroji_ddb_tables'
const ITEMS = 'mukuroji_ddb_items'
const ENTRIES = 'mukuroji_ddb_index_entries'
const TOKENS = 'mukuroji_ddb_request_tokens'

/**
 * Stores DynamoDB tables in three PostgreSQL tables: table definitions, items as jsonb, and one
 * typed key row per item per index (the table itself included) for Query order and ranges.
 */
export class PostgresItemStore {
  /** Database connection pool. */
  private readonly database: PostgresDatabase
  /** Parsed table schemas by table name, with the stored definition text they came from. */
  private readonly schemas = new Map<string, TableSchema>()

  /** Stored definition text each cached schema was parsed from, by table name. */
  private readonly definitionTexts = new Map<string, string>()
  /** Pending or finished creation of the store tables. */
  private ready: Promise<void> | undefined

  /**
   * Wraps a database.
   *
   * @param database - PostgreSQL database.
   */
  constructor(database: PostgresDatabase) {
    this.database = database
  }

  /**
   * Creates the store tables once per process; safe when several processes start together.
   *
   * @returns Resolves when the tables exist.
   */
  ensureReady(): Promise<void> {
    this.ready ??= this.database.transaction(async (transaction) => {
      await transaction.query(`select pg_advisory_xact_lock(hashtextextended('${TABLES}', 0))`, [])
      await transaction.query(`create table if not exists ${TABLES} (
        table_name text primary key,
        definition jsonb not null
      )`, [])
      await transaction.query(`create table if not exists ${ITEMS} (
        table_name text not null,
        item_key text not null,
        item jsonb not null,
        item_size integer not null,
        primary key (table_name, item_key)
      )`, [])
      await transaction.query(`create table if not exists ${ENTRIES} (
        table_name text not null,
        index_name text not null,
        item_key text not null,
        hash_key text not null,
        range_s text collate "C",
        range_n numeric,
        range_b bytea,
        primary key (table_name, index_name, item_key)
      )`, [])
      await transaction.query(`create index if not exists ${ENTRIES}_string_order
        on ${ENTRIES} (table_name, index_name, hash_key, range_s, item_key)`, [])
      await transaction.query(`create index if not exists ${ENTRIES}_number_order
        on ${ENTRIES} (table_name, index_name, hash_key, range_n, item_key)`, [])
      // Every write deletes an item's entries in all indexes by item key before rebuilding them.
      await transaction.query(`create index if not exists ${ENTRIES}_item on ${ENTRIES} (table_name, item_key)`, [])
      await transaction.query(`create table if not exists ${TOKENS} (
        token text primary key,
        fingerprint text not null,
        written_at timestamptz not null,
        completed_at timestamptz,
        generation text not null
      )`, [])
      // A table created before the generation column existed gets it with an empty generation.
      await transaction.query(`alter table ${TOKENS} add column if not exists generation text not null default ''`, [])
      await transaction.query(`create index if not exists ${TOKENS}_completed_at on ${TOKENS} (completed_at)`, [])
    }).catch((error: unknown) => {
      this.ready = undefined
      throw error
    })
    return this.ready
  }

  /**
   * Stores a new table definition.
   *
   * @param schema - Parsed CreateTable input.
   */
  async createTable(schema: TableSchema): Promise<void> {
    await this.ensureReady()
    const rows = await this.database.query(
      `insert into ${TABLES} (table_name, definition) values ($1, $2::text::jsonb)
       on conflict (table_name) do nothing returning table_name`,
      [schema.name, JSON.stringify(schema.definition)],
    )
    if (rows.length === 0) throw new DynamoDbCompatError('ResourceInUseException', `Table already exists: ${schema.name}`)
    this.schemas.set(schema.name, schema)
  }

  /**
   * Sets the TTL specification of a table. Only that field of the stored definition changes, in
   * one statement, so a table recreated meanwhile keeps its own keys and indexes.
   *
   * @param tableName - Table name.
   * @param specification - TimeToLiveSpecification of the request.
   */
  async updateTimeToLive(tableName: string, specification: Record<string, unknown>): Promise<void> {
    await this.ensureReady()
    const rows = await this.database.query(
      `update ${TABLES} set definition = jsonb_set(definition, '{TimeToLiveSpecification}', $2::text::jsonb)
       where table_name = $1 returning table_name`,
      [tableName, JSON.stringify(specification)],
    )
    if (rows.length === 0) throw tableNotFound(tableName)
  }

  /**
   * Deletes a table and its items. The definition row is read and deleted in the same
   * transaction, so the table that is checked for deletion protection is the one deleted, also
   * when another request deleted and recreated the table meanwhile.
   *
   * @param tableName - Table name.
   * @returns The deleted schema.
   */
  async deleteTable(tableName: string): Promise<TableSchema> {
    await this.ensureReady()
    const schema = await this.database.transaction(async (transaction) => {
      // The definition row goes first: it waits for writes that hold it, and later writes then
      // find no table, so no item is written after the items below are deleted.
      const [row] = await transaction.query(
        `select definition::text as definition from ${TABLES} where table_name = $1 for update`,
        [tableName],
      )
      if (!row) throw tableNotFound(tableName)
      const deleted = parseTableSchema(readJson(String(row.definition)))
      if (deleted.definition.DeletionProtectionEnabled === true) {
        throw new DynamoDbCompatError(
          'ValidationException',
          `Resource cannot be deleted as it is currently protected against deletion. Disable deletion protection first.`,
        )
      }
      for (const table of [TABLES, ENTRIES, ITEMS]) {
        await transaction.query(`delete from ${table} where table_name = $1`, [tableName])
      }
      return deleted
    })
    this.schemas.delete(tableName)
    this.definitionTexts.delete(tableName)
    return schema
  }

  /**
   * Lists one page of stored table names.
   *
   * @param after - Name the page starts after, if any.
   * @param limit - Most names to return.
   * @returns Table names in order, and whether more remain.
   */
  async listTables(after: string | undefined, limit: number): Promise<{ names: string[], more: boolean }> {
    await this.ensureReady()
    const rows = await this.database.query(
      `select table_name from ${TABLES} where $1::text is null or table_name collate "C" > $1::text collate "C"
       order by table_name collate "C" limit $2`,
      [after ?? null, limit + 1],
    )
    const names = rows.map((row) => String(row.table_name))
    return { names: names.slice(0, limit), more: names.length > limit }
  }

  /**
   * Reads a table schema from the database on every call, so a table another process deleted or
   * recreated is seen at once. The parsed schema is reused while the stored definition is the same.
   *
   * @param tableName - Table name.
   * @returns The schema.
   */
  async readSchema(tableName: string): Promise<TableSchema> {
    await this.ensureReady()
    const [row] = await this.database.query(`select definition::text as definition from ${TABLES} where table_name = $1`, [tableName])
    if (!row) {
      this.schemas.delete(tableName)
      throw tableNotFound(tableName)
    }
    const text = String(row.definition)
    const cached = this.schemas.get(tableName)
    if (cached && this.definitionTexts.get(tableName) === text) return cached
    const schema = parseTableSchema(readJson(text))
    this.schemas.set(tableName, schema)
    this.definitionTexts.set(tableName, text)
    return schema
  }

  /**
   * Reads items by key outside a transaction.
   *
   * @param schema - Table schema.
   * @param itemKeys - Item keys.
   * @returns The items that exist, by item key.
   */
  async getItems(schema: TableSchema, itemKeys: readonly string[]): Promise<Map<string, Item>> {
    const items = await loadItems(this.database, schema.name, itemKeys)
    // Items of a table created again under the same name are not answered with the old definition.
    await this.assertDefinition(this.database, schema, false)
    return items
  }

  /**
   * Reads the stored sizes of items, so a batch can choose what fits before it loads the items.
   *
   * @param schema - Table schema.
   * @param itemKeys - Item keys.
   * @returns The DynamoDB size of each item that exists, by item key.
   */
  async getItemSizes(schema: TableSchema, itemKeys: readonly string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>()
    if (itemKeys.length === 0) return sizes
    const rows = await this.database.query(
      `select item_key, item_size from ${ITEMS}
       where table_name = $1 and item_key in (select jsonb_array_elements_text($2::text::jsonb))`,
      [schema.name, JSON.stringify(itemKeys)],
    )
    for (const row of rows) sizes.set(String(row.item_key), Number(row.item_size))
    await this.assertDefinition(this.database, schema, false)
    return sizes
  }

  /**
   * Runs one atomic write: locks every touched key (also keys of absent items), reads the current
   * items, lets `decide` check conditions and return the writes, then applies them.
   *
   * With a request token, a retry of a committed request returns `replay()` without checking or
   * writing again, and a reuse of the token for another request is rejected.
   *
   * @param keys - Every touched table and item key.
   * @param decide - Checks conditions against the current items and returns the writes.
   * @param requestToken - ClientRequestToken of the request, with what a replay returns.
   * @returns What `decide` returned besides the writes, or `replay()` for a repeated request.
   */
  async write<T>(
    keys: readonly { schema: TableSchema, itemKey: string }[],
    decide: (current: (schema: TableSchema, itemKey: string) => Item | undefined) => { writes: ItemWrite[], result: T },
    requestToken?: RequestToken & { replay: () => T },
  ): Promise<T> {
    await this.ensureReady()
    let committedToken = false
    const generation = randomUUID()
    const outcome = await this.database.transaction(async (transaction): Promise<{ result: T } | { mismatch: string }> => {
      const lockKeys = [...new Set([
        ...keys.map((key) => JSON.stringify([key.schema.name, key.itemKey])),
        ...(requestToken ? [JSON.stringify(['request-token', requestToken.token])] : []),
      ])].sort()
      for (const lockKey of lockKeys) {
        await transaction.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey])
      }
      // A committed request is replayed before its tables are checked, so a retry succeeds even
      // when a table it wrote was deleted after the first request.
      if (requestToken) {
        const [stored] = await transaction.query(
          `select fingerprint, generation from ${TOKENS} where token = $1 and ${LIVE_TOKEN}`,
          [requestToken.token],
        )
        if (stored && stored.fingerprint === requestToken.fingerprint) {
          await stampCompletion(transaction, requestToken.token, String(stored.generation))
          return { result: requestToken.replay() }
        }
        // The committed row is stamped after this transaction, so a failed stamp cannot replace the error.
        if (stored) return { mismatch: String(stored.generation) }
      }
      await this.assertTablesCurrent(transaction, keys.map((key) => key.schema))
      const byTable = new Map<string, Set<string>>()
      for (const key of keys) {
        const tableKeys = byTable.get(key.schema.name) ?? new Set<string>()
        tableKeys.add(key.itemKey)
        byTable.set(key.schema.name, tableKeys)
      }
      const current = new Map<string, Map<string, Item>>()
      for (const [tableName, itemKeys] of byTable) {
        current.set(tableName, await loadItems(transaction, tableName, [...itemKeys]))
      }
      const { writes, result } = decide((schema, itemKey) => current.get(schema.name)?.get(itemKey))
      for (const write of writes) await applyWrite(transaction, write)
      if (requestToken) {
        // Rows of other requests without a completion time are committed, since this transaction
        // sees them, so they expire even if their process stopped before setting the time.
        await transaction.query(
          `update ${TOKENS} set completed_at = ${RECLAIMED_COMPLETION} where completed_at is null and token <> $1`,
          [requestToken.token],
        )
        await transaction.query(
          `delete from ${TOKENS} where not ${LIVE_TOKEN}`,
          [],
        )
        // The row has no completion time until the commit is done, so it cannot expire while a
        // slow commit is still holding the request open.
        await transaction.query(
          `insert into ${TOKENS} (token, fingerprint, written_at, completed_at, generation) values ($1, $2, clock_timestamp(), null, $3)
           on conflict (token) do update set fingerprint = excluded.fingerprint, written_at = excluded.written_at, completed_at = null, generation = excluded.generation`,
          [requestToken.token, requestToken.fingerprint, generation],
        )
        committedToken = true
      }
      return { result }
    })
    if ('mismatch' in outcome) {
      await this.tryStampCompletion(requestToken?.token ?? '', outcome.mismatch)
      throw new DynamoDbCompatError('IdempotentParameterMismatchException', 'The request uses the same client token as a previous, but non-identical request.')
    }
    if (requestToken && committedToken) {
      // DynamoDB counts the 10 minutes from the end of the request, so they start here, after the
      // commit. The row written inside the transaction already makes a retry a replay. A time set
      // earlier by another request that saw the committed row is moved to this end.
      await this.database.query(
        `update ${TOKENS} set completed_at = clock_timestamp() where token = $1 and generation = $2`,
        [requestToken.token, generation],
      )
    }
    return outcome.result
  }

  /**
   * Tells whether a request with this token was already committed. A live token of another
   * request is rejected, as in `write`.
   *
   * @param requestToken - ClientRequestToken of the request.
   * @returns Whether the same request was committed within the token window.
   */
  async isCommittedRequest(requestToken: RequestToken): Promise<boolean> {
    await this.ensureReady()
    const [stored] = await this.database.query(
      `select fingerprint, generation from ${TOKENS} where token = $1 and ${LIVE_TOKEN}`,
      [requestToken.token],
    )
    if (!stored) return false
    // The row is committed, so it is reclaimed later if its process stopped before setting its time.
    await this.tryStampCompletion(requestToken.token, String(stored.generation))
    if (stored.fingerprint === requestToken.fingerprint) return true
    throw new DynamoDbCompatError('IdempotentParameterMismatchException', 'The request uses the same client token as a previous, but non-identical request.')
  }

  /**
   * Stamps a committed token row outside a transaction. Failing to stamp only delays reclaiming
   * the row, so the failure is logged and the caller's answer stands.
   *
   * @param token - ClientRequestToken of the row.
   * @param generation - Generation of the row that was seen.
   */
  private async tryStampCompletion(token: string, generation: string): Promise<void> {
    try {
      await stampCompletion(this.database, token, generation)
    } catch (error) {
      console.warn('DynamoDB compat layer could not stamp a request token row', describeFailure(error))
    }
  }

  /**
   * Checks inside a write that each cached schema still matches the stored table, and holds
   * the definition rows until the write ends so a concurrent DeleteTable waits for it.
   *
   * @param transaction - Open transaction.
   * @param schemas - Schemas the write was planned with.
   */
  private async assertTablesCurrent(transaction: PostgresQueryable, schemas: readonly TableSchema[]): Promise<void> {
    const byName = new Map<string, TableSchema>()
    for (const schema of schemas) {
      const planned = byName.get(schema.name)
      if (planned && planned !== schema && !sameStorage(planned, schema)) {
        // Operations planned with two definitions of one table would store items under both.
        this.schemas.delete(schema.name)
        throw new DynamoDbCompatError('ValidationException', `The definition of table ${schema.name} changed during the request; retry it`)
      }
      byName.set(schema.name, planned ?? schema)
    }
    for (const schema of [...byName.values()].sort((left, right) => left.name.localeCompare(right.name))) {
      await this.assertDefinition(transaction, schema, true)
    }
  }

  /**
   * Checks that a table still has the definition a request was planned with. Only the TTL
   * setting may differ, because it does not change how items are stored.
   *
   * @param queryable - Database or open transaction.
   * @param schema - Schema the request was planned with.
   * @param hold - Whether to hold the definition row until the transaction ends.
   */
  private async assertDefinition(queryable: PostgresQueryable, schema: TableSchema, hold: boolean): Promise<void> {
    const [row] = await queryable.query(
      `select definition - 'TimeToLiveSpecification' = $2::text::jsonb - 'TimeToLiveSpecification' as current
       from ${TABLES} where table_name = $1${hold ? ' for share' : ''}`,
      [schema.name, JSON.stringify(schema.definition)],
    )
    if (row?.current === true) return
    this.schemas.delete(schema.name)
    if (!row) throw tableNotFound(schema.name)
    throw new DynamoDbCompatError('ValidationException', `The definition of table ${schema.name} changed during the request; retry it`)
  }

  /**
   * Reads one page of index entries in key order, with their items. Sizes are summed in
   * PostgreSQL so items past the byte budget are never sent to this process.
   *
   * @param read - Which entries to read.
   * @returns The items in index order and whether more entries remain.
   */
  async readIndex(read: IndexRead): Promise<IndexPage> {
    await this.ensureReady()
    const params: (string | number | null)[] = [read.schema.name, read.indexName]
    const parameter = (value: string | number | null): string => {
      params.push(value)
      return `$${params.length}`
    }
    const column = rangeColumn(read.rangeAttribute)
    const conditions = ['e.table_name = $1', 'e.index_name = $2']
    if (read.hash) conditions.push(`e.hash_key = ${parameter(read.hash.text)}`)
    const rangeAttribute = read.rangeAttribute
    if (read.rangeCondition && column && rangeAttribute) {
      const bound = (value: EncodedKeyValue) => rangeParameter(rangeAttribute, value, parameter)
      const condition = read.rangeCondition
      if (condition.kind === 'compare') conditions.push(`e.${column} ${condition.operator} ${bound(condition.value)}`)
      else if (condition.kind === 'between') conditions.push(`e.${column} between ${bound(condition.low)} and ${bound(condition.high)}`)
      else if (rangeAttribute.type === 'S') conditions.push(`starts_with(e.range_s, ${parameter(condition.prefix.string)})`)
      else if (rangeAttribute.type === 'B') {
        const prefix = bound(condition.prefix)
        conditions.push(`substring(e.range_b from 1 for length(${prefix})) = ${prefix}`)
      } else {
        throw new DynamoDbCompatError('ValidationException', 'Query key condition not supported: begins_with on a number')
      }
    }
    const direction = read.forward ? 'asc' : 'desc'
    const comparison = read.forward ? '>' : '<'
    const ordered = read.hash !== undefined && column !== undefined
    if (read.after) {
      const itemKey = parameter(read.after.itemKey)
      if (ordered && read.after.range && read.rangeAttribute) {
        conditions.push(`(e.${column}, e.item_key) ${comparison} (${rangeParameter(read.rangeAttribute, read.after.range, parameter)}, ${itemKey})`)
      } else {
        conditions.push(`e.item_key ${comparison} ${itemKey}`)
      }
    }
    if (read.segment) {
      conditions.push(`mod(abs(hashtext(e.item_key)), ${parameter(read.segment.total)}) = ${parameter(read.segment.segment)}`)
    }
    const order = (alias: string) => ordered
      ? `${alias}.${column} ${direction}, ${alias}.item_key ${direction}`
      : `${alias}.item_key ${direction}`
    const rangeSelect = ordered ? `, e.${column}` : ''
    const rows = await this.database.query(
      `with page as (
         select e.item_key${rangeSelect}, i.item_size from ${ENTRIES} e
         join ${ITEMS} i on i.table_name = e.table_name and i.item_key = e.item_key
         where ${conditions.join(' and ')}
         order by ${order('e')}
         limit ${parameter(read.limit)}
       ), sized as (
         select p.item_key, row_number() over w as position, coalesce(sum(p.item_size) over w, 0) as bytes_through
         from page p
         window w as (order by ${order('p')} rows between unbounded preceding and current row)
       )
       select s.item_key, i.item from sized s
       left join ${ITEMS} i on i.table_name = $1 and i.item_key = s.item_key and s.bytes_through <= ${parameter(read.maxBytes)}
       order by s.position`,
      params,
    )
    const items: StoredItem[] = []
    for (const row of rows) {
      if (row.item === null || row.item === undefined) break
      items.push({ itemKey: String(row.item_key), item: parseItem(readJson(row.item)) })
    }
    await this.assertDefinition(this.database, read.schema, false)
    return { items, more: rows.length === read.limit || items.length < rows.length }
  }
}

/**
 * Reads items by key.
 *
 * @param queryable - Connection or transaction.
 * @param tableName - Table name.
 * @param itemKeys - Item keys.
 * @returns The items that exist, by item key.
 */
async function loadItems(queryable: PostgresQueryable, tableName: string, itemKeys: readonly string[]): Promise<Map<string, Item>> {
  const items = new Map<string, Item>()
  if (itemKeys.length === 0) return items
  const rows = await queryable.query(
    `select item_key, item from ${ITEMS}
     where table_name = $1 and item_key in (select jsonb_array_elements_text($2::text::jsonb))`,
    [tableName, JSON.stringify(itemKeys)],
  )
  for (const row of rows) items.set(String(row.item_key), parseItem(readJson(row.item)))
  return items
}

/**
 * Writes or deletes one item and rebuilds its index entries.
 *
 * @param transaction - Open transaction.
 * @param write - Row change.
 */
async function applyWrite(transaction: PostgresQueryable, write: ItemWrite): Promise<void> {
  const { schema, itemKey, item } = write
  await transaction.query(`delete from ${ENTRIES} where table_name = $1 and item_key = $2`, [schema.name, itemKey])
  if (!item) {
    await transaction.query(`delete from ${ITEMS} where table_name = $1 and item_key = $2`, [schema.name, itemKey])
    return
  }
  if (readPrimaryKey(schema, item, false).itemKey !== itemKey) {
    throw new DynamoDbCompatError('ValidationException', 'The item key does not match the written item')
  }
  await transaction.query(
    `insert into ${ITEMS} (table_name, item_key, item, item_size) values ($1, $2, $3::text::jsonb, $4)
     on conflict (table_name, item_key) do update set item = excluded.item, item_size = excluded.item_size`,
    [schema.name, itemKey, JSON.stringify(item), itemSize(item)],
  )
  for (const entry of readAllIndexEntries(schema, item)) await insertEntry(transaction, schema.name, itemKey, entry)
}

/**
 * Inserts one index entry.
 *
 * @param transaction - Open transaction.
 * @param tableName - Table name.
 * @param itemKey - Item key.
 * @param entry - Index entry.
 */
async function insertEntry(transaction: PostgresQueryable, tableName: string, itemKey: string, entry: IndexEntry): Promise<void> {
  await transaction.query(
    `insert into ${ENTRIES} (table_name, index_name, item_key, hash_key, range_s, range_n, range_b)
     values ($1, $2, $3, $4, $5, $6::numeric, decode($7, 'base64'))`,
    [
      tableName,
      entry.indexName,
      itemKey,
      entry.hash.text,
      entry.range?.string ?? null,
      entry.range?.number ?? null,
      entry.range?.binary ?? null,
    ],
  )
}

/**
 * Names the entry column that orders a sort key type.
 *
 * @param attribute - Sort key attribute.
 * @returns The column name, or `undefined` without a sort key.
 */
function rangeColumn(attribute: KeyAttribute | undefined): 'range_s' | 'range_n' | 'range_b' | undefined {
  if (!attribute) return undefined
  if (attribute.type === 'S') return 'range_s'
  if (attribute.type === 'N') return 'range_n'
  return 'range_b'
}

/**
 * Adds a typed sort key parameter.
 *
 * @param attribute - Sort key attribute.
 * @param value - Encoded value.
 * @param parameter - Adds a parameter and returns its placeholder.
 * @returns SQL for the typed parameter.
 */
function rangeParameter(
  attribute: KeyAttribute,
  value: EncodedKeyValue,
  parameter: (value: string | null) => string,
): string {
  if (attribute.type === 'S') return `${parameter(value.string)}::text`
  if (attribute.type === 'N') return `${parameter(value.number)}::numeric`
  return `decode(${parameter(value.binary)}, 'base64')`
}

/**
 * Reads a jsonb column, which some drivers return as text.
 *
 * @param value - Column value.
 * @returns Parsed JSON.
 */
function readJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value
}

/**
 * Builds the error DynamoDB returns for a missing table.
 *
 * @param tableName - Table name.
 * @returns A ResourceNotFoundException.
 */
function tableNotFound(tableName: string): DynamoDbCompatError {
  return new DynamoDbCompatError('ResourceNotFoundException', `Requested resource not found: Table: ${tableName} not found`)
}

/**
 * Gives a committed token row that has no completion time yet the time after which it is reclaimed.
 * The row is only visible after its commit, so the request it records has committed; its owner may
 * still be finishing, so the row stays live for an hour from now unless the owner sets its own time.
 *
 * @param queryable - Connection or transaction that saw the row.
 * @param token - ClientRequestToken of the row.
 * @param generation - Generation of the row that was seen, so a later reuse of the token is left alone.
 */
async function stampCompletion(queryable: PostgresQueryable, token: string, generation: string): Promise<void> {
  await queryable.query(
    `update ${TOKENS} set completed_at = ${RECLAIMED_COMPLETION} where token = $1 and generation = $2 and completed_at is null`,
    [token, generation],
  )
}

/**
 * Tells whether two schemas of one table store items the same way. Only the TTL setting may
 * differ, as in the stored-definition check.
 *
 * @param left - One schema.
 * @param right - The other schema.
 * @returns Whether the definitions match apart from the TTL setting.
 */
function sameStorage(left: TableSchema, right: TableSchema): boolean {
  const { TimeToLiveSpecification: _leftTtl, ...leftRest } = left.definition
  const { TimeToLiveSpecification: _rightTtl, ...rightRest } = right.definition
  return JSON.stringify(leftRest) === JSON.stringify(rightRest)
}
