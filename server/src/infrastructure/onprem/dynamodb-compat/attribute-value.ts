import { DynamoDbCompatError } from './errors'

/** One DynamoDB attribute value in the wire JSON that the DynamoDB API sends and returns. */
export type AttributeValue =
  | { /** String value. */ S: string }
  | { /** Number value as its decimal text. */ N: string }
  | { /** Binary value as base64 text. */ B: string }
  | { /** Boolean value. */ BOOL: boolean }
  | { /** Null marker, always `true`. */ NULL: true }
  | { /** Map value. */ M: Item }
  | { /** List value. */ L: AttributeValue[] }
  | { /** String set. */ SS: string[] }
  | { /** Number set. */ NS: string[] }
  | { /** Binary set as base64 texts. */ BS: string[] }

/** One DynamoDB item: top-level attribute names mapped to their values. */
export type Item = Record<string, AttributeValue>

/** Scalar types that DynamoDB allows for key attributes. */
export type KeyAttributeType = 'S' | 'N' | 'B'

/** Every DynamoDB attribute type tag. */
export type AttributeType = 'S' | 'N' | 'B' | 'BOOL' | 'NULL' | 'M' | 'L' | 'SS' | 'NS' | 'BS'

const ATTRIBUTE_TYPES: readonly AttributeType[] = ['S', 'N', 'B', 'BOOL', 'NULL', 'M', 'L', 'SS', 'NS', 'BS']

/**
 * Checks that a type name is one of the DynamoDB attribute type tags.
 *
 * @param value - Candidate type name.
 * @returns Whether the value names an attribute type.
 */
export function isAttributeType(value: unknown): value is AttributeType {
  return typeof value === 'string' && ATTRIBUTE_TYPES.some((type) => type === value)
}

/**
 * Reads the single type tag of an attribute value.
 *
 * @param value - Attribute value.
 * @returns Its type tag.
 */
export function typeOf(value: AttributeValue): AttributeType {
  if ('S' in value) return 'S'
  if ('N' in value) return 'N'
  if ('B' in value) return 'B'
  if ('BOOL' in value) return 'BOOL'
  if ('NULL' in value) return 'NULL'
  if ('M' in value) return 'M'
  if ('L' in value) return 'L'
  if ('SS' in value) return 'SS'
  if ('NS' in value) return 'NS'
  return 'BS'
}

/**
 * Parses untrusted wire JSON into an attribute value, rejecting shapes DynamoDB rejects.
 *
 * @param value - JSON value from a request body.
 * @returns The validated attribute value.
 */
export function parseAttributeValue(value: unknown): AttributeValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw validation('Supplied AttributeValue is not an object')
  }
  const entries = Object.entries(value)
  const [entry] = entries
  if (entries.length !== 1 || entry === undefined) {
    throw validation('Supplied AttributeValue has more or less than one datatype')
  }
  const [type, inner] = entry
  switch (type) {
    case 'S':
    case 'B':
      if (typeof inner !== 'string') throw validation(`Invalid ${type} value`)
      if (type === 'S') assertStorableText(inner)
      return type === 'S' ? { S: inner } : { B: inner }
    case 'N':
      if (typeof inner !== 'string') throw validation('Invalid N value')
      return { N: normalizeNumber(inner) }
    case 'BOOL':
      if (typeof inner !== 'boolean') throw validation('Invalid BOOL value')
      return { BOOL: inner }
    case 'NULL':
      if (inner !== true) throw validation('Null attribute value types must have the value of true')
      return { NULL: true }
    case 'M':
      return { M: parseItem(inner) }
    case 'L':
      if (!Array.isArray(inner)) throw validation('Invalid L value')
      return { L: inner.map(parseAttributeValue) }
    case 'SS':
    case 'NS':
    case 'BS':
      return parseSet(type, inner)
    default:
      throw validation(`Unknown AttributeValue type ${type}`)
  }
}

/**
 * Parses a set value, normalizing numbers and rejecting empty or duplicate members.
 *
 * @param type - Set type tag.
 * @param inner - Untrusted member list.
 * @returns The validated set value.
 */
function parseSet(type: 'SS' | 'NS' | 'BS', inner: unknown): AttributeValue {
  if (!Array.isArray(inner) || inner.length === 0) {
    throw validation('One or more parameter values were invalid: An string set may not be empty')
  }
  const members = inner.map((member) => {
    if (typeof member !== 'string') throw validation(`Invalid ${type} member`)
    if (type === 'SS') assertStorableText(member)
    return type === 'NS' ? normalizeNumber(member) : member
  })
  if (new Set(members).size !== members.length) {
    throw validation('Input collection contains duplicates')
  }
  if (type === 'SS') return { SS: members }
  if (type === 'NS') return { NS: members }
  return { BS: members }
}

/**
 * Reads an attribute or map entry by name, ignoring inherited object properties so names such
 * as `constructor` stay data.
 *
 * @param item - Item or map value.
 * @param name - Attribute name.
 * @returns The value, if the item holds that name.
 */
export function readAttribute(item: Item, name: string): AttributeValue | undefined {
  return Object.hasOwn(item, name) ? item[name] : undefined
}

/**
 * Writes an attribute or map entry as an own property, so a name such as `__proto__` is stored
 * as data instead of changing the object's prototype.
 *
 * @param item - Item or map value to change.
 * @param name - Attribute name.
 * @param value - New value.
 */
export function writeAttribute(item: Item, name: string, value: AttributeValue): void {
  Object.defineProperty(item, name, { value, enumerable: true, writable: true, configurable: true })
}

/**
 * Rejects text PostgreSQL cannot store: `text` and `jsonb` refuse the NUL character.
 *
 * @param text - String value or set member.
 */
function assertStorableText(text: string): void {
  if (text.includes('\u0000')) throw validation('The DynamoDB compat layer cannot store the NUL character in a string')
}

/**
 * Parses an untrusted wire JSON object into an item.
 *
 * @param value - JSON value from a request body.
 * @returns The validated item.
 */
export function parseItem(value: unknown): Item {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw validation('Supplied item is not an object')
  }
  const item: Item = {}
  for (const [name, attribute] of Object.entries(value)) {
    assertStorableText(name)
    writeAttribute(item, name, parseAttributeValue(attribute))
  }
  return item
}

/** Largest {@link Decimal} exponent DynamoDB stores: magnitudes below 1E+126. */
const MAX_NUMBER_EXPONENT = 126

/** Smallest {@link Decimal} exponent DynamoDB stores: magnitudes from 1E-130. */
const MIN_NUMBER_EXPONENT = -129

/** A decimal number split into sign, digits and the position of the decimal point. */
type Decimal = {
  /** `-1` for negative numbers, otherwise `1`. Zero is always positive. */
  sign: 1 | -1
  /** Significant digits without leading or trailing zeros; empty for zero. */
  digits: string
  /** Power of ten of the first digit plus one, so `digits` × 10^(exponent − digits.length) is the magnitude. */
  exponent: number
}

/**
 * Parses DynamoDB number text into a decimal without losing precision.
 *
 * @param text - Number text such as `-12.50` or `1e3`.
 * @returns The decimal parts.
 */
function parseDecimal(text: string): Decimal {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/u.exec(text.trim())
  const integer = match?.[2] ?? ''
  const fraction = match?.[3] ?? ''
  if (!match || integer.length + fraction.length === 0) {
    throw validation(`The parameter cannot be converted to a numeric value: ${text}`)
  }
  const all = `${integer}${fraction}`
  const leading = all.length - all.replace(/^0+/u, '').length
  const digits = all.slice(leading).replace(/0+$/u, '')
  if (digits.length === 0) return { sign: 1, digits: '', exponent: 0 }
  if (digits.length > 38) throw validation('Attempting to store more than 38 significant digits in a Number')
  const exponent = integer.length - leading + Number(match[4] ?? '0')
  // DynamoDB numbers range from 1E-130 to 9.99…E+125 in magnitude; checking the exponent first
  // also keeps a huge exponent from expanding into a huge string.
  if (exponent > MAX_NUMBER_EXPONENT) throw validation('Number overflow. Attempting to store a number with magnitude larger than supported range')
  if (exponent < MIN_NUMBER_EXPONENT) throw validation('Number underflow. Attempting to store a number with magnitude smaller than supported range')
  return { sign: match[1] === '-' ? -1 : 1, digits, exponent }
}

/**
 * Formats a decimal as plain number text without an exponent.
 *
 * @param decimal - Decimal parts.
 * @returns Canonical number text.
 */
function formatDecimal(decimal: Decimal): string {
  const { digits, exponent } = decimal
  if (digits.length === 0) return '0'
  let text: string
  if (exponent <= 0) text = `0.${'0'.repeat(-exponent)}${digits}`
  else if (exponent >= digits.length) text = `${digits}${'0'.repeat(exponent - digits.length)}`
  else text = `${digits.slice(0, exponent)}.${digits.slice(exponent)}`
  return decimal.sign < 0 ? `-${text}` : text
}

/**
 * Rewrites number text in one canonical form so equal numbers have equal text.
 *
 * @param text - Number text.
 * @returns Canonical number text.
 */
export function normalizeNumber(text: string): string {
  return formatDecimal(parseDecimal(text))
}

/**
 * Compares two DynamoDB numbers exactly.
 *
 * @param left - Left number text.
 * @param right - Right number text.
 * @returns A negative, zero, or positive number like `Array.prototype.sort` expects.
 */
export function compareNumbers(left: string, right: string): number {
  const a = parseDecimal(left)
  const b = parseDecimal(right)
  const aSign = a.digits.length === 0 ? 0 : a.sign
  const bSign = b.digits.length === 0 ? 0 : b.sign
  if (aSign !== bSign) return aSign - bSign
  if (aSign === 0) return 0
  if (a.exponent !== b.exponent) return (a.exponent - b.exponent) * aSign
  const width = Math.max(a.digits.length, b.digits.length)
  const aDigits = a.digits.padEnd(width, '0')
  const bDigits = b.digits.padEnd(width, '0')
  if (aDigits === bDigits) return 0
  return (aDigits < bDigits ? -1 : 1) * aSign
}

/**
 * Adds or subtracts two DynamoDB numbers exactly.
 *
 * @param left - Left number text.
 * @param right - Right number text.
 * @param operator - `+` or `-`.
 * @returns Canonical result text.
 */
export function addNumbers(left: string, right: string, operator: '+' | '-'): string {
  const scaled = [left, right].map((text) => {
    const decimal = parseDecimal(text)
    return { value: BigInt(decimal.sign) * BigInt(decimal.digits || '0'), scale: decimal.digits.length - decimal.exponent }
  })
  const [a, b] = scaled
  if (!a || !b) throw validation('Invalid numeric operands')
  const scale = Math.max(a.scale, b.scale, 0)
  const align = (part: { value: bigint, scale: number }) => part.value * 10n ** BigInt(scale - part.scale)
  const sum = operator === '+' ? align(a) + align(b) : align(a) - align(b)
  const negative = sum < 0n
  const digits = (negative ? -sum : sum).toString().padStart(scale + 1, '0')
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
  return normalizeNumber(negative ? `-${text}` : text)
}

/**
 * Compares two binary values by unsigned byte order, the way DynamoDB orders binary keys.
 *
 * @param left - Left base64 text.
 * @param right - Right base64 text.
 * @returns A negative, zero, or positive number.
 */
export function compareBinary(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'base64'), Buffer.from(right, 'base64'))
}

/**
 * Compares two strings by UTF-8 byte order, the way DynamoDB orders string keys.
 *
 * @param left - Left string.
 * @param right - Right string.
 * @returns A negative, zero, or positive number.
 */
export function compareStrings(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

/**
 * Checks two attribute values for deep equality, treating sets as unordered.
 *
 * @param left - Left value.
 * @param right - Right value.
 * @returns Whether DynamoDB considers the values equal.
 */
export function attributeValuesEqual(left: AttributeValue, right: AttributeValue): boolean {
  if ('S' in left) return 'S' in right && left.S === right.S
  if ('N' in left) return 'N' in right && compareNumbers(left.N, right.N) === 0
  if ('B' in left) return 'B' in right && compareBinary(left.B, right.B) === 0
  if ('BOOL' in left) return 'BOOL' in right && left.BOOL === right.BOOL
  if ('NULL' in left) return 'NULL' in right
  if ('L' in left) {
    return 'L' in right && left.L.length === right.L.length &&
      left.L.every((value, index) => {
        const other = right.L[index]
        return other !== undefined && attributeValuesEqual(value, other)
      })
  }
  if ('M' in left) {
    if (!('M' in right)) return false
    const names = Object.keys(left.M)
    return names.length === Object.keys(right.M).length && names.every((name) => {
      const a = readAttribute(left.M, name)
      const b = readAttribute(right.M, name)
      return a !== undefined && b !== undefined && attributeValuesEqual(a, b)
    })
  }
  const leftMembers = setMembers(left)
  const rightMembers = setMembers(right)
  if (!leftMembers || !rightMembers || typeOf(left) !== typeOf(right)) return false
  if (leftMembers.length !== rightMembers.length) return false
  const type = typeOf(left)
  const rightKeys = new Set(rightMembers.map((member) => setMemberKey(type, member)))
  return leftMembers.every((member) => rightKeys.has(setMemberKey(type, member)))
}

/**
 * Reads the members of a set value.
 *
 * @param value - Attribute value.
 * @returns The member texts, or `undefined` when the value is not a set.
 */
export function setMembers(value: AttributeValue): string[] | undefined {
  if ('SS' in value) return value.SS
  if ('NS' in value) return value.NS
  if ('BS' in value) return value.BS
  return undefined
}

/**
 * Builds a canonical key for a set member, so that equal members get the same key.
 *
 * @param type - Set type tag.
 * @param member - Member text.
 * @returns The normalized number, the hex of the bytes, or the string itself.
 */
export function setMemberKey(type: AttributeType, member: string): string {
  if (type === 'NS') return normalizeNumber(member)
  if (type === 'BS') return Buffer.from(member, 'base64').toString('hex')
  return member
}

/**
 * Builds a set value of the given type.
 *
 * @param type - Set type tag.
 * @param members - Member texts; must not be empty.
 * @returns The set value.
 */
export function createSet(type: AttributeType, members: string[]): AttributeValue {
  if (type === 'SS') return { SS: members }
  if (type === 'NS') return { NS: members }
  return { BS: members }
}

/**
 * Builds the error DynamoDB returns for an invalid request.
 *
 * @param message - Error message.
 * @returns A ValidationException error.
 */
export function validation(message: string): DynamoDbCompatError {
  return new DynamoDbCompatError('ValidationException', message)
}
