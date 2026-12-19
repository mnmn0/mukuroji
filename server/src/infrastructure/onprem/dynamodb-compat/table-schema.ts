import { createHash } from 'node:crypto'
import {
  normalizeNumber,
  readAttribute,
  typeOf,
  validation,
  writeAttribute,
  type AttributeValue,
  type Item,
  type KeyAttributeType,
} from './attribute-value'

/** One key attribute of a table or index. */
export type KeyAttribute = {
  /** Attribute name. */
  name: string
  /** Scalar type declared in AttributeDefinitions. */
  type: KeyAttributeType
}

/** Hash and optional range key of a table or index. */
export type KeyDefinition = {
  /** Partition key. */
  hash: KeyAttribute
  /** Sort key, when the table or index has one. */
  range: KeyAttribute | undefined
}

/** Which attributes an index returns. */
export type IndexProjection =
  | { /** Every attribute. */ type: 'ALL' }
  | { /** Only table and index keys. */ type: 'KEYS_ONLY' }
  | { /** Keys plus the listed attributes. */ type: 'INCLUDE', /** Extra projected attributes. */ attributes: string[] }

/** One secondary index of a table. */
export type IndexSchema = {
  /** Index name. */
  name: string
  /** Index key. */
  key: KeyDefinition
  /** Projected attributes. */
  projection: IndexProjection
  /** Whether this is a global index, which DynamoDB never reads with ConsistentRead. */
  global: boolean
}

/** Everything the compat layer needs to know about one table. */
export type TableSchema = {
  /** Table name. */
  name: string
  /** Primary key. */
  key: KeyDefinition
  /** Global and local secondary indexes by name. */
  indexes: ReadonlyMap<string, IndexSchema>
  /** CreateTable input as received, returned by DescribeTable. */
  definition: Record<string, unknown>
}

/** DynamoDB's size limit of a partition key value in bytes. */
const MAX_HASH_KEY_BYTES = 2048

/** DynamoDB's size limit of a sort key value in bytes. */
const MAX_RANGE_KEY_BYTES = 1024

/**
 * Digests a typed key value into fixed-length text.
 *
 * @param typed - Type tag and value text.
 * @returns Hex SHA-256 of the text.
 */
function digestKey(typed: string): string {
  return createHash('sha256').update(typed).digest('hex')
}

/** Index name the store uses for a table's own primary key entries. */
export const PRIMARY_INDEX = ''

/** A key attribute value split into the store columns that order and match it. */
export type EncodedKeyValue = {
  /**
   * Fixed-length digest of the typed value, equal exactly when the values are equal, so store
   * rows and their B-tree entries stay small for keys up to DynamoDB's size limits.
   */
  text: string
  /** Size of the value in bytes as DynamoDB counts it for key size limits. */
  size: number
  /** String sort value, compared by byte order. */
  string: string | null
  /** Number sort value as canonical decimal text. */
  number: string | null
  /** Binary sort value as base64 text. */
  binary: string | null
}

/** The store row of one item in one index. */
export type IndexEntry = {
  /** Index name, {@link PRIMARY_INDEX} for the table itself. */
  indexName: string
  /** Encoded partition key. */
  hash: EncodedKeyValue
  /** Encoded sort key, when the index has one. */
  range: EncodedKeyValue | undefined
}

/**
 * Reads a property of an untrusted JSON object.
 *
 * @param value - JSON value.
 * @param name - Property name.
 * @returns The property value, or `undefined`.
 */
export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

/**
 * Reads a required string property of an untrusted JSON object.
 *
 * @param value - JSON value.
 * @param name - Property name.
 * @returns The string.
 */
export function requiredString(value: unknown, name: string): string {
  const text = field(value, name)
  if (typeof text !== 'string' || text.length === 0) throw validation(`${name} is required`)
  return text
}

/**
 * Reads an optional string property of an untrusted JSON object.
 *
 * @param value - JSON value.
 * @param name - Property name.
 * @returns The string, or `undefined`.
 */
export function optionalString(value: unknown, name: string): string | undefined {
  const text = field(value, name)
  if (text === undefined) return undefined
  if (typeof text !== 'string') throw validation(`${name} must be a string`)
  return text
}

/**
 * Reads an optional array property of an untrusted JSON object.
 *
 * @param value - JSON value.
 * @param name - Property name.
 * @returns The array, empty when absent.
 */
export function optionalArray(value: unknown, name: string): unknown[] {
  const list = field(value, name)
  if (list === undefined) return []
  if (!Array.isArray(list)) throw validation(`${name} must be a list`)
  return list
}

/**
 * Parses a CreateTable input (or a stored definition) into a table schema.
 *
 * @param definition - CreateTable input.
 * @returns The schema.
 */
export function parseTableSchema(definition: unknown): TableSchema {
  const name = requiredString(definition, 'TableName')
  const types = new Map<string, KeyAttributeType>()
  for (const attribute of optionalArray(definition, 'AttributeDefinitions')) {
    const type = field(attribute, 'AttributeType')
    if (type !== 'S' && type !== 'N' && type !== 'B') throw validation('Invalid AttributeType')
    types.set(requiredString(attribute, 'AttributeName'), type)
  }
  const indexes = new Map<string, IndexSchema>()
  const globalIndexes = optionalArray(definition, 'GlobalSecondaryIndexes')
  for (const index of [...globalIndexes, ...optionalArray(definition, 'LocalSecondaryIndexes')]) {
    const indexName = requiredString(index, 'IndexName')
    if (indexName === PRIMARY_INDEX || indexes.has(indexName)) throw validation(`Duplicate index name ${indexName}`)
    indexes.set(indexName, {
      name: indexName,
      key: parseKeySchema(field(index, 'KeySchema'), types),
      projection: parseProjection(field(index, 'Projection')),
      global: globalIndexes.includes(index),
    })
  }
  const record = typeof definition === 'object' && definition !== null ? { ...definition } : {}
  return { name, key: parseKeySchema(field(definition, 'KeySchema'), types), indexes, definition: record }
}

/**
 * Parses a KeySchema list.
 *
 * @param keySchema - KeySchema value.
 * @param types - Declared attribute types.
 * @returns The key definition.
 */
function parseKeySchema(keySchema: unknown, types: ReadonlyMap<string, KeyAttributeType>): KeyDefinition {
  if (!Array.isArray(keySchema)) throw validation('KeySchema is required')
  const read = (keyType: 'HASH' | 'RANGE'): KeyAttribute | undefined => {
    const element = keySchema.find((candidate) => field(candidate, 'KeyType') === keyType)
    if (element === undefined) return undefined
    const name = requiredString(element, 'AttributeName')
    const type = types.get(name)
    if (!type) throw validation(`Key attribute ${name} is missing from AttributeDefinitions`)
    return { name, type }
  }
  const hash = read('HASH')
  if (!hash) throw validation('KeySchema needs a HASH key')
  return { hash, range: read('RANGE') }
}

/**
 * Parses an index Projection.
 *
 * @param projection - Projection value.
 * @returns The projection.
 */
function parseProjection(projection: unknown): IndexProjection {
  const type = field(projection, 'ProjectionType') ?? 'ALL'
  if (type === 'ALL' || type === 'KEYS_ONLY') return { type }
  if (type === 'INCLUDE') {
    return {
      type,
      attributes: optionalArray(projection, 'NonKeyAttributes').filter((name) => typeof name === 'string'),
    }
  }
  throw validation('Invalid ProjectionType')
}

/**
 * Encodes one key attribute value into store columns.
 *
 * @param attribute - Key attribute definition.
 * @param value - Value from an item or a key.
 * @returns The encoded value.
 */
export function encodeKeyValue(attribute: KeyAttribute, value: AttributeValue): EncodedKeyValue {
  if (typeOf(value) !== attribute.type) {
    throw validation(`One or more parameter values were invalid: Type mismatch for key ${attribute.name} expected: ${attribute.type} actual: ${typeOf(value)}`)
  }
  if ('S' in value) {
    if (value.S.length === 0) throw validation(`One or more parameter values are not valid. The AttributeValue for a key attribute cannot contain an empty string value. Key: ${attribute.name}`)
    return { text: digestKey(`S:${value.S}`), size: Buffer.byteLength(value.S, 'utf8'), string: value.S, number: null, binary: null }
  }
  if ('N' in value) {
    const number = normalizeNumber(value.N)
    return { text: digestKey(`N:${number}`), size: number.length, string: null, number, binary: null }
  }
  if ('B' in value) {
    const bytes = Buffer.from(value.B, 'base64')
    if (bytes.length === 0) throw validation(`One or more parameter values are not valid. The AttributeValue for a key attribute cannot contain an empty binary value. Key: ${attribute.name}`)
    const binary = bytes.toString('base64')
    return { text: digestKey(`B:${binary}`), size: bytes.length, string: null, number: null, binary }
  }
  throw validation(`Invalid key attribute ${attribute.name}`)
}

/**
 * Reads and encodes the primary key of an item or a Key parameter.
 *
 * @param schema - Table schema.
 * @param item - Item or key attributes.
 * @param exact - Whether `item` must hold only the key attributes, as a Key parameter must.
 * @returns The key attributes and the stable item key text.
 */
export function readPrimaryKey(schema: TableSchema, item: Item, exact: boolean): {
  /** Only the key attributes. */
  key: Item
  /** Text that identifies the item within its table. */
  itemKey: string
  /** Primary index entry of the item. */
  entry: IndexEntry
} {
  const attributes = [schema.key.hash, schema.key.range].filter((attribute) => attribute !== undefined)
  if (exact && Object.keys(item).length !== attributes.length) {
    throw validation('The provided key element does not match the schema')
  }
  const key: Item = {}
  for (const attribute of attributes) {
    const value = readAttribute(item, attribute.name)
    if (value === undefined) throw validation('The provided key element does not match the schema')
    writeAttribute(key, attribute.name, value)
  }
  const entry = readIndexEntry(PRIMARY_INDEX, schema.key, key)
  if (!entry) throw validation('The provided key element does not match the schema')
  return { key, itemKey: entry.range ? `${entry.hash.text}.${entry.range.text}` : entry.hash.text, entry }
}

/**
 * Builds the index entry of an item, or nothing when the item lacks the index key (sparse index).
 *
 * @param indexName - Index name.
 * @param keyDefinition - Index key.
 * @param item - Item.
 * @returns The entry, or `undefined` when the item does not appear in the index.
 */
export function readIndexEntry(indexName: string, keyDefinition: KeyDefinition, item: Item): IndexEntry | undefined {
  const hashValue = readAttribute(item, keyDefinition.hash.name)
  const rangeValue = keyDefinition.range ? readAttribute(item, keyDefinition.range.name) : undefined
  // Every present key value is checked, also when the other one is missing and the item stays
  // out of a sparse index, because DynamoDB rejects a wrong type in either case.
  const hash = hashValue === undefined ? undefined : encodeKeyValue(keyDefinition.hash, hashValue)
  const range = keyDefinition.range && rangeValue !== undefined ? encodeKeyValue(keyDefinition.range, rangeValue) : undefined
  if (hash && hash.size > MAX_HASH_KEY_BYTES) {
    throw validation(`One or more parameter values were invalid: Size of hashkey has exceeded the maximum size limit of ${MAX_HASH_KEY_BYTES} bytes`)
  }
  if (range && range.size > MAX_RANGE_KEY_BYTES) {
    throw validation(`One or more parameter values were invalid: Aggregated size of all range keys has exceeded the size limit of ${MAX_RANGE_KEY_BYTES} bytes`)
  }
  if (!hash || (keyDefinition.range && !range)) return undefined
  return { indexName, hash, range }
}

/**
 * Builds every index entry of an item, validating key attribute types like DynamoDB.
 *
 * @param schema - Table schema.
 * @param item - Item about to be stored.
 * @returns The primary entry and the secondary entries the item appears in.
 */
export function readAllIndexEntries(schema: TableSchema, item: Item): IndexEntry[] {
  const entries = [readPrimaryKey(schema, item, false).entry]
  for (const index of schema.indexes.values()) {
    const entry = readIndexEntry(index.name, index.key, item)
    if (entry) entries.push(entry)
  }
  return entries
}

/**
 * Keeps the attributes an index projects.
 *
 * @param schema - Table schema.
 * @param index - Index the item was read through.
 * @param item - Full item.
 * @returns The projected item.
 */
export function projectIndexItem(schema: TableSchema, index: IndexSchema | undefined, item: Item): Item {
  if (!index || index.projection.type === 'ALL') return item
  const names = indexAttributeNames(schema, index)
  return Object.fromEntries(Object.entries(item).filter(([name]) => names.has(name)))
}

/**
 * Lists the top-level attributes an index that does not project ALL holds: the table and index
 * keys, and the INCLUDE attributes.
 *
 * @param schema - Table schema.
 * @param index - Index.
 * @returns The attribute names.
 */
export function indexAttributeNames(schema: TableSchema, index: IndexSchema): Set<string> {
  return new Set([
    schema.key.hash.name,
    ...(schema.key.range ? [schema.key.range.name] : []),
    index.key.hash.name,
    ...(index.key.range ? [index.key.range.name] : []),
    ...(index.projection.type === 'INCLUDE' ? index.projection.attributes : []),
  ])
}

/**
 * Builds a LastEvaluatedKey from the last item a page read.
 *
 * @param schema - Table schema.
 * @param index - Index the page read, if any.
 * @param item - Last read item.
 * @returns The key attributes DynamoDB returns as LastEvaluatedKey.
 */
export function buildLastEvaluatedKey(schema: TableSchema, index: IndexSchema | undefined, item: Item): Item {
  const names = [schema.key.hash, schema.key.range, index?.key.hash, index?.key.range]
    .filter((attribute) => attribute !== undefined)
    .map((attribute) => attribute.name)
  return Object.fromEntries(names.flatMap((name) => {
    const value = readAttribute(item, name)
    return value === undefined ? [] : [[name, value]]
  }))
}

/**
 * Approximates the stored size of an item the way DynamoDB counts it (names plus values).
 *
 * @param item - Item.
 * @returns Size in bytes.
 */
export function itemSize(item: Item): number {
  let size = 0
  for (const [name, value] of Object.entries(item)) size += Buffer.byteLength(name) + valueSize(value)
  return size
}

/**
 * Approximates the stored size of a number like DynamoDB: about one byte per two significant
 * digits plus one, so padding zeros of a large or small exponent do not count.
 *
 * @param text - Canonical number text.
 * @returns Size in bytes.
 */
function numberSize(text: string): number {
  const significant = text.replace(/[-.]/gu, '').replace(/^0+/u, '').replace(/0+$/u, '')
  return Math.ceil(significant.length / 2) + 1
}

/**
 * Approximates the stored size of one value.
 *
 * @param value - Attribute value.
 * @returns Size in bytes.
 */
function valueSize(value: AttributeValue): number {
  if ('S' in value) return Buffer.byteLength(value.S)
  if ('N' in value) return numberSize(value.N)
  if ('B' in value) return Buffer.from(value.B, 'base64').length
  if ('BOOL' in value || 'NULL' in value) return 1
  if ('L' in value) return 3 + value.L.reduce((total, element) => total + 1 + valueSize(element), 0)
  if ('M' in value) return 3 + itemSize(value.M) + Object.keys(value.M).length
  if ('SS' in value) return value.SS.reduce((total, member) => total + Buffer.byteLength(member), 0)
  if ('NS' in value) return value.NS.reduce((total, member) => total + numberSize(member), 0)
  return value.BS.reduce((total, member) => total + Buffer.from(member, 'base64').length, 0)
}
