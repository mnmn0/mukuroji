import { createHash, randomUUID } from 'node:crypto'
import { parseItem, validation, type AttributeValue, type Item } from './attribute-value'
import { DynamoDbCompatError, type CancellationReason } from './errors'
import {
  ExpressionPlaceholders,
  applyUpdate,
  evaluateCondition,
  parseCondition,
  parseProjection,
  parseUpdate,
  projectItem,
  type Condition,
  type DocumentPath,
  type Operand,
} from './expression'
import { PostgresItemStore, type ItemWrite, type PostgresDatabase, type RangeCondition } from './postgres-store'
import {
  PRIMARY_INDEX,
  buildLastEvaluatedKey,
  encodeKeyValue,
  field,
  itemSize,
  optionalArray,
  optionalString,
  parseTableSchema,
  indexAttributeNames,
  projectIndexItem,
  readIndexEntry,
  readPrimaryKey,
  requiredString,
  type IndexSchema,
  type KeyDefinition,
  type TableSchema,
} from './table-schema'

/** DynamoDB operations the compat layer answers, by their X-Amz-Target suffix. */
export type DynamoDbOperation =
  | 'GetItem' | 'PutItem' | 'UpdateItem' | 'DeleteItem'
  | 'Query' | 'Scan' | 'BatchGetItem' | 'BatchWriteItem' | 'TransactWriteItems'
  | 'CreateTable' | 'DescribeTable' | 'DeleteTable' | 'ListTables'
  | 'UpdateTimeToLive' | 'DescribeTimeToLive'

const MAX_ITEM_BYTES = 400 * 1024
const MAX_PAGE_ITEMS = 1000

/** Item bytes one TransactWriteItems may write, like DynamoDB's 4 MB. */
const MAX_TRANSACTION_BYTES = 4 * 1024 * 1024

/** Most keys one BatchGetItem may request. */
const MAX_BATCH_GET_KEYS = 100

/** Item bytes one BatchGetItem response may hold, like DynamoDB's 16 MB. */
const MAX_BATCH_GET_BYTES = 16 * 1024 * 1024

/** Item bytes a Query or Scan page reads before it stops, like DynamoDB's 1 MB. */
const MAX_PAGE_BYTES = 1024 * 1024

/** Most table names one ListTables page returns, like DynamoDB. */
const MAX_LIST_TABLES = 100
const LEGACY_PARAMETERS = ['Expected', 'AttributeUpdates', 'KeyConditions', 'QueryFilter', 'ScanFilter', 'AttributesToGet', 'ConditionalOperator']

/** One write of a single-item call or a transaction, prepared before the store reads the item. */
type PreparedWrite = {
  /** Table schema. */
  schema: TableSchema
  /** Item key. */
  itemKey: string
  /** Condition to check against the current item. */
  condition: Condition | undefined
  /** Whether a failed condition returns the stored item. */
  returnOldOnFailure: boolean
  /** Builds the new item from the current one; `undefined` deletes; `'keep'` writes nothing. */
  apply: (current: Item | undefined) => Item | undefined | 'keep'
}

/** Answers DynamoDB API calls from items stored in PostgreSQL. */
export class DynamoDbCompatEngine {
  /** Item store. */
  private readonly store: PostgresItemStore

  /**
   * Creates an engine over a database.
   *
   * @param database - PostgreSQL database.
   */
  constructor(database: PostgresDatabase) {
    this.store = new PostgresItemStore(database)
  }

  /**
   * Runs one DynamoDB API call.
   *
   * @param operation - Operation name from X-Amz-Target.
   * @param input - Parsed JSON request body.
   * @returns The JSON response body.
   */
  async execute(operation: string, input: unknown): Promise<Record<string, unknown>> {
    for (const name of LEGACY_PARAMETERS) {
      if (field(input, name) !== undefined) throw validation(`${name} is not supported by the DynamoDB compat layer; use expressions`)
    }
    switch (operation) {
      case 'GetItem': return await this.getItem(input)
      case 'PutItem': return await this.putItem(input)
      case 'UpdateItem': return await this.updateItem(input)
      case 'DeleteItem': return await this.deleteItem(input)
      case 'Query': return await this.query(input)
      case 'Scan': return await this.scan(input)
      case 'BatchGetItem': return await this.batchGetItem(input)
      case 'BatchWriteItem': return await this.batchWriteItem(input)
      case 'TransactWriteItems': return await this.transactWriteItems(input)
      case 'CreateTable': return await this.createTable(input)
      case 'DescribeTable': return { Table: describe(await this.store.readSchema(requiredString(input, 'TableName'))) }
      case 'DeleteTable': return { TableDescription: describe(await this.store.deleteTable(requiredString(input, 'TableName'))) }
      case 'ListTables': return await this.listTables(input)
      case 'UpdateTimeToLive': return await this.updateTimeToLive(input)
      case 'DescribeTimeToLive': return await this.describeTimeToLive(input)
      default:
        throw new DynamoDbCompatError('UnknownOperationException', `Operation ${operation} is not supported by the DynamoDB compat layer`)
    }
  }

  /**
   * Answers GetItem.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async getItem(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    const placeholders = readPlaceholders(input)
    const projection = readProjection(input, placeholders)
    placeholders.assertAllUsed()
    const { itemKey } = readPrimaryKey(schema, parseItem(field(input, 'Key')), true)
    const item = (await this.store.getItems(schema, [itemKey])).get(itemKey)
    return item ? { Item: projection ? projectItem(item, projection) : item } : {}
  }

  /**
   * Answers PutItem.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async putItem(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    const write = preparePut(schema, input)
    const returnValues = optionalString(input, 'ReturnValues') ?? 'NONE'
    if (returnValues !== 'NONE' && returnValues !== 'ALL_OLD') throw validation('ReturnValues must be NONE or ALL_OLD for PutItem')
    const old = await this.runSingle(write)
    return returnValues === 'ALL_OLD' && old ? { Attributes: old } : {}
  }

  /**
   * Answers UpdateItem.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async updateItem(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    const { write, updatedPaths, writtenPaths } = prepareUpdate(schema, input)
    const returnValues = optionalString(input, 'ReturnValues') ?? 'NONE'
    if (!['NONE', 'ALL_OLD', 'ALL_NEW', 'UPDATED_OLD', 'UPDATED_NEW'].includes(returnValues)) {
      throw validation('Invalid ReturnValues')
    }
    let written: Item | undefined
    const apply = write.apply
    const old = await this.runSingle({
      ...write,
      apply: (current) => {
        const next = apply(current)
        if (next !== 'keep') written = next
        return next
      },
    })
    const pick = (item: Item | undefined, paths: DocumentPath[]) => item ? projectItem(item, paths) : undefined
    const attributes = returnValues === 'ALL_OLD' ? old
      : returnValues === 'ALL_NEW' ? written
        : returnValues === 'UPDATED_OLD' ? pick(old, updatedPaths)
          : returnValues === 'UPDATED_NEW' ? pick(written, writtenPaths())
            : undefined
    return attributes && Object.keys(attributes).length > 0 ? { Attributes: attributes } : {}
  }

  /**
   * Answers DeleteItem.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async deleteItem(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    const write = prepareDelete(schema, input)
    const returnValues = optionalString(input, 'ReturnValues') ?? 'NONE'
    if (returnValues !== 'NONE' && returnValues !== 'ALL_OLD') throw validation('ReturnValues must be NONE or ALL_OLD for DeleteItem')
    const old = await this.runSingle(write)
    return returnValues === 'ALL_OLD' && old ? { Attributes: old } : {}
  }

  /**
   * Runs one conditional single-item write.
   *
   * @param write - Prepared write.
   * @returns The item stored before the write.
   */
  private async runSingle(write: PreparedWrite): Promise<Item | undefined> {
    return await this.store.write([write], (current) => {
      const old = current(write.schema, write.itemKey)
      if (write.condition && !evaluateCondition(old ?? {}, write.condition)) {
        throw new DynamoDbCompatError('ConditionalCheckFailedException', 'The conditional request failed',
          write.returnOldOnFailure && old ? { item: old } : {})
      }
      const next = write.apply(old)
      return { writes: next === 'keep' ? [] : [toItemWrite(write, next)], result: old }
    })
  }

  /**
   * Answers TransactWriteItems: every condition is checked and every write applied in one
   * PostgreSQL transaction, or nothing is written.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async transactWriteItems(input: unknown): Promise<Record<string, unknown>> {
    const entries = optionalArray(input, 'TransactItems')
    if (entries.length === 0 || entries.length > 100) {
      throw validation('Member must have length less than or equal to 100 and greater than or equal to 1: TransactItems')
    }
    const token = optionalString(input, 'ClientRequestToken')
    const requestToken = token === undefined ? undefined : {
      token,
      fingerprint: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
      replay: () => undefined,
    }
    // A retry of a committed request is answered before its tables are read, so it still
    // succeeds after a table it wrote has been deleted or created again.
    if (requestToken && await this.store.isCommittedRequest(requestToken)) return {}
    let writes: PreparedWrite[]
    try {
      writes = await this.planTransaction(entries)
    } catch (error: unknown) {
      // The first request may have committed after the check above; its retry is then a replay,
      // not a failure of the current tables.
      if (requestToken && await this.store.isCommittedRequest(requestToken)) return {}
      throw error
    }
    const seen = new Set<string>()
    for (const write of writes) {
      const id = `${write.schema.name}\u0000${write.itemKey}`
      if (seen.has(id)) throw validation('Transaction request cannot include multiple operations on one item')
      seen.add(id)
    }
    await this.store.write(writes, (current) => {
      const itemWrites: ItemWrite[] = []
      // Each action reports its own reason: a failed condition, or a write that the stored item
      // makes invalid (a wrong operand type, a bad document path, an item over 400 KB).
      const reasons: CancellationReason[] = writes.map((write) => {
        const old = current(write.schema, write.itemKey)
        if (write.condition && !evaluateCondition(old ?? {}, write.condition)) {
          return {
            Code: 'ConditionalCheckFailed',
            Message: 'The conditional request failed',
            ...(write.returnOldOnFailure && old ? { Item: old } : {}),
          }
        }
        try {
          const next = write.apply(old)
          if (next !== 'keep') itemWrites.push(toItemWrite(write, next))
          return { Code: 'None' }
        } catch (error: unknown) {
          if (error instanceof DynamoDbCompatError && error.errorName === 'ValidationException') {
            return { Code: 'ValidationError', Message: error.message }
          }
          throw error
        }
      })
      if (reasons.some((reason) => reason.Code !== 'None')) {
        throw new DynamoDbCompatError(
          'TransactionCanceledException',
          `Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons.map((reason) => reason.Code).join(', ')}]`,
          { cancellationReasons: reasons },
        )
      }
      const total = itemWrites.reduce((sum, write) => sum + (write.item ? itemSize(write.item) : 0), 0)
      if (total > MAX_TRANSACTION_BYTES) throw validation('Transaction request cannot be larger than 4 MB')
      return { writes: itemWrites, result: undefined }
    }, requestToken)
    return {}
  }

  /**
   * Plans the writes of a TransactWriteItems request. Every operation on one table is planned
   * with the same definition, read once per request.
   *
   * @param entries - TransactItems of the request.
   * @returns The prepared writes, in request order.
   */
  private async planTransaction(entries: readonly unknown[]): Promise<PreparedWrite[]> {
    const writes: PreparedWrite[] = []
    const schemas = new Map<string, TableSchema>()
    for (const entry of entries) {
      const [kind, ...extra] = Object.keys(typeof entry === 'object' && entry !== null ? entry : {})
      if (!kind || extra.length > 0) throw validation('Each TransactItem must have exactly one operation')
      const operation = field(entry, kind)
      const tableName = requiredString(operation, 'TableName')
      const schema = schemas.get(tableName) ?? await this.store.readSchema(tableName)
      schemas.set(tableName, schema)
      if (kind === 'Put') writes.push(preparePut(schema, operation))
      else if (kind === 'Update') writes.push(prepareUpdate(schema, operation).write)
      else if (kind === 'Delete') writes.push(prepareDelete(schema, operation))
      else if (kind === 'ConditionCheck') writes.push(prepareConditionCheck(schema, operation))
      else throw validation(`Unknown TransactItem operation ${kind}`)
    }
    return writes
  }

  /**
   * Answers BatchWriteItem. Every request is applied, so UnprocessedItems is always empty.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async batchWriteItem(input: unknown): Promise<Record<string, unknown>> {
    const requestItems = field(input, 'RequestItems')
    const writes: PreparedWrite[] = []
    for (const [tableName, requests] of Object.entries(typeof requestItems === 'object' && requestItems !== null ? requestItems : {})) {
      const schema = await this.store.readSchema(tableName)
      for (const request of Array.isArray(requests) ? requests : []) {
        const put = field(request, 'PutRequest')
        const remove = field(request, 'DeleteRequest')
        if ((put === undefined) === (remove === undefined)) {
          throw validation('Each WriteRequest must have exactly one of PutRequest or DeleteRequest')
        }
        if (put !== undefined) writes.push(preparePut(schema, { Item: field(put, 'Item') }))
        else writes.push(prepareDelete(schema, { Key: field(remove, 'Key') }))
      }
    }
    if (writes.length === 0 || writes.length > 25) {
      throw validation('Member must have length less than or equal to 25 and greater than or equal to 1: RequestItems')
    }
    const ids = new Set(writes.map((write) => `${write.schema.name}\u0000${write.itemKey}`))
    if (ids.size !== writes.length) throw validation('Provided list of item keys contains duplicates')
    await this.store.write(writes, (current) => ({
      writes: writes.flatMap((write) => {
        const next = write.apply(current(write.schema, write.itemKey))
        return next === 'keep' ? [] : [toItemWrite(write, next)]
      }),
      result: undefined,
    }))
    return { UnprocessedItems: {} }
  }

  /**
   * Answers BatchGetItem. Items are read in request order until the next one would pass the
   * 16 MB response limit; the keys left over come back in UnprocessedKeys, like DynamoDB.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async batchGetItem(input: unknown): Promise<Record<string, unknown>> {
    const requestItems = field(input, 'RequestItems')
    const tables = await Promise.all(Object.entries(typeof requestItems === 'object' && requestItems !== null ? requestItems : {})
      .map(async ([tableName, request]) => {
        const schema = await this.store.readSchema(tableName)
        const placeholders = readPlaceholders(request)
        const projection = readProjection(request, placeholders)
        placeholders.assertAllUsed()
        const keys = optionalArray(request, 'Keys').map((key) => ({ key, itemKey: readPrimaryKey(schema, parseItem(key), true).itemKey }))
        if (new Set(keys.map((key) => key.itemKey)).size !== keys.length) throw validation('Provided list of item keys contains duplicates')
        return { tableName, request, schema, projection, keys }
      }))
    const total = tables.reduce((sum, table) => sum + table.keys.length, 0)
    if (total === 0 || total > MAX_BATCH_GET_KEYS) throw validation('Too many items requested for the BatchGetItem call')
    // Maps keep a table named __proto__ as data; Object.fromEntries below makes own properties.
    const responses = new Map<string, Item[]>()
    const unprocessed = new Map<string, unknown>()
    const budget: ResponseBudget = { remaining: MAX_BATCH_GET_BYTES, readAny: false, full: false }
    for (const table of tables) {
      // The stored sizes choose what to load; the loaded items are measured again, because an
      // item can grow between the two reads.
      const sizes = await this.store.getItemSizes(table.schema, table.keys.map((key) => key.itemKey))
      const estimate = { ...budget }
      const chosen = new Set(table.keys.filter((key) => takeFromBudget(estimate, sizes.get(key.itemKey) ?? 0)).map((key) => key.itemKey))
      const items = await this.store.getItems(table.schema, [...chosen])
      const returned: Item[] = []
      const left: unknown[] = []
      for (const key of table.keys) {
        const item = items.get(key.itemKey)
        if (!chosen.has(key.itemKey) || !takeFromBudget(budget, item ? itemSize(item) : 0)) {
          budget.full = true
          left.push(key.key)
          continue
        }
        if (item) returned.push(table.projection ? projectItem(item, table.projection) : item)
      }
      responses.set(table.tableName, returned)
      const request = typeof table.request === 'object' && table.request !== null ? table.request : {}
      if (left.length > 0) unprocessed.set(table.tableName, { ...request, Keys: left })
    }
    return { Responses: Object.fromEntries(responses), UnprocessedKeys: Object.fromEntries(unprocessed) }
  }

  /**
   * Answers Query.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async query(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    const index = readIndex(schema, input)
    const keyDefinition = index?.key ?? schema.key
    const placeholders = readPlaceholders(input)
    const keyCondition = readKeyCondition(
      keyDefinition,
      parseCondition(requiredString(input, 'KeyConditionExpression'), placeholders),
    )
    return await this.readPage(input, schema, index, placeholders, keyCondition)
  }

  /**
   * Answers Scan.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async scan(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    return await this.readPage(input, schema, readIndex(schema, input), readPlaceholders(input), undefined)
  }

  /**
   * Reads one Query or Scan page: Limit and the 1 MB budget count entries before the filter, like DynamoDB.
   *
   * @param input - Request body.
   * @param schema - Table schema.
   * @param index - Index read, if any.
   * @param placeholders - Request placeholders.
   * @param keyCondition - Query key condition; `undefined` for a Scan.
   * @returns Response body.
   */
  private async readPage(
    input: unknown,
    schema: TableSchema,
    index: IndexSchema | undefined,
    placeholders: ExpressionPlaceholders,
    keyCondition: { hash: AttributeValue, range: RangeCondition | undefined } | undefined,
  ): Promise<Record<string, unknown>> {
    const filterText = optionalString(input, 'FilterExpression')
    if (filterText === '') throw validation('Invalid FilterExpression: The expression can not be empty;')
    const filter = filterText === undefined ? undefined : parseCondition(filterText, placeholders)
    const projection = readProjection(input, placeholders)
    placeholders.assertAllUsed()
    const select = optionalString(input, 'Select') ?? (projection ? 'SPECIFIC_ATTRIBUTES' : index ? 'ALL_PROJECTED_ATTRIBUTES' : 'ALL_ATTRIBUTES')
    if (select !== 'ALL_ATTRIBUTES' && select !== 'COUNT' && select !== 'SPECIFIC_ATTRIBUTES' && select !== 'ALL_PROJECTED_ATTRIBUTES') {
      throw validation('Invalid Select')
    }
    if (projection && select !== 'SPECIFIC_ATTRIBUTES') {
      throw validation(`One or more parameter values were invalid: Cannot specify the ProjectionExpression when choosing to get ${select}`)
    }
    if (projection && index?.global && index.projection.type !== 'ALL') {
      // A global index answers only from what it projects, so DynamoDB refuses other attributes.
      const projected = indexAttributeNames(schema, index)
      for (const path of projection) {
        const [first] = path
        if (first?.kind === 'name' && !projected.has(first.name)) {
          throw validation(`One or more parameter values were invalid: Global secondary index ${index.name} does not project ${first.name}`)
        }
      }
    }
    if (!index && select === 'ALL_PROJECTED_ATTRIBUTES') {
      throw validation('One or more parameter values were invalid: Select type ALL_PROJECTED_ATTRIBUTES is supported only for a secondary index')
    }
    if (index?.global && index.projection.type !== 'ALL' && select === 'ALL_ATTRIBUTES') {
      throw validation('One or more parameter values were invalid: Select type ALL_ATTRIBUTES is not supported for global secondary index because its projection type is not ALL')
    }
    // A local index reads non-projected attributes from its table when the request asks for
    // them, so filters and requested attributes see the whole item, like DynamoDB.
    const wholeItems = !index || (!index.global && (select === 'ALL_ATTRIBUTES' || select === 'SPECIFIC_ATTRIBUTES'))
    const limitValue = field(input, 'Limit')
    if (limitValue !== undefined && (typeof limitValue !== 'number' || !Number.isInteger(limitValue) || limitValue < 1)) {
      throw validation('Limit must be a positive integer')
    }
    const limit = Math.min(typeof limitValue === 'number' ? limitValue : MAX_PAGE_ITEMS, MAX_PAGE_ITEMS)
    const keyDefinition = index?.key ?? schema.key
    const startKeyValue = field(input, 'ExclusiveStartKey')
    const after = startKeyValue === undefined ? undefined : readStartKey(schema, index, parseItem(startKeyValue))
    const forward = field(input, 'ScanIndexForward') !== false
    const segment = readSegment(input)
    const page = await this.store.readIndex({
      schema,
      indexName: index?.name ?? PRIMARY_INDEX,
      rangeAttribute: keyDefinition.range,
      hash: keyCondition ? encodeKeyValue(keyDefinition.hash, keyCondition.hash) : undefined,
      rangeCondition: keyCondition?.range,
      forward,
      after,
      limit,
      maxBytes: MAX_PAGE_BYTES,
      segment,
    })
    const rows = page.items
    const visible = rows.map((row) => wholeItems ? row.item : projectIndexItem(schema, index, row.item))
    const matched = filter ? visible.filter((item) => evaluateCondition(item, filter)) : visible
    const last = rows.at(-1)
    return {
      Count: matched.length,
      ScannedCount: rows.length,
      ...(select === 'COUNT' ? {} : { Items: projection ? matched.map((item) => projectItem(item, projection)) : matched }),
      ...(page.more && last ? { LastEvaluatedKey: buildLastEvaluatedKey(schema, index, last.item) } : {}),
    }
  }

  /**
   * Answers ListTables one page at a time, like DynamoDB: at most 100 names, with
   * LastEvaluatedTableName when more remain.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async listTables(input: unknown): Promise<Record<string, unknown>> {
    const limitValue = field(input, 'Limit')
    if (limitValue !== undefined && (typeof limitValue !== 'number' || !Number.isInteger(limitValue) || limitValue < 1 || limitValue > MAX_LIST_TABLES)) {
      throw validation(`Limit must be an integer from 1 to ${MAX_LIST_TABLES}`)
    }
    const limit = typeof limitValue === 'number' ? limitValue : MAX_LIST_TABLES
    const { names, more } = await this.store.listTables(optionalString(input, 'ExclusiveStartTableName'), limit)
    const last = names.at(-1)
    return { TableNames: names, ...(more && last !== undefined ? { LastEvaluatedTableName: last } : {}) }
  }

  /**
   * Answers CreateTable.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async createTable(input: unknown): Promise<Record<string, unknown>> {
    // Like DynamoDB, each created table gets its own TableId, so a write planned for a deleted
    // table is not applied to a table created again under the same name and definition.
    const schema = parseTableSchema({ ...(typeof input === 'object' && input !== null ? input : {}), TableId: randomUUID() })
    await this.store.createTable(schema)
    return { TableDescription: describe(schema) }
  }

  /**
   * Answers UpdateTimeToLive by recording the TTL attribute. Expired items are not deleted yet.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async updateTimeToLive(input: unknown): Promise<Record<string, unknown>> {
    const specification = field(input, 'TimeToLiveSpecification')
    const enabled = field(specification, 'Enabled')
    const attributeName = field(specification, 'AttributeName')
    if (typeof enabled !== 'boolean' || typeof attributeName !== 'string' || attributeName.length === 0) {
      throw validation('TimeToLiveSpecification needs Enabled and AttributeName')
    }
    await this.store.updateTimeToLive(requiredString(input, 'TableName'), { Enabled: enabled, AttributeName: attributeName })
    return { TimeToLiveSpecification: { Enabled: enabled, AttributeName: attributeName } }
  }

  /**
   * Answers DescribeTimeToLive.
   *
   * @param input - Request body.
   * @returns Response body.
   */
  private async describeTimeToLive(input: unknown): Promise<Record<string, unknown>> {
    const schema = await this.store.readSchema(requiredString(input, 'TableName'))
    const specification = schema.definition.TimeToLiveSpecification
    const enabled = field(specification, 'Enabled') === true
    return {
      TimeToLiveDescription: enabled
        ? { TimeToLiveStatus: 'ENABLED', AttributeName: field(specification, 'AttributeName') }
        : { TimeToLiveStatus: 'DISABLED' },
    }
  }
}

/** What is left of the BatchGetItem response size. */
type ResponseBudget = {
  /** Bytes still free. */
  remaining: number
  /** Whether an item was already taken, so the response is never empty. */
  readAny: boolean
  /** Whether an item did not fit, after which no later item is taken. */
  full: boolean
}

/**
 * Takes an item from the response budget when it still fits.
 *
 * @param budget - Budget to change in place.
 * @param size - Item size in bytes; zero for an absent item.
 * @returns Whether the item is returned.
 */
function takeFromBudget(budget: ResponseBudget, size: number): boolean {
  budget.full ||= budget.readAny && size > budget.remaining
  if (budget.full) return false
  budget.remaining -= size
  budget.readAny ||= size > 0
  return true
}

/**
 * Builds the store write of a prepared write.
 *
 * @param write - Prepared write.
 * @param item - New item, or `undefined` to delete.
 * @returns The store write.
 */
function toItemWrite(write: PreparedWrite, item: Item | undefined): ItemWrite {
  if (item && itemSize(item) > MAX_ITEM_BYTES) throw validation('Item size has exceeded the maximum allowed size')
  // An update can give an index key attribute a wrong type, so the new item is checked here,
  // where a transaction still reports it as the reason of this action.
  if (item) {
    // DynamoDB counts an item and all its local index entries together against 400 KB.
    let size = itemSize(item)
    for (const index of write.schema.indexes.values()) {
      const entry = readIndexEntry(index.name, index.key, item)
      if (!index.global && entry) size += itemSize(projectIndexItem(write.schema, index, item))
    }
    if (size > MAX_ITEM_BYTES) {
      throw validation('Item size has exceeded the maximum allowed size: the item and its local secondary index entries are larger than 400 KB')
    }
  }
  return { schema: write.schema, itemKey: write.itemKey, item }
}

/**
 * Reads ExpressionAttributeNames and ExpressionAttributeValues.
 *
 * @param input - Request body or transaction entry.
 * @returns Placeholder tables.
 */
function readPlaceholders(input: unknown): ExpressionPlaceholders {
  const names = field(input, 'ExpressionAttributeNames')
  const values = field(input, 'ExpressionAttributeValues')
  const nameTable: Record<string, string> = {}
  for (const [placeholder, name] of Object.entries(typeof names === 'object' && names !== null ? names : {})) {
    if (typeof name !== 'string') throw validation('ExpressionAttributeNames values must be strings')
    nameTable[placeholder] = name
  }
  return new ExpressionPlaceholders(nameTable, values === undefined ? undefined : parseItem(values))
}

/**
 * Parses the optional ConditionExpression of a write.
 *
 * @param input - Request body or transaction entry.
 * @param placeholders - Placeholder tables.
 * @returns The condition, if any.
 */
function readConditionExpression(input: unknown, placeholders: ExpressionPlaceholders): Condition | undefined {
  const text = optionalString(input, 'ConditionExpression')
  if (text === undefined) return undefined
  if (text.length === 0) throw validation('Invalid ConditionExpression: The expression can not be empty;')
  return parseCondition(text, placeholders)
}

/**
 * Parses the optional ProjectionExpression.
 *
 * @param input - Request body.
 * @param placeholders - Placeholder tables.
 * @returns The projected paths, if any.
 */
function readProjection(input: unknown, placeholders: ExpressionPlaceholders): DocumentPath[] | undefined {
  const text = optionalString(input, 'ProjectionExpression')
  if (text === '') throw validation('Invalid ProjectionExpression: The expression can not be empty;')
  return text === undefined ? undefined : parseProjection(text, placeholders)
}

/**
 * Reads whether a failed condition returns the stored item.
 *
 * @param input - Request body or transaction entry.
 * @returns Whether ALL_OLD was asked for.
 */
function readReturnOldOnFailure(input: unknown): boolean {
  return optionalString(input, 'ReturnValuesOnConditionCheckFailure') === 'ALL_OLD'
}

/**
 * Prepares a Put.
 *
 * @param schema - Table schema.
 * @param input - Put input.
 * @returns The prepared write.
 */
function preparePut(schema: TableSchema, input: unknown): PreparedWrite {
  const item = parseItem(field(input, 'Item'))
  const { itemKey } = readPrimaryKey(schema, item, false)
  for (const index of schema.indexes.values()) readIndexEntry(index.name, index.key, item)
  const placeholders = readPlaceholders(input)
  const condition = readConditionExpression(input, placeholders)
  placeholders.assertAllUsed()
  return { schema, itemKey, condition, returnOldOnFailure: readReturnOldOnFailure(input), apply: () => item }
}

/**
 * Prepares an Update.
 *
 * @param schema - Table schema.
 * @param input - Update input.
 * @returns The prepared write and the document paths for UPDATED_OLD and UPDATED_NEW.
 */
function prepareUpdate(schema: TableSchema, input: unknown): {
  /** Prepared write. */
  write: PreparedWrite
  /** Document paths the update expression touches in the old item, for UPDATED_OLD. */
  updatedPaths: DocumentPath[]
  /** Paths that hold written values in the item of the last applied update, for UPDATED_NEW. */
  writtenPaths: () => DocumentPath[]
} {
  const { key, itemKey } = readPrimaryKey(schema, parseItem(field(input, 'Key')), true)
  const placeholders = readPlaceholders(input)
  const updateText = optionalString(input, 'UpdateExpression')
  const actions = updateText ? parseUpdate(updateText, placeholders) : []
  const condition = readConditionExpression(input, placeholders)
  placeholders.assertAllUsed()
  const keyNames = Object.keys(key)
  let writtenPaths: DocumentPath[] = []
  return {
    write: {
      schema,
      itemKey,
      condition,
      returnOldOnFailure: readReturnOldOnFailure(input),
      apply: (current) => {
        const result = applyUpdate(current ?? key, actions, keyNames)
        writtenPaths = result.writtenPaths
        return result.item
      },
    },
    updatedPaths: actions.map((action) => action.path),
    writtenPaths: () => writtenPaths,
  }
}

/**
 * Prepares a Delete.
 *
 * @param schema - Table schema.
 * @param input - Delete input.
 * @returns The prepared write.
 */
function prepareDelete(schema: TableSchema, input: unknown): PreparedWrite {
  const { itemKey } = readPrimaryKey(schema, parseItem(field(input, 'Key')), true)
  const placeholders = readPlaceholders(input)
  const condition = readConditionExpression(input, placeholders)
  placeholders.assertAllUsed()
  return {
    schema,
    itemKey,
    condition,
    returnOldOnFailure: readReturnOldOnFailure(input),
    apply: (current) => current === undefined ? 'keep' : undefined,
  }
}

/**
 * Prepares a ConditionCheck.
 *
 * @param schema - Table schema.
 * @param input - ConditionCheck input.
 * @returns The prepared write, which writes nothing.
 */
function prepareConditionCheck(schema: TableSchema, input: unknown): PreparedWrite {
  const { itemKey } = readPrimaryKey(schema, parseItem(field(input, 'Key')), true)
  const placeholders = readPlaceholders(input)
  const condition = parseCondition(requiredString(input, 'ConditionExpression'), placeholders)
  placeholders.assertAllUsed()
  return { schema, itemKey, condition, returnOldOnFailure: readReturnOldOnFailure(input), apply: () => 'keep' }
}

/**
 * Reads the IndexName of a Query or Scan.
 *
 * @param schema - Table schema.
 * @param input - Request body.
 * @returns The index, or `undefined` for the table itself.
 */
function readIndex(schema: TableSchema, input: unknown): IndexSchema | undefined {
  const name = optionalString(input, 'IndexName')
  if (name === undefined) return undefined
  const index = schema.indexes.get(name)
  if (!index) throw validation(`The table does not have the specified index: ${name}`)
  if (index.global && field(input, 'ConsistentRead') === true) {
    throw validation('Consistent reads are not supported on global secondary indexes')
  }
  return index
}

/**
 * Reads the parallel scan segment of a Scan.
 *
 * @param input - Request body.
 * @returns The segment, or `undefined` for a whole-table read.
 */
function readSegment(input: unknown): { segment: number, total: number } | undefined {
  const total = field(input, 'TotalSegments')
  const segment = field(input, 'Segment')
  if (total === undefined && segment === undefined) return undefined
  if (
    typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > 1_000_000 ||
    typeof segment !== 'number' || !Number.isInteger(segment) || segment < 0 || segment >= total
  ) {
    throw validation('Segment must be an integer from 0 to TotalSegments - 1, and TotalSegments from 1 to 1000000')
  }
  return { segment, total }
}

/**
 * Splits a key condition into the partition key value and the sort key condition, accepting only
 * the shapes DynamoDB accepts.
 *
 * @param keyDefinition - Key of the table or index.
 * @param condition - Parsed KeyConditionExpression.
 * @returns The partition key value and sort key condition.
 */
function readKeyCondition(keyDefinition: KeyDefinition, condition: Condition): {
  /** Partition key value. */
  hash: AttributeValue
  /** Sort key condition. */
  range: RangeCondition | undefined
} {
  const parts = condition.kind === 'and' ? [condition.left, condition.right] : [condition]
  if (parts.some((part) => part.kind === 'and' || part.kind === 'or' || part.kind === 'not')) {
    throw validation('Invalid KeyConditionExpression: only one partition key and one sort key condition are allowed')
  }
  const isPath = (operand: Operand, name: string) => {
    const [first, ...rest] = operand.kind === 'path' ? operand.path : []
    return rest.length === 0 && first?.kind === 'name' && first.name === name
  }
  const valueOf = (operand: Operand): AttributeValue => {
    if (operand.kind !== 'value') throw validation('Invalid KeyConditionExpression operand')
    return operand.value
  }
  let hash: AttributeValue | undefined
  let range: RangeCondition | undefined
  for (const part of parts) {
    if (part.kind === 'compare' && part.operator === '=' && isPath(part.left, keyDefinition.hash.name)) {
      if (hash) throw validation('Invalid KeyConditionExpression: only one partition key condition is allowed')
      hash = valueOf(part.right)
      continue
    }
    const rangeAttribute = keyDefinition.range
    if (!rangeAttribute) throw validation('Query key condition not supported')
    const encode = (operand: Operand) => encodeKeyValue(rangeAttribute, valueOf(operand))
    if (part.kind === 'compare' && part.operator !== '<>' && isPath(part.left, rangeAttribute.name)) {
      range = { kind: 'compare', operator: part.operator, value: encode(part.right) }
    } else if (part.kind === 'between' && isPath(part.subject, rangeAttribute.name)) {
      range = { kind: 'between', low: encode(part.low), high: encode(part.high) }
    } else if (part.kind === 'begins_with' && isPath(part.subject, rangeAttribute.name)) {
      range = { kind: 'begins_with', prefix: encode(part.prefix) }
    } else {
      throw validation('Query key condition not supported')
    }
  }
  if (!hash) throw validation('Query condition missed key schema element')
  return { hash, range }
}

/**
 * Reads the index position of an ExclusiveStartKey.
 *
 * @param schema - Table schema.
 * @param index - Index read, if any.
 * @param startKey - ExclusiveStartKey.
 * @returns The sort key and item key to resume after.
 */
function readStartKey(schema: TableSchema, index: IndexSchema | undefined, startKey: Item) {
  const { itemKey } = readPrimaryKey(schema, startKey, false)
  const entry = readIndexEntry(index?.name ?? PRIMARY_INDEX, index?.key ?? schema.key, startKey)
  if (!entry) throw validation('The provided starting key is invalid')
  return { range: entry.range, itemKey }
}

/**
 * Builds a TableDescription.
 *
 * @param schema - Table schema.
 * @returns The description.
 */
function describe(schema: TableSchema): Record<string, unknown> {
  const { definition } = schema
  const indexes = optionalArray(definition, 'GlobalSecondaryIndexes')
  return {
    ...definition,
    TableStatus: 'ACTIVE',
    ...(indexes.length > 0
      ? {
        GlobalSecondaryIndexes: indexes.map((index) => ({
          ...(typeof index === 'object' && index !== null ? index : {}),
          IndexStatus: 'ACTIVE',
        })),
      }
      : {}),
  }
}
