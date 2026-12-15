import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/** Directory whose files may construct AWS SDK clients directly. */
const CLIENT_ENTRY_DIRECTORY = 'server/src/infrastructure/aws/'

/** Function that builds AWS SDK clients other than DynamoDB. */
const GENERIC_CLIENT_FACTORY = 'createAwsSdkClient'

/** DynamoDB classes that must be built through the DynamoDB entry in `dynamodb-client.ts`. */
const DYNAMODB_CLIENT_CLASSES = new Set(['DynamoDBClient', 'DynamoDBDocumentClient'])

/**
 * One place that builds an AWS SDK client outside the shared entry.
 */
export interface AwsSdkClientConstructionViolation {
  /** Repository-relative path of the file. */
  readonly path: string
  /** One-based line of the construction. */
  readonly line: number
  /** Construction found, such as `new S3Client(`. */
  readonly construction: string
}

/**
 * Reports where one source file builds an AWS SDK client outside the shared entry.
 *
 * A violation is `new <Client>(` or `<Client>.from(` on a `*Client` class imported from an
 * `@aws-sdk/*` package, or a DynamoDB class passed to `createAwsSdkClient`, in a file outside
 * `server/src/infrastructure/aws/`.
 *
 * @param path - Repository-relative path, used to allow the entry directory.
 * @param source - TypeScript source text.
 * @returns The violations, in source order.
 */
export function findAwsSdkClientConstructions(
  path: string,
  source: string,
): AwsSdkClientConstructionViolation[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const clientNames = readImportedAwsSdkClientNames(file)
  if (clientNames.size === 0) return []
  const entryFile = path.startsWith(CLIENT_ENTRY_DIRECTORY)
  const violations: AwsSdkClientConstructionViolation[] = []

  /** Records one construction at the node's position. */
  const report = (node: ts.Node, construction: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
    violations.push({ path, line: line + 1, construction })
  }

  /** Visits every node and reports constructions of imported client classes. */
  const visit = (node: ts.Node): void => {
    if (!entryFile && ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
      clientNames.has(node.expression.text)) {
      report(node, `new ${node.expression.text}(`)
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (!entryFile && ts.isPropertyAccessExpression(callee) && callee.name.text === 'from' &&
        ts.isIdentifier(callee.expression) && clientNames.has(callee.expression.text)) {
        report(node, `${callee.expression.text}.from(`)
      }
      const [firstArgument] = node.arguments
      if (ts.isIdentifier(callee) && callee.text === GENERIC_CLIENT_FACTORY && firstArgument &&
        ts.isIdentifier(firstArgument) && DYNAMODB_CLIENT_CLASSES.has(firstArgument.text)) {
        report(node, `${GENERIC_CLIENT_FACTORY}(${firstArgument.text}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

/**
 * Collects local names of `*Client` value imports from `@aws-sdk/*` packages.
 *
 * @param file - Parsed source file.
 * @returns Local binding names, including renamed imports.
 */
function readImportedAwsSdkClientNames(file: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (!statement.moduleSpecifier.text.startsWith('@aws-sdk/')) continue
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) continue
    const bindings = clause.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      const importedName = (element.propertyName ?? element.name).text
      if (!element.isTypeOnly && importedName.endsWith('Client')) names.add(element.name.text)
    }
  }
  return names
}

/**
 * Lists production TypeScript files under one directory, skipping tests and test support.
 *
 * @param directory - Absolute directory to walk.
 * @returns Absolute file paths.
 */
function listProductionSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === 'test-support' ? [] : listProductionSourceFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : []
  })
}

/**
 * Checks `server/src` and exits non-zero when a file builds an AWS SDK client outside the entry.
 *
 * @param repositoryRoot - Absolute repository root.
 * @returns The violations found.
 */
export function checkRepository(repositoryRoot: string): AwsSdkClientConstructionViolation[] {
  return listProductionSourceFiles(join(repositoryRoot, 'server/src')).flatMap((path) =>
    findAwsSdkClientConstructions(
      relative(repositoryRoot, path).split('\\').join('/'),
      readFileSync(path, 'utf8'),
    ))
}

if (import.meta.main) {
  const violations = checkRepository(join(import.meta.dir, '..'))
  for (const violation of violations) {
    console.error(
      `${violation.path}:${violation.line}: ${violation.construction} builds an AWS SDK client outside ` +
        `${CLIENT_ENTRY_DIRECTORY}. Use createDynamoDbSdkClient, wrapDynamoDbDocumentClient, or createAwsSdkClient.`,
    )
  }
  if (violations.length > 0) process.exit(1)
}
