import {
  addNumbers,
  attributeValuesEqual,
  compareBinary,
  compareNumbers,
  compareStrings,
  createSet,
  isAttributeType,
  readAttribute,
  setMemberKey,
  setMembers,
  typeOf,
  validation,
  writeAttribute,
  type AttributeValue,
  type Item,
} from './attribute-value'
import { isReservedWord } from './reserved-words'

/** One step of a document path: a map key or a list index. */
export type PathElement =
  | { /** Map key step. */ kind: 'name', /** Attribute or map key name. */ name: string }
  | { /** List index step. */ kind: 'index', /** Zero-based list index. */ index: number }

/** A document path such as `a.b[2].c`; the first element is always a name. */
export type DocumentPath = PathElement[]

/** A value position in a condition or an update expression. */
export type Operand =
  | { /** Attribute read. */ kind: 'path', /** Path to read. */ path: DocumentPath }
  | { /** Placeholder value. */ kind: 'value', /** Value from ExpressionAttributeValues. */ value: AttributeValue }
  | { /** `size(path)`. */ kind: 'size', /** Path whose size is read. */ path: DocumentPath }
  | {
    /** `if_not_exists(path, operand)` (update only). */ kind: 'if_not_exists'
    /** Path to read. */ path: DocumentPath
    /** Value used when the path is absent. */ fallback: Operand
  }
  | {
    /** `list_append(a, b)` (update only). */ kind: 'list_append'
    /** First list. */ left: Operand
    /** Second list. */ right: Operand
  }
  | {
    /** `a + b` or `a - b` (update only). */ kind: 'arithmetic'
    /** Operator. */ operator: '+' | '-'
    /** Left operand. */ left: Operand
    /** Right operand. */ right: Operand
  }

/** Comparison operators of condition expressions. */
type Comparator = '=' | '<>' | '<' | '<=' | '>' | '>='

/** A parsed condition, filter, or key condition expression. */
export type Condition =
  | { /** Comparison. */ kind: 'compare', /** Operator. */ operator: Comparator, /** Left. */ left: Operand, /** Right. */ right: Operand }
  | { /** `x BETWEEN a AND b`. */ kind: 'between', /** Tested value. */ subject: Operand, /** Lower bound. */ low: Operand, /** Upper bound. */ high: Operand }
  | { /** `x IN (a, b)`. */ kind: 'in', /** Tested value. */ subject: Operand, /** Candidates. */ candidates: Operand[] }
  | { /** Conjunction. */ kind: 'and', /** Left. */ left: Condition, /** Right. */ right: Condition }
  | { /** Disjunction. */ kind: 'or', /** Left. */ left: Condition, /** Right. */ right: Condition }
  | { /** Negation. */ kind: 'not', /** Negated condition. */ condition: Condition }
  | { /** `attribute_exists(path)`. */ kind: 'exists', /** Tested path. */ path: DocumentPath }
  | { /** `attribute_not_exists(path)`. */ kind: 'not_exists', /** Tested path. */ path: DocumentPath }
  | { /** `attribute_type(path, :t)`. */ kind: 'type', /** Tested path. */ path: DocumentPath, /** Type operand. */ type: Operand }
  | { /** `begins_with(path, x)`. */ kind: 'begins_with', /** Tested value. */ subject: Operand, /** Prefix. */ prefix: Operand }
  | { /** `contains(path, x)`. */ kind: 'contains', /** Tested value. */ subject: Operand, /** Searched value. */ operand: Operand }

/** One action of an update expression. */
export type UpdateAction =
  | { /** `SET path = value`. */ kind: 'set', /** Target. */ path: DocumentPath, /** New value. */ value: Operand }
  | { /** `REMOVE path`. */ kind: 'remove', /** Target. */ path: DocumentPath }
  | { /** `ADD path value`. */ kind: 'add', /** Target. */ path: DocumentPath, /** Added number or set. */ value: Operand }
  | { /** `DELETE path value`. */ kind: 'delete', /** Target. */ path: DocumentPath, /** Removed set members. */ value: Operand }

/** The outcome of an update expression. */
export type UpdateResult = {
  /** Updated item. */
  item: Item
  /** Paths in the updated item that hold values the update wrote, for UPDATED_NEW. */
  writtenPaths: DocumentPath[]
}

/**
 * Placeholder tables of one request, with the names and values that its expressions used, so
 * unused placeholders can be rejected like DynamoDB does.
 */
export class ExpressionPlaceholders {
  /** `#name` placeholders. */
  private readonly names: Record<string, string>
  /** `:value` placeholders. */
  private readonly values: Item
  /** Name placeholders read by a parsed expression. */
  private readonly usedNames = new Set<string>()
  /** Value placeholders read by a parsed expression. */
  private readonly usedValues = new Set<string>()

  /**
   * Wraps the placeholder tables of one request.
   *
   * @param names - ExpressionAttributeNames.
   * @param values - ExpressionAttributeValues.
   */
  constructor(names: Record<string, string> | undefined, values: Item | undefined) {
    this.names = names ?? {}
    this.values = values ?? {}
  }

  /**
   * Resolves a `#name` placeholder.
   *
   * @param placeholder - Placeholder including `#`.
   * @returns The attribute name.
   */
  name(placeholder: string): string {
    const name = this.names[placeholder]
    if (name === undefined) {
      throw validation(`An expression attribute name used in the document path is not defined; attribute name: ${placeholder}`)
    }
    this.usedNames.add(placeholder)
    return name
  }

  /**
   * Resolves a `:value` placeholder.
   *
   * @param placeholder - Placeholder including `:`.
   * @returns The value.
   */
  value(placeholder: string): AttributeValue {
    const value = this.values[placeholder]
    if (value === undefined) {
      throw validation(`An expression attribute value used in expression is not defined; attribute value: ${placeholder}`)
    }
    this.usedValues.add(placeholder)
    return value
  }

  /** Throws when a placeholder was given but no expression of the request used it. */
  assertAllUsed(): void {
    const unusedNames = Object.keys(this.names).filter((name) => !this.usedNames.has(name))
    if (unusedNames.length > 0) {
      throw validation(`Value provided in ExpressionAttributeNames unused in expressions: keys: {${unusedNames.join(', ')}}`)
    }
    const unusedValues = Object.keys(this.values).filter((value) => !this.usedValues.has(value))
    if (unusedValues.length > 0) {
      throw validation(`Value provided in ExpressionAttributeValues unused in expressions: keys: {${unusedValues.join(', ')}}`)
    }
  }
}

/** One lexical token of an expression. */
type Token = {
  /** Token class. */
  kind: 'word' | 'name' | 'value' | 'number' | 'symbol'
  /** Token text. */
  text: string
}

const SYMBOLS = ['<>', '<=', '>=', '=', '<', '>', '(', ')', '[', ']', ',', '.', '+', '-']

/**
 * Splits an expression into tokens.
 *
 * @param expression - Expression text.
 * @returns Tokens in order.
 */
function tokenize(expression: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < expression.length) {
    const rest = expression.slice(index)
    const space = /^\s+/u.exec(rest)
    if (space) {
      index += space[0].length
      continue
    }
    const placeholder = /^([#:])[A-Za-z0-9_]+/u.exec(rest)
    if (placeholder) {
      tokens.push({ kind: placeholder[1] === '#' ? 'name' : 'value', text: placeholder[0] })
      index += placeholder[0].length
      continue
    }
    const number = /^\d+/u.exec(rest)
    if (number) {
      tokens.push({ kind: 'number', text: number[0] })
      index += number[0].length
      continue
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(rest)
    if (word) {
      tokens.push({ kind: 'word', text: word[0] })
      index += word[0].length
      continue
    }
    const symbol = SYMBOLS.find((candidate) => rest.startsWith(candidate))
    if (!symbol) throw validation(`Invalid expression: Syntax error; token: "${rest.slice(0, 1)}"`)
    tokens.push({ kind: 'symbol', text: symbol })
    index += symbol.length
  }
  return tokens
}

/** Recursive-descent parser over the tokens of one expression. */
class Parser {
  /** Tokens of the expression. */
  private readonly tokens: Token[]
  /** Index of the next token. */
  private position = 0
  /** Placeholder tables of the request. */
  private readonly placeholders: ExpressionPlaceholders

  /**
   * Starts parsing one expression.
   *
   * @param expression - Expression text.
   * @param placeholders - Placeholder tables of the request.
   */
  constructor(expression: string, placeholders: ExpressionPlaceholders) {
    this.tokens = tokenize(expression)
    this.placeholders = placeholders
  }

  /**
   * Reads the next token without consuming it.
   *
   * @returns The next token, if any.
   */
  private peek(): Token | undefined {
    return this.tokens[this.position]
  }

  /**
   * Checks whether the next token is a keyword, ignoring case.
   *
   * @param keyword - Upper-case keyword.
   * @returns Whether it matches.
   */
  private peekKeyword(keyword: string): boolean {
    const token = this.peek()
    return token?.kind === 'word' && token.text.toUpperCase() === keyword
  }

  /**
   * Checks whether the next token is a symbol.
   *
   * @param symbol - Symbol text.
   * @returns Whether it matches.
   */
  private peekSymbol(symbol: string): boolean {
    const token = this.peek()
    return token?.kind === 'symbol' && token.text === symbol
  }

  /**
   * Consumes the next token.
   *
   * @returns The consumed token.
   */
  private next(): Token {
    const token = this.tokens[this.position]
    if (!token) throw validation('Invalid expression: Syntax error; token: <EOF>')
    this.position += 1
    return token
  }

  /**
   * Consumes a required symbol.
   *
   * @param symbol - Symbol text.
   */
  private expectSymbol(symbol: string): void {
    const token = this.next()
    if (token.kind !== 'symbol' || token.text !== symbol) {
      throw validation(`Invalid expression: Syntax error; token: "${token.text}", expected "${symbol}"`)
    }
  }

  /**
   * Consumes a required keyword.
   *
   * @param keyword - Upper-case keyword.
   */
  private expectKeyword(keyword: string): void {
    if (!this.peekKeyword(keyword)) throw validation(`Invalid expression: expected ${keyword}`)
    this.position += 1
  }

  /** Throws when tokens remain after a complete expression. */
  expectEnd(): void {
    const token = this.peek()
    if (token) throw validation(`Invalid expression: Syntax error; token: "${token.text}"`)
  }

  /**
   * Parses a full condition expression.
   *
   * @returns The condition.
   */
  parseCondition(): Condition {
    let left = this.parseAnd()
    while (this.peekKeyword('OR')) {
      this.position += 1
      left = { kind: 'or', left, right: this.parseAnd() }
    }
    return left
  }

  /**
   * Parses a conjunction, which binds tighter than OR.
   *
   * @returns The condition.
   */
  private parseAnd(): Condition {
    let left = this.parseNot()
    while (this.peekKeyword('AND')) {
      this.position += 1
      left = { kind: 'and', left, right: this.parseNot() }
    }
    return left
  }

  /**
   * Parses an optional NOT prefix.
   *
   * @returns The condition.
   */
  private parseNot(): Condition {
    if (this.peekKeyword('NOT')) {
      this.position += 1
      return { kind: 'not', condition: this.parseNot() }
    }
    return this.parsePrimaryCondition()
  }

  /**
   * Parses a parenthesized condition, a function, or a comparison.
   *
   * @returns The condition.
   */
  private parsePrimaryCondition(): Condition {
    if (this.peekSymbol('(')) {
      this.position += 1
      const condition = this.parseCondition()
      this.expectSymbol(')')
      return condition
    }
    const token = this.peek()
    const following = this.tokens[this.position + 1]
    if (token?.kind === 'word' && following?.kind === 'symbol' && following.text === '(') {
      const name = token.text
      if (name === 'attribute_exists' || name === 'attribute_not_exists') {
        this.position += 2
        const path = this.parsePath()
        this.expectSymbol(')')
        return { kind: name === 'attribute_exists' ? 'exists' : 'not_exists', path }
      }
      if (name === 'attribute_type' || name === 'begins_with' || name === 'contains') {
        this.position += 2
        const subject = this.parseOperand()
        this.expectSymbol(',')
        const operand = this.parseOperand()
        this.expectSymbol(')')
        if (name === 'attribute_type') {
          if (subject.kind !== 'path') throw validation('Invalid attribute_type operand')
          return { kind: 'type', path: subject.path, type: operand }
        }
        return name === 'begins_with'
          ? { kind: 'begins_with', subject, prefix: operand }
          : { kind: 'contains', subject, operand }
      }
    }
    const subject = this.parseOperand()
    if (this.peekKeyword('BETWEEN')) {
      this.position += 1
      const low = this.parseOperand()
      this.expectKeyword('AND')
      return { kind: 'between', subject, low, high: this.parseOperand() }
    }
    if (this.peekKeyword('IN')) {
      this.position += 1
      this.expectSymbol('(')
      const candidates = [this.parseOperand()]
      while (this.peekSymbol(',')) {
        this.position += 1
        candidates.push(this.parseOperand())
      }
      this.expectSymbol(')')
      return { kind: 'in', subject, candidates }
    }
    const operator = this.next()
    if (operator.kind !== 'symbol' || !isComparator(operator.text)) {
      throw validation(`Invalid expression: Syntax error; token: "${operator.text}"`)
    }
    return { kind: 'compare', operator: operator.text, left: subject, right: this.parseOperand() }
  }

  /**
   * Parses a condition operand: a path, a value placeholder, or `size(path)`.
   *
   * @returns The operand.
   */
  parseOperand(): Operand {
    const token = this.peek()
    if (token?.kind === 'value') {
      this.position += 1
      return { kind: 'value', value: this.placeholders.value(token.text) }
    }
    if (token?.kind === 'word' && token.text === 'size' && this.tokens[this.position + 1]?.text === '(') {
      this.position += 2
      const path = this.parsePath()
      this.expectSymbol(')')
      return { kind: 'size', path }
    }
    return { kind: 'path', path: this.parsePath() }
  }

  /**
   * Parses a document path.
   *
   * @returns The path.
   */
  parsePath(): DocumentPath {
    const path: DocumentPath = [{ kind: 'name', name: this.parsePathName() }]
    for (;;) {
      if (this.peekSymbol('.')) {
        this.position += 1
        path.push({ kind: 'name', name: this.parsePathName() })
      } else if (this.peekSymbol('[')) {
        this.position += 1
        const index = this.next()
        if (index.kind !== 'number') throw validation('Invalid list index in document path')
        this.expectSymbol(']')
        path.push({ kind: 'index', index: Number(index.text) })
      } else {
        return path
      }
    }
  }

  /**
   * Parses one name step of a path.
   *
   * @returns The attribute name.
   */
  private parsePathName(): string {
    const token = this.next()
    if (token.kind === 'name') return this.placeholders.name(token.text)
    if (token.kind === 'word') {
      if (isReservedWord(token.text)) {
        throw validation(`Invalid expression: Attribute name is a reserved keyword; reserved word: ${token.text}`)
      }
      return token.text
    }
    throw validation(`Invalid expression: Syntax error; token: "${token.text}"`)
  }

  /**
   * Parses a full update expression.
   *
   * @returns The update actions in order.
   */
  parseUpdate(): UpdateAction[] {
    const actions: UpdateAction[] = []
    const seenClauses = new Set<string>()
    while (this.peek()) {
      const clause = this.next()
      const keyword = clause.text.toUpperCase()
      if (clause.kind !== 'word' || !['SET', 'REMOVE', 'ADD', 'DELETE'].includes(keyword)) {
        throw validation(`Invalid UpdateExpression: Syntax error; token: "${clause.text}"`)
      }
      if (seenClauses.has(keyword)) {
        throw validation(`Invalid UpdateExpression: The "${keyword}" section can only be used once in an update expression`)
      }
      seenClauses.add(keyword)
      do {
        if (actions.length > 0 && this.peekSymbol(',')) this.position += 1
        const path = this.parsePath()
        if (keyword === 'SET') {
          this.expectSymbol('=')
          actions.push({ kind: 'set', path, value: this.parseSetValue() })
        } else if (keyword === 'REMOVE') {
          actions.push({ kind: 'remove', path })
        } else {
          if (path.length !== 1) {
            throw validation(`Invalid UpdateExpression: ${keyword} can only be used on top-level attributes`)
          }
          const value = this.parseOperand()
          if (value.kind !== 'value') throw validation(`Invalid UpdateExpression: ${keyword} needs a value placeholder`)
          actions.push({ kind: keyword === 'ADD' ? 'add' : 'delete', path, value })
        }
      } while (this.peekSymbol(','))
    }
    return actions
  }

  /**
   * Parses the right side of a SET action.
   *
   * @returns The value operand.
   */
  private parseSetValue(): Operand {
    const left = this.parseSetTerm()
    if (this.peekSymbol('+') || this.peekSymbol('-')) {
      const operator = this.next().text === '+' ? '+' : '-'
      return { kind: 'arithmetic', operator, left, right: this.parseSetTerm() }
    }
    return left
  }

  /**
   * Parses one term of a SET value: a function call, a path, or a value placeholder.
   *
   * @returns The operand.
   */
  private parseSetTerm(): Operand {
    const token = this.peek()
    if (token?.kind === 'word' && this.tokens[this.position + 1]?.text === '(') {
      if (token.text === 'if_not_exists') {
        this.position += 2
        const path = this.parsePath()
        this.expectSymbol(',')
        const fallback = this.parseSetTerm()
        this.expectSymbol(')')
        return { kind: 'if_not_exists', path, fallback }
      }
      if (token.text === 'list_append') {
        this.position += 2
        const left = this.parseSetTerm()
        this.expectSymbol(',')
        const right = this.parseSetTerm()
        this.expectSymbol(')')
        return { kind: 'list_append', left, right }
      }
      throw validation(`Invalid UpdateExpression: Invalid function name; function: ${token.text}`)
    }
    if (token?.kind === 'value') {
      this.position += 1
      return { kind: 'value', value: this.placeholders.value(token.text) }
    }
    return { kind: 'path', path: this.parsePath() }
  }

  /**
   * Parses a projection expression.
   *
   * @returns The projected paths.
   */
  parseProjection(): DocumentPath[] {
    const paths = [this.parsePath()]
    while (this.peekSymbol(',')) {
      this.position += 1
      paths.push(this.parsePath())
    }
    return paths
  }
}

/**
 * Checks that a symbol is a comparison operator.
 *
 * @param text - Symbol text.
 * @returns Whether it is a comparator.
 */
function isComparator(text: string): text is Comparator {
  return ['=', '<>', '<', '<=', '>', '>='].includes(text)
}

/**
 * Parses a condition, filter, or key condition expression.
 *
 * @param expression - Expression text.
 * @param placeholders - Placeholder tables of the request.
 * @returns The parsed condition.
 */
export function parseCondition(expression: string, placeholders: ExpressionPlaceholders): Condition {
  const parser = new Parser(expression, placeholders)
  const condition = parser.parseCondition()
  parser.expectEnd()
  return condition
}

/**
 * Parses an update expression and rejects overlapping paths.
 *
 * @param expression - Expression text.
 * @param placeholders - Placeholder tables of the request.
 * @returns The update actions.
 */
export function parseUpdate(expression: string, placeholders: ExpressionPlaceholders): UpdateAction[] {
  const parser = new Parser(expression, placeholders)
  const actions = parser.parseUpdate()
  parser.expectEnd()
  for (const [index, action] of actions.entries()) {
    for (const other of actions.slice(index + 1)) {
      if (pathsOverlap(action.path, other.path)) {
        throw validation(`Invalid UpdateExpression: Two document paths overlap with each other; path one: [${formatPath(action.path)}], path two: [${formatPath(other.path)}]`)
      }
    }
  }
  return actions
}

/**
 * Parses a projection expression.
 *
 * @param expression - Expression text.
 * @param placeholders - Placeholder tables of the request.
 * @returns The projected paths.
 */
export function parseProjection(expression: string, placeholders: ExpressionPlaceholders): DocumentPath[] {
  const parser = new Parser(expression, placeholders)
  const paths = parser.parseProjection()
  parser.expectEnd()
  return paths
}

/**
 * Checks whether one path equals or contains the other.
 *
 * @param left - First path.
 * @param right - Second path.
 * @returns Whether the paths overlap.
 */
function pathsOverlap(left: DocumentPath, right: DocumentPath): boolean {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (!a || !b || a.kind !== b.kind) return false
    if (a.kind === 'name' && b.kind === 'name' && a.name !== b.name) return false
    if (a.kind === 'index' && b.kind === 'index' && a.index !== b.index) return false
  }
  return true
}

/**
 * Formats a path for error messages.
 *
 * @param path - Document path.
 * @returns Readable path text.
 */
function formatPath(path: DocumentPath): string {
  return path.map((element) => element.kind === 'name' ? element.name : `[${element.index}]`).join(', ')
}

/**
 * Reads the value at a document path.
 *
 * @param item - Item to read.
 * @param path - Document path.
 * @returns The value, or `undefined` when any step is absent.
 */
export function readPath(item: Item, path: DocumentPath): AttributeValue | undefined {
  const [first, ...rest] = path
  if (!first || first.kind !== 'name') return undefined
  let current: AttributeValue | undefined = readAttribute(item, first.name)
  for (const element of rest) {
    if (current === undefined) return undefined
    if (element.kind === 'name') current = 'M' in current ? readAttribute(current.M, element.name) : undefined
    else current = 'L' in current ? current.L[element.index] : undefined
  }
  return current
}

/**
 * Evaluates a condition operand against an item.
 *
 * @param item - Item under test.
 * @param operand - Operand.
 * @returns The operand value, or `undefined` when it reads an absent path.
 */
function evaluateOperand(item: Item, operand: Operand): AttributeValue | undefined {
  switch (operand.kind) {
    case 'value':
      return operand.value
    case 'path':
      return readPath(item, operand.path)
    case 'size': {
      const value = readPath(item, operand.path)
      if (value === undefined) return undefined
      const size = sizeOf(value)
      return size === undefined ? undefined : { N: String(size) }
    }
    default:
      throw validation('Update functions are not allowed in condition expressions')
  }
}

/**
 * Reads what `size()` returns for a value.
 *
 * @param value - Attribute value.
 * @returns The size, or `undefined` for types `size()` does not accept.
 */
function sizeOf(value: AttributeValue): number | undefined {
  // DynamoDB measures strings in UTF-8 bytes.
  if ('S' in value) return Buffer.byteLength(value.S, 'utf8')
  if ('B' in value) return Buffer.from(value.B, 'base64').length
  if ('L' in value) return value.L.length
  if ('M' in value) return Object.keys(value.M).length
  return setMembers(value)?.length
}

/**
 * Orders two scalar values of the same type.
 *
 * @param left - Left value.
 * @param right - Right value.
 * @returns The order, or `undefined` when the values are not comparable.
 */
export function compareScalars(left: AttributeValue, right: AttributeValue): number | undefined {
  if ('S' in left && 'S' in right) return compareStrings(left.S, right.S)
  if ('N' in left && 'N' in right) return compareNumbers(left.N, right.N)
  if ('B' in left && 'B' in right) return compareBinary(left.B, right.B)
  return undefined
}

/**
 * Evaluates a condition against an item, the way DynamoDB treats absent attributes and type
 * mismatches: an ordering against an absent or differently typed value is false, and `<>` is true.
 *
 * @param item - Item under test; an empty object for an absent item.
 * @param condition - Parsed condition.
 * @returns Whether the item satisfies the condition.
 */
export function evaluateCondition(item: Item, condition: Condition): boolean {
  switch (condition.kind) {
    case 'and':
      return evaluateCondition(item, condition.left) && evaluateCondition(item, condition.right)
    case 'or':
      return evaluateCondition(item, condition.left) || evaluateCondition(item, condition.right)
    case 'not':
      return !evaluateCondition(item, condition.condition)
    case 'exists':
      return readPath(item, condition.path) !== undefined
    case 'not_exists':
      return readPath(item, condition.path) === undefined
    case 'type': {
      const value = readPath(item, condition.path)
      const type = evaluateOperand(item, condition.type)
      if (!type || !('S' in type) || !isAttributeType(type.S)) {
        throw validation('Invalid attribute_type type operand')
      }
      return value !== undefined && typeOf(value) === type.S
    }
    case 'begins_with': {
      const subject = evaluateOperand(item, condition.subject)
      const prefix = evaluateOperand(item, condition.prefix)
      if (!subject || !prefix) return false
      if ('S' in subject && 'S' in prefix) return subject.S.startsWith(prefix.S)
      if ('B' in subject && 'B' in prefix) {
        const bytes = Buffer.from(subject.B, 'base64')
        const start = Buffer.from(prefix.B, 'base64')
        return bytes.subarray(0, start.length).equals(start)
      }
      return false
    }
    case 'contains': {
      const subject = evaluateOperand(item, condition.subject)
      const operand = evaluateOperand(item, condition.operand)
      if (!subject || !operand) return false
      if ('S' in subject) return 'S' in operand && subject.S.includes(operand.S)
      if ('L' in subject) return subject.L.some((element) => attributeValuesEqual(element, operand))
      const members = setMembers(subject)
      const subjectType = typeOf(subject)
      const memberType = subjectType.slice(0, 1)
      if (!members || typeOf(operand) !== memberType) return false
      const needle = 'S' in operand ? operand.S : 'N' in operand ? operand.N : 'B' in operand ? operand.B : ''
      const needleKey = setMemberKey(subjectType, needle)
      return members.some((member) => setMemberKey(subjectType, member) === needleKey)
    }
    case 'in': {
      const subject = evaluateOperand(item, condition.subject)
      return subject !== undefined && condition.candidates.some((candidate) => {
        const value = evaluateOperand(item, candidate)
        return value !== undefined && attributeValuesEqual(subject, value)
      })
    }
    case 'between': {
      const subject = evaluateOperand(item, condition.subject)
      const low = evaluateOperand(item, condition.low)
      const high = evaluateOperand(item, condition.high)
      if (!subject || !low || !high) return false
      const lower = compareScalars(subject, low)
      const upper = compareScalars(subject, high)
      return lower !== undefined && upper !== undefined && lower >= 0 && upper <= 0
    }
    case 'compare': {
      const left = evaluateOperand(item, condition.left)
      const right = evaluateOperand(item, condition.right)
      if (condition.operator === '=' || condition.operator === '<>') {
        const equal = left !== undefined && right !== undefined && attributeValuesEqual(left, right)
        return condition.operator === '=' ? equal : !equal
      }
      if (!left || !right) return false
      const order = compareScalars(left, right)
      if (order === undefined) return false
      if (condition.operator === '<') return order < 0
      if (condition.operator === '<=') return order <= 0
      if (condition.operator === '>') return order > 0
      return order >= 0
    }
  }
}

/**
 * Evaluates the value of a SET action.
 *
 * @param item - Item before the update.
 * @param operand - SET value operand.
 * @returns The new value.
 */
function evaluateSetValue(item: Item, operand: Operand): AttributeValue {
  switch (operand.kind) {
    case 'value':
      return operand.value
    case 'path': {
      const value = readPath(item, operand.path)
      if (!value) throw validation('The provided expression refers to an attribute that does not exist in the item')
      return value
    }
    case 'if_not_exists':
      return readPath(item, operand.path) ?? evaluateSetValue(item, operand.fallback)
    case 'list_append': {
      const left = evaluateSetValue(item, operand.left)
      const right = evaluateSetValue(item, operand.right)
      if (!('L' in left) || !('L' in right)) {
        throw validation('An operand in the update expression has an incorrect data type')
      }
      return { L: [...left.L, ...right.L] }
    }
    case 'arithmetic': {
      const left = evaluateSetValue(item, operand.left)
      const right = evaluateSetValue(item, operand.right)
      if (!('N' in left) || !('N' in right)) {
        throw validation('An operand in the update expression has an incorrect data type')
      }
      return { N: addNumbers(left.N, right.N, operand.operator) }
    }
    case 'size':
      throw validation('Invalid UpdateExpression: size is not allowed in an update expression')
  }
}

/**
 * Applies update actions to a copy of an item. Every value is read from the item as it was
 * before the update, like DynamoDB does.
 *
 * @param item - Item before the update; an object holding only the key when the item is new.
 * @param actions - Parsed update actions.
 * @param keyNames - Key attribute names, which an update must not change.
 * @returns The updated item and the paths that hold written values in it.
 */
export function applyUpdate(item: Item, actions: UpdateAction[], keyNames: readonly string[]): UpdateResult {
  const before = structuredClone(item)
  const after = structuredClone(item)
  // DynamoDB resolves every list index against the item before the update. List-element SETs run
  // in ascending path order, so writes past the end append in index order. List-element REMOVEs
  // run last in descending path order, so no removal shifts a position that is removed later,
  // also when one removal is inside an element of a list that another removal shortens.
  const throughList = (action: UpdateAction) => action.path.some((element) => element.kind === 'index')
  const ordered = [
    ...actions.filter((action) => !throughList(action) || (action.kind !== 'set' && action.kind !== 'remove')),
    ...actions.filter((action) => throughList(action) && action.kind === 'set').sort((left, right) => comparePaths(left.path, right.path)),
    ...actions.filter((action) => throughList(action) && action.kind === 'remove').sort((left, right) => comparePaths(right.path, left.path)),
  ]
  const writtenPaths: DocumentPath[] = []
  for (const action of ordered) {
    const [first] = action.path
    if (first?.kind === 'name' && keyNames.includes(first.name)) {
      throw validation(`One or more parameter values were invalid: Cannot update attribute ${first.name}. This attribute is part of the key`)
    }
    if (action.kind === 'set') {
      writtenPaths.push(writePath(after, action.path, evaluateSetValue(before, action.value)))
    } else if (action.kind === 'remove') {
      // A removal targets the item before the update, so a position that only a SET past the
      // end of the list filled in this update is left alone.
      if (readPath(before, action.path) !== undefined) {
        removePath(after, action.path)
        shiftAfterRemoval(writtenPaths, action.path)
      }
    } else {
      const operand = evaluateSetValue(before, action.value)
      const current = readPath(before, action.path)
      const next = action.kind === 'add' ? addValue(current, operand) : deleteMembers(current, operand)
      if (next === undefined) removePath(after, action.path)
      else writtenPaths.push(writePath(after, action.path, next))
    }
  }
  return { item: after, writtenPaths }
}

/**
 * Orders document paths element by element: list indexes by number, names by text, and a path
 * before the paths below it.
 *
 * @param left - Left path.
 * @param right - Right path.
 * @returns A negative, zero, or positive number like `Array.prototype.sort` expects.
 */
function comparePaths(left: DocumentPath, right: DocumentPath): number {
  for (let position = 0; position < Math.min(left.length, right.length); position += 1) {
    const a = left[position]
    const b = right[position]
    if (!a || !b) break
    if (a.kind === 'index' && b.kind === 'index') {
      if (a.index !== b.index) return a.index - b.index
    } else if (a.kind === 'name' && b.kind === 'name') {
      if (a.name !== b.name) return a.name < b.name ? -1 : 1
    } else {
      return a.kind === 'name' ? -1 : 1
    }
  }
  return left.length - right.length
}

/**
 * Moves recorded written paths up after a list element before them is removed, so they still
 * point at the values that were written.
 *
 * @param writtenPaths - Paths written so far, changed in place.
 * @param removed - Removed path.
 */
function shiftAfterRemoval(writtenPaths: DocumentPath[], removed: DocumentPath): void {
  const last = removed.at(-1)
  if (last?.kind !== 'index') return
  const depth = removed.length - 1
  for (const [position, path] of writtenPaths.entries()) {
    const element = path[depth]
    if (path.length <= depth || element?.kind !== 'index' || element.index <= last.index) continue
    if (comparePaths(path.slice(0, depth), removed.slice(0, depth)) !== 0) continue
    writtenPaths[position] = [...path.slice(0, depth), { kind: 'index', index: element.index - 1 }, ...path.slice(depth + 1)]
  }
}

/**
 * Computes the result of an ADD action.
 *
 * @param current - Stored value, if any.
 * @param operand - Added number or set.
 * @returns The new value.
 */
function addValue(current: AttributeValue | undefined, operand: AttributeValue): AttributeValue {
  if ('N' in operand) {
    if (current === undefined) return operand
    if (!('N' in current)) throw validation('An operand in the update expression has an incorrect data type')
    return { N: addNumbers(current.N, operand.N, '+') }
  }
  const added = setMembers(operand)
  if (!added) throw validation('Invalid UpdateExpression: Incorrect operand type for operator or function; operator: ADD')
  if (current === undefined) return operand
  const type = typeOf(operand)
  const stored = setMembers(current)
  if (!stored || typeOf(current) !== type) throw validation('An operand in the update expression has an incorrect data type')
  const merged = [...stored]
  const seen = new Set(stored.map((member) => setMemberKey(type, member)))
  for (const member of added) {
    const key = setMemberKey(type, member)
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(member)
    }
  }
  return createSet(type, merged)
}

/**
 * Computes the result of a DELETE action.
 *
 * @param current - Stored value, if any.
 * @param operand - Removed set members.
 * @returns The new value, or `undefined` when the set becomes empty or was absent.
 */
function deleteMembers(current: AttributeValue | undefined, operand: AttributeValue): AttributeValue | undefined {
  const removed = setMembers(operand)
  if (!removed) throw validation('Invalid UpdateExpression: Incorrect operand type for operator or function; operator: DELETE')
  if (current === undefined) return undefined
  const type = typeOf(operand)
  const stored = setMembers(current)
  if (!stored || typeOf(current) !== type) throw validation('An operand in the update expression has an incorrect data type')
  const removedKeys = new Set(removed.map((member) => setMemberKey(type, member)))
  const kept = stored.filter((member) => !removedKeys.has(setMemberKey(type, member)))
  return kept.length === 0 ? undefined : createSet(type, kept)
}

/**
 * Writes a value at a path, requiring every parent to exist like DynamoDB does.
 *
 * @param item - Item to change in place.
 * @param path - Target path.
 * @param value - New value.
 * @returns The path the value ended up at: a list index past the end becomes the appended position.
 */
function writePath(item: Item, path: DocumentPath, value: AttributeValue): DocumentPath {
  const parentPath = path.slice(0, -1)
  const last = path.at(-1)
  if (!last) return path
  if (parentPath.length === 0) {
    if (last.kind === 'name') writeAttribute(item, last.name, value)
    return path
  }
  const parent = readPath(item, parentPath)
  if (last.kind === 'name' && parent && 'M' in parent) {
    writeAttribute(parent.M, last.name, value)
    return path
  }
  if (last.kind === 'index' && parent && 'L' in parent) {
    if (last.index < parent.L.length) {
      parent.L[last.index] = value
      return path
    }
    parent.L.push(value)
    return [...parentPath, { kind: 'index', index: parent.L.length - 1 }]
  }
  throw validation('The document path provided in the update expression is invalid for update')
}

/**
 * Removes the value at a path; absent paths are left as they are.
 *
 * @param item - Item to change in place.
 * @param path - Target path.
 */
function removePath(item: Item, path: DocumentPath): void {
  const parentPath = path.slice(0, -1)
  const last = path.at(-1)
  if (!last) return
  if (parentPath.length === 0) {
    if (last.kind === 'name') Reflect.deleteProperty(item, last.name)
    return
  }
  const parent = readPath(item, parentPath)
  if (last.kind === 'name' && parent && 'M' in parent) Reflect.deleteProperty(parent.M, last.name)
  else if (last.kind === 'index' && parent && 'L' in parent) parent.L.splice(last.index, 1)
}

/** Requested sub-paths below one document position, built from projected paths. */
type ProjectionNode = {
  /** Whether a path ends here, so the whole value is kept. */
  whole: boolean
  /** Requested map members by name. */
  names: Map<string, ProjectionNode>
  /** Requested list elements by index. */
  indexes: Map<number, ProjectionNode>
}

/**
 * Creates an empty projection node.
 *
 * @returns A node with no requested paths.
 */
function projectionNode(): ProjectionNode {
  return { whole: false, names: new Map(), indexes: new Map() }
}

/**
 * Copies the requested parts of a value: map members by name and list elements by index, kept
 * in index order and packed together like DynamoDB returns them.
 *
 * @param value - Stored value.
 * @param node - Requested sub-paths.
 * @returns The projected value, or `undefined` when nothing requested exists.
 */
function projectValue(value: AttributeValue, node: ProjectionNode): AttributeValue | undefined {
  if (node.whole) return structuredClone(value)
  if ('M' in value && node.names.size > 0) {
    const projected = projectMembers(value.M, node.names)
    return Object.keys(projected).length > 0 ? { M: projected } : undefined
  }
  if ('L' in value && node.indexes.size > 0) {
    const elements = [...node.indexes.entries()]
      .sort(([left], [right]) => left - right)
      .flatMap(([index, child]) => {
        const element = value.L[index]
        const projected = element === undefined ? undefined : projectValue(element, child)
        return projected === undefined ? [] : [projected]
      })
    return elements.length > 0 ? { L: elements } : undefined
  }
  return undefined
}

/**
 * Copies the requested members of a map or an item.
 *
 * @param members - Map members or item attributes.
 * @param names - Requested members by name.
 * @returns The projected members.
 */
function projectMembers(members: Item, names: Map<string, ProjectionNode>): Item {
  const projected: Item = {}
  for (const [name, child] of names) {
    const value = readAttribute(members, name)
    const kept = value === undefined ? undefined : projectValue(value, child)
    if (kept !== undefined) writeAttribute(projected, name, kept)
  }
  return projected
}

/**
 * Keeps only the given document paths of an item, like ProjectionExpression and the
 * UPDATED_OLD / UPDATED_NEW return values do.
 *
 * @param item - Full item.
 * @param paths - Kept paths, which may go through map members and list indexes.
 * @returns The projected item.
 */
export function projectItem(item: Item, paths: DocumentPath[]): Item {
  const root = projectionNode()
  for (const path of paths) {
    let node = root
    for (const element of path) {
      const children: Map<string | number, ProjectionNode> = element.kind === 'name' ? node.names : node.indexes
      const key = element.kind === 'name' ? element.name : element.index
      const child = children.get(key) ?? projectionNode()
      children.set(key, child)
      node = child
    }
    node.whole = true
  }
  return projectMembers(item, root.names)
}
