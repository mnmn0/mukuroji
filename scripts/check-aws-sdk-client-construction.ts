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
 * `@aws-sdk/*` package (by name or through a namespace import), or a DynamoDB class passed to `createAwsSdkClient`, in a file outside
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
  const { clientNames, namespaces, factoryNames, factoryNamespaces } = readAwsSdkImports(file)
  if (clientNames.size === 0 && namespaces.size === 0) return []
  const entryFile = path.startsWith(CLIENT_ENTRY_DIRECTORY)
  const violations: AwsSdkClientConstructionViolation[] = []

  /** Records one construction at the node's position. */
  const report = (node: ts.Node, construction: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
    violations.push({ path, line: line + 1, construction })
  }

  /**
   * Resolves an expression that names an imported client class, such as `S3Client`, a renamed
   * import, or `s3.S3Client` for a namespace import.
   */
  const readClientReference = (expression: ts.Expression): ClientReference | undefined => {
    if (ts.isIdentifier(expression)) {
      const importedName = clientNames.get(expression.text)
      return importedName ? { text: expression.text, importedName } : undefined
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
      namespaces.has(expression.expression.text) && expression.name.text.endsWith('Client')) {
      return {
        text: `${expression.expression.text}.${expression.name.text}`,
        importedName: expression.name.text,
      }
    }
    return undefined
  }

  /**
   * Returns the source text of a callee that names the generic factory, such as
   * `createAwsSdkClient`, a renamed import, or `aws.createAwsSdkClient` for a namespace import.
   */
  const readFactoryReference = (callee: ts.Expression): string | undefined => {
    if (ts.isIdentifier(callee)) return factoryNames.has(callee.text) ? callee.text : undefined
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
      factoryNamespaces.has(callee.expression.text) && callee.name.text === GENERIC_CLIENT_FACTORY) {
      return `${callee.expression.text}.${callee.name.text}`
    }
    return undefined
  }

  /** Visits every node and reports constructions of imported client classes. */
  const visit = (node: ts.Node): void => {
    const constructed = ts.isNewExpression(node) ? readClientReference(node.expression) : undefined
    if (!entryFile && constructed) report(node, `new ${constructed.text}(`)
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const wrapped = ts.isPropertyAccessExpression(callee) && callee.name.text === 'from'
        ? readClientReference(callee.expression)
        : undefined
      if (!entryFile && wrapped) report(node, `${wrapped.text}.from(`)
      const [firstArgument] = node.arguments
      const passed = firstArgument ? readClientReference(firstArgument) : undefined
      const factory = readFactoryReference(callee)
      if (factory && passed && DYNAMODB_CLIENT_CLASSES.has(passed.importedName)) {
        report(node, `${factory}(${passed.text}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

/**
 * One expression that names an imported AWS SDK client class.
 */
interface ClientReference {
  /** Source text of the reference, such as `D` or `ddb.DynamoDBClient`. */
  readonly text: string
  /** Name the package exports the class under, such as `DynamoDBClient`. */
  readonly importedName: string
}

/**
 * Value bindings that one file imports from `@aws-sdk/*` packages and the generic factory.
 */
interface AwsSdkImports {
  /** Imported `*Client` classes, keyed by local name, with the name the package exports. */
  readonly clientNames: Map<string, string>
  /** Local names of namespace imports, such as `s3` in `import * as s3 from '@aws-sdk/client-s3'`. */
  readonly namespaces: Set<string>
  /** Local names bound to `createAwsSdkClient`, including renamed imports. */
  readonly factoryNames: Set<string>
  /** Local names of namespace imports of a module other than `@aws-sdk/*`, which may hold the factory. */
  readonly factoryNamespaces: Set<string>
}

/**
 * Collects the value bindings one file imports from `@aws-sdk/*` packages and the generic factory.
 *
 * @param file - Parsed source file.
 * @returns Imported client classes, namespace names, and generic factory names.
 */
function readAwsSdkImports(file: ts.SourceFile): AwsSdkImports {
  const clientNames = new Map<string, string>()
  const namespaces = new Set<string>()
  const factoryNames = new Set<string>()
  const factoryNamespaces = new Set<string>()
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const moduleName = statement.moduleSpecifier.text
    const sdkImport = moduleName.startsWith('@aws-sdk/')
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) continue
    const bindings = clause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) {
      (sdkImport ? namespaces : factoryNamespaces).add(bindings.name.text)
    }
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue
      const importedName = (element.propertyName ?? element.name).text
      if (sdkImport && importedName.endsWith('Client')) clientNames.set(element.name.text, importedName)
      if (!sdkImport && importedName === GENERIC_CLIENT_FACTORY) factoryNames.add(element.name.text)
    }
  }
  return { clientNames, namespaces, factoryNames, factoryNamespaces }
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
