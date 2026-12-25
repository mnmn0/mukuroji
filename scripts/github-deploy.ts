/**
 * Deploys the Mukuroji stack and Web app from the GitHub Actions `production` Environment.
 *
 * Usage (inside the deploy workflow, after `aws-actions/configure-aws-credentials`):
 *   AWS_REGION=ap-northeast-1 bun run deploy:github deploy
 *   AWS_REGION=ap-northeast-1 bun run deploy:github runtime-control-enable
 *   AWS_REGION=ap-northeast-1 bun run deploy:github runtime-control-disable
 *   AWS_REGION=ap-northeast-1 bun run deploy:github runtime-control-disable-all-at-once
 *   AWS_REGION=ap-northeast-1 WEB_RELEASE_COMMIT=<sha> bun run deploy:github web-rollback
 *
 * `deploy` reads the non-secret stack parameters from SSM Parameter Store under
 * `/mukuroji/deploy/config/` (written once by `cdk/deploy-access/github-deploy-access.template.json`),
 * and the secret ones from SecureString parameters under `/mukuroji/deploy/secrets/`. Before the
 * stack exists it generates any missing secret and stores it without overwriting; once the stack
 * exists a missing secret stops the deploy, because a new value would change audit IDs and token
 * hashes. A first deploy also turns external AI providers off unless
 * `/mukuroji/deploy/config/ai-external-providers` names some; later deploys keep the stack's value
 * unless that parameter exists. The email senders and the monthly budget are passed only when
 * `/mukuroji/deploy/config/` sets them, and each deploy reports the senders that are not set. It then
 * runs `cdk deploy`, publishes the Web app with `scripts/deploy-web.sh`, and checks that `/api/health`
 * reports the deployed commit. The workflow only calls this script, so later changes to the deploy
 * steps go through a normal pull request.
 *
 * The job log is public, so `deploy` runs CDK twice. Before it reads any configuration it synthesizes
 * the stack and publishes the assets; that output cannot contain a configured value and is shown as it
 * is. `cdk deploy` then gets the values for the prepared assembly, and only the parts of its output that
 * are known to be safe are shown.
 */

import { randomBytes } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Operation that the workflow's `operation` input selects. */
export type GitHubDeployOperation =
  | 'deploy'
  | 'runtime-control-enable'
  | 'runtime-control-disable'
  | 'runtime-control-disable-all-at-once'
  | 'web-rollback'

const OPERATIONS: readonly GitHubDeployOperation[] = [
  'deploy',
  'runtime-control-enable',
  'runtime-control-disable',
  'runtime-control-disable-all-at-once',
  'web-rollback',
]

/** SSM path that holds the non-secret deploy configuration. */
export const DEPLOY_CONFIG_PATH = '/mukuroji/deploy/config'
/** SSM path that holds the SecureString deploy secrets. */
export const DEPLOY_SECRETS_PATH = '/mukuroji/deploy/secrets'

/**
 * Result of one external command.
 */
export interface CommandResult {
  /** Process exit code. */
  readonly exitCode: number
  /** Captured standard output; empty when the output was streamed. */
  readonly stdout: string
  /** Captured standard error; empty when the output was streamed. */
  readonly stderr: string
}

/**
 * Rewrites one output line, without its line break, before it is printed.
 *
 * @param line - Output line.
 * @returns The line to print, or `undefined` to leave it out.
 */
export type LineFilter = (line: string) => string | undefined

/**
 * Filters for the output of one command. The two streams can be read in any order, so neither filter
 * depends on what the other one has seen.
 */
export interface OutputFilters {
  /** Filter of standard output. */
  readonly output: LineFilter
  /** Filter of standard error. */
  readonly error: LineFilter
}

/**
 * Filters for the output of `cdk deploy`, and what they learned about a failure.
 */
export interface DeployOutput extends OutputFilters {
  /**
   * Describes in fixed words how far `cdk deploy` came, for a failure.
   *
   * @returns Sentences that contain no part of the output.
   */
  readonly describeFailure: () => string
}

/**
 * Options for one external command.
 */
export interface CommandOptions {
  /** Working directory relative to the repository root. */
  readonly cwd?: string
  /**
   * Streams output to the job log, which is public, instead of capturing it: through these filters, or
   * `unfiltered` for a command that knows no value to hide.
   */
  readonly filters?: OutputFilters | 'unfiltered'
}

/**
 * Side effects used by {@link runGitHubDeploy}, replaceable in tests.
 */
export interface GitHubDeployDependencies {
  /**
   * Runs one external command without a shell.
   *
   * @param command - Program and arguments.
   * @param options - Working directory and output handling.
   * @returns Exit code and captured output.
   */
  readonly run: (command: readonly string[], options?: CommandOptions) => Promise<CommandResult>
  /**
   * Creates a new random secret.
   *
   * @returns 64 lowercase hex characters (32 random bytes).
   */
  readonly generateSecret: () => string
  /**
   * Hides a value in the rest of the job log.
   *
   * @param value - Value to hide.
   */
  readonly mask: (value: string) => void
  /**
   * Requests a URL and returns its JSON body.
   *
   * @param url - URL to request.
   * @returns The parsed body, or `undefined` when the request failed or the status was not 200.
   */
  readonly fetchJson: (url: string) => Promise<unknown>
  /**
   * Reads a file that a command wrote.
   *
   * @param path - File path.
   * @returns The file content.
   */
  readonly readText: (path: string) => Promise<string>
  /** Directory for the CDK outputs file. */
  readonly workDirectory: string
  /**
   * Waits before the next health check.
   *
   * @param milliseconds - Time to wait.
   */
  readonly sleep: (milliseconds: number) => Promise<void>
  /**
   * Prints one progress line.
   *
   * @param line - Text to print.
   */
  readonly log: (line: string) => void
  /**
   * Adds Markdown to the job summary.
   *
   * @param markdown - Text to append.
   */
  readonly summary: (markdown: string) => Promise<void>
}

/**
 * Values from the workflow run that the operation needs.
 */
export interface GitHubDeployContext {
  /** AWS Region of the stack. */
  readonly region: string
  /** Application stack name. */
  readonly stackName: string
  /** Full commit SHA that the workflow checked out (`GITHUB_SHA`). */
  readonly commitSha: string
  /** `GITHUB_RUN_ID`. */
  readonly runId: string
  /** `GITHUB_RUN_ATTEMPT`. */
  readonly runAttempt: string
  /** Release commit for `web-rollback`; empty for other operations. */
  readonly webReleaseCommit: string
  /** Repository web URL (`GITHUB_SERVER_URL/GITHUB_REPOSITORY`); empty when unknown. */
  readonly repositoryUrl?: string
}

/**
 * Timing used while waiting for `/api/health`; shortened in tests.
 */
export interface GitHubDeployTiming {
  /** Interval between health checks. */
  readonly healthPollMilliseconds: number
  /** Number of health checks before giving up. */
  readonly healthAttempts: number
}

/**
 * Non-secret deploy configuration stored under {@link DEPLOY_CONFIG_PATH}.
 */
export interface DeployConfiguration {
  /** Lowercase email of the first Workspace owner. */
  readonly initialOwnerEmail: string
  /** Canonical Workspace ID. */
  readonly workspaceDirectoryId: string
  /** Primary alarm SNS topic name. */
  readonly alarmPrimaryTopicName: string
  /** Secondary alarm SNS topic name. */
  readonly alarmSecondaryTopicName: string
  /** Comma-separated CORS origins, or empty to use the stack's `WebUrl`. */
  readonly apiAllowedOrigins: string
  /**
   * Explicit `AiExternalProviders` stack value, where empty turns external AI off; `undefined` when
   * the operator set nothing.
   */
  readonly aiExternalProviders: string | undefined
  /** Explicit values of the {@link OPERATOR_SETTINGS} by stack parameter name; unset ones are absent. */
  readonly operatorSettings: ReadonlyMap<string, string>
}

/**
 * One optional stack parameter whose value only the operator can decide.
 */
interface OperatorSetting {
  /** CloudFormation parameter name of the Mukuroji stack. */
  readonly stackParameter: string
  /** Name under {@link DEPLOY_CONFIG_PATH}. */
  readonly ssmName: string
  /** Format that the stack parameter accepts. */
  readonly pattern: RegExp
  /** Accepted format, for the error message. */
  readonly expected: string
  /** Whether the value is an email address, which `disabled` clears. No value is shown in the job log. */
  readonly email: boolean
}

/**
 * Builds the GitHub Actions command that hides a value in the rest of the job log.
 *
 * The runner decodes `%25`, `%0D` and `%0A` in the command, so an unescaped `%` would mask another value.
 *
 * @param value - Value to hide.
 * @returns The workflow command line to print.
 */
export function buildMaskCommand(value: string): string {
  return `::add-mask::${value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`
}

/** Email address format of the stack's sender parameters. */
const EMAIL_PATTERN = /^(?=.{1,254}$)[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/

/** Text shown instead of an email address in the public job log and summary. */
const HIDDEN_ADDRESS = '[address hidden]'

/** Stack parameters that hold an email address. */
const ADDRESS_PARAMETERS = [
  'InitialOwnerEmail',
  'InitialOwnerUsername',
  'CostBudgetAlertEmail',
  'NotificationEmailSender',
  'CognitoEmailSender',
] as const

/** ANSI escape sequences, which could otherwise split a value. */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[A-Za-z]/g

/** Any email address; the local part is bounded so a long line cannot make matching slow. */
const ANY_ADDRESS_PATTERN = /[^\s@,;<>"'`()[\]{}|=:/\\]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*\.[a-z]{2,63}/gi

/** Logical ID of the stack's AWS Budgets resource. */
const BUDGET_RESOURCE = 'MonthlyCostBudget'

/** Type of {@link BUDGET_RESOURCE}. */
const BUDGET_TYPE = 'AWS::Budgets::Budget'

/** Mentions of the budget resource or its parameter, by the names only they have. */
const BUDGET_NAME_PATTERN = /MonthlyCostBudget|AWS::Budgets/

/** Where an authorized person finds what the public log leaves out. */
const BUDGET_GUIDE = 'Details are not shown here. An authorized person can read them in the CloudFormation console (see cdk/README.md).'

/** Printed instead of text about anything else that names the budget. */
const BUDGET_LINE_LEFT_OUT = `[output about the monthly budget left out] ${BUDGET_GUIDE}`

/** Longest output line that is printed; a longer one is left out as a whole. */
const MAX_LINE_LENGTH = 16_384

/** Printed instead of a line that is too long; a cut line could end inside an address. */
const LONG_LINE_LEFT_OUT = '[long line left out]'

/**
 * Causes that may be printed for a failed budget, by the error code that CloudFormation reports.
 *
 * Only codes whose public definition alone gives the cause are listed, and only codes that the same
 * page calls retriable suggest another run. Every other code gets the guide without a cause. Source:
 * https://docs.aws.amazon.com/cloudformation-cli/latest/userguide/resource-type-test-contract-errors.html
 */
export const BUDGET_FAILURE_CAUSES: ReadonlyMap<string, string> = new Map([
  // "The customer has insufficient permissions to perform this request." Terminal.
  ['AccessDenied', 'insufficient permissions for the request'],
  // "The specified resource already existed before the execution of this handler." Create only. Terminal.
  ['AlreadyExists', 'the budget already existed before CloudFormation tried to create it'],
  // "Invalid input from the user has generated a generic exception." Terminal.
  ['InvalidRequest', 'the request had invalid input'],
  // "A non-transient resource limit was reached on the service side." Terminal.
  ['ServiceLimitExceeded', 'a non-transient resource limit was reached in AWS'],
  // "The downstream service returned an internal error, typically with a 5XX HTTP Status code." Retriable.
  ['ServiceInternalError', 'the AWS service returned an internal error; run the deploy again later'],
  // "The request was throttled by a downstream service." Retriable.
  ['Throttling', 'AWS throttled the request; run the deploy again later'],
])

/** A `--progress events` line of `cdk deploy`: stack, progress, time, status, type, and the rest. */
const CDK_EVENT_PATTERN = /^([\w-]+ \| )(?:\s*\d+(?:\/\s*\d+)? \| )?(\d[^|]{0,20}\| )([A-Z_]+)([^|]{0,40}\| )(\w+(?:::[\w@-]+)+)(\s*\| )(.*)$/

/** Resource heading of the failure report of `cdk deploy`: `Stack/Id  (AWS::Type LogicalId)`. */
const CDK_RESOURCE_HEADING_PATTERN = /^\S.*  \((\w+(?:::[\w@-]+)+) (\w+)\)$/

/** Line of the failure report that belongs to the heading before it. */
const CDK_RESOURCE_DETAIL_PATTERN = /^(?: {2}\s*\S|Source Location: )/

/** Type of a stack, whose reasons can repeat those of any resource and of the parameters. */
const STACK_TYPE = 'AWS::CloudFormation::Stack'

/** Message of AWS for expired credentials. */
const EXPIRED_TOKEN_MESSAGE = 'The security token included in the request is expired'

/** How far `cdk deploy` came, in fixed words, and where the cause of a failure can be found. */
const DEPLOY_PROGRESS = {
  before: 'It ended before it asked CloudFormation for a change set, so the CloudFormation console does not show the cause. ' +
    'An authorized person can look for a denied request in CloudTrail (see cdk/README.md).',
  changeSet: 'It ended while CloudFormation prepared the change set. An authorized person can read the cause in the change sets of ' +
    'the stack, or in the CreateChangeSet event in CloudTrail (see cdk/README.md).',
  resources: 'CloudFormation had started to change resources. An authorized person can read every reason in the CloudFormation ' +
    'console (see cdk/README.md).',
} as const

/** Reason of a resource that CloudFormation stopped because another one failed. */
const CANCELLED_PATTERN = /Resource \w+ cancell?ed\s*$/i

/**
 * Hides values that must not reach the public job log and summary.
 */
export interface OutputRedactor {
  /**
   * Hides an address that {@link redactAddresses} could not recognize by its form.
   *
   * @param address - Address to hide; empty is ignored.
   */
  readonly addAddress: (address: string) => void
  /**
   * Hides email addresses.
   *
   * @param text - Text to print.
   * @returns The text without addresses.
   */
  readonly redactAddresses: (text: string) => string
  /** Filters for a command that does not get the budget amount. */
  readonly filters: OutputFilters
}

/**
 * Describes why the budget failed without repeating any part of the reason AWS gave.
 *
 * @param reason - Reason of the failed event; it can contain the amount, addresses, or defaults.
 * @returns One of our own sentences, with the error code only when it is a known one.
 */
function summarizeBudgetFailure(reason: string): string {
  // CloudFormation adds the code after the message, so a code inside the message does not count.
  const code = /HandlerErrorCode: (\w+)\)\s*$/.exec(reason)?.[1] ?? ''
  const cause = BUDGET_FAILURE_CAUSES.get(code)
  return cause === undefined ? `The cause is not a known one. ${BUDGET_GUIDE}` : `Cause: ${cause} (${code}). ${BUDGET_GUIDE}`
}

/**
 * Prepares one output line for matching and printing.
 *
 * @param line - Output line; a long one is cut, so matching stays fast.
 * @param redactAddresses - Hides email addresses.
 * @returns The line without escape sequences and addresses.
 */
function cleanLine(line: string, redactAddresses: (text: string) => string): string {
  return redactAddresses(line.slice(0, MAX_LINE_LENGTH).replace(ANSI_PATTERN, ''))
}

/**
 * Creates the filters for one `cdk deploy`, which gets the budget amount and the addresses.
 *
 * Only lines that are known to be safe are printed: events and failure reports of resources other than
 * the budget, whose template does not refer to the amount, and fixed sentences. Every other line is
 * dropped at once, whatever it says, so an unknown kind of failure cannot reveal the amount.
 *
 * Whether the operator set the amount is hidden too, because the stack default is public. On an update,
 * CloudFormation reports the budget only when it changes, so its events and the number of changed
 * resources are left out. That a budget really failed is still reported.
 *
 * @param stackName - Application stack name.
 * @param redactAddresses - Hides email addresses; the reasons of other resources can contain them.
 * @returns The filters and the description of a failure.
 */
export function createDeployOutput(stackName: string, redactAddresses: (text: string) => string): DeployOutput {
  const changeSetLine = `${stackName}: creating CloudFormation changeset...`
  // Whole lines: while a role is assumed or the change set is created, and after that.
  const expiredCredentialsLines = new Set([
    'Assuming role failed: ExpiredToken',
    EXPIRED_TOKEN_MESSAGE,
    `❌  ${stackName} failed: ExpiredToken: ${EXPIRED_TOKEN_MESSAGE}`,
  ])
  let progress: keyof typeof DEPLOY_PROGRESS = 'before'
  let credentialsExpired = false
  // Whether the last lines of standard error are the report of a resource that may be shown.
  let inReport = false
  return {
    output: (line) => {
      if (line.length > MAX_LINE_LENGTH) return undefined
      const text = cleanLine(line, redactAddresses)
      if (text === changeSetLine) {
        progress = 'changeSet'
        return text
      }
      const event = CDK_EVENT_PATTERN.exec(text)
      if (!event) return undefined
      progress = 'resources'
      const [, stack = '', time = '', status = '', padding = '', type = '', separator = '', rest = ''] = event
      const prefix = stack + time + status + padding + type + separator
      if (type === STACK_TYPE) return `${prefix}${stackName}`
      if (type !== BUDGET_TYPE) return prefix + (BUDGET_NAME_PATTERN.test(rest) ? BUDGET_LINE_LEFT_OUT : rest)
      const failed = status.endsWith('FAILED') && !CANCELLED_PATTERN.test(rest)
      return failed ? `${prefix}${BUDGET_RESOURCE} ${summarizeBudgetFailure(rest)}` : undefined
    },
    error: (line) => {
      if (line.length > MAX_LINE_LENGTH) {
        inReport = false
        return undefined
      }
      const text = cleanLine(line, redactAddresses)
      if (expiredCredentialsLines.has(text.trim())) credentialsExpired = true
      const heading = CDK_RESOURCE_HEADING_PATTERN.exec(text)
      if (heading) {
        const budget = BUDGET_NAME_PATTERN.test(text)
        inReport = !budget && heading[1] !== STACK_TYPE
        if (budget) return `${BUDGET_RESOURCE}: ${BUDGET_GUIDE}`
        return inReport ? text : undefined
      }
      inReport &&= CDK_RESOURCE_DETAIL_PATTERN.test(text) && !BUDGET_NAME_PATTERN.test(text)
      return inReport ? text : undefined
    },
    describeFailure: () =>
      `${credentialsExpired ? 'The AWS credentials of the job had expired. ' : ''}${DEPLOY_PROGRESS[progress]}`,
  }
}

/**
 * Creates the redactor of one operation.
 *
 * The budget amount is never compared with the output: a short amount such as `50` also occurs in
 * unrelated numbers, and hiding exactly those would reveal it. Only `cdk deploy` gets the amount, and
 * {@link createDeployOutput} decides what of its output is printed.
 *
 * @returns The redactor.
 */
export function createOutputRedactor(): OutputRedactor {
  const addresses = new Set<string>()
  /**
   * Replaces every known address, and anything shaped like an address, with {@link HIDDEN_ADDRESS}.
   *
   * @param text - Text to print.
   * @returns The text without addresses.
   */
  const redactAddresses = (text: string): string => {
    let redacted = text
    // Longest first, so an address that contains another one is hidden as a whole.
    for (const address of [...addresses].sort((left, right) => right.length - left.length)) {
      redacted = redacted.replace(new RegExp(address.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&'), 'gi'), HIDDEN_ADDRESS)
    }
    return redacted.replace(ANY_ADDRESS_PATTERN, HIDDEN_ADDRESS)
  }
  /**
   * Filters one output line of a command that does not get the budget amount.
   *
   * @param line - Output line.
   * @returns The line without addresses, or a fixed text when it is too long or names the budget.
   */
  const filterLine: LineFilter = (line) => {
    if (line.length > MAX_LINE_LENGTH) return LONG_LINE_LEFT_OUT
    const text = cleanLine(line, redactAddresses)
    return BUDGET_NAME_PATTERN.test(text) ? BUDGET_LINE_LEFT_OUT : text
  }
  return {
    addAddress: (address) => {
      if (!address) return
      addresses.add(address)
      addresses.add(encodeURIComponent(address))
    },
    redactAddresses,
    filters: { output: filterLine, error: filterLine },
  }
}

/** Email address format of the stack's `InitialOwnerEmail`. */
const OWNER_EMAIL_PATTERN = /^[^A-Z\s@]+@[^A-Z\s@]+$/

/** Settings passed to the stack only when the operator set them; none has a default here. */
const OPERATOR_SETTINGS: readonly OperatorSetting[] = [
  {
    stackParameter: 'NotificationEmailSender',
    ssmName: 'notification-email-sender',
    pattern: EMAIL_PATTERN,
    expected: 'one email address or disabled',
    email: true,
  },
  {
    stackParameter: 'CognitoEmailSender',
    ssmName: 'cognito-email-sender',
    pattern: EMAIL_PATTERN,
    expected: 'one email address or disabled',
    email: true,
  },
  {
    stackParameter: 'MonthlyCostBudgetUsd',
    ssmName: 'monthly-cost-budget-usd',
    pattern: /^(?:[1-9][0-9]{0,4}(?:\.[0-9]{1,2})?|100000(?:\.0{1,2})?)$/,
    expected: 'a USD amount from 1 to 100000',
    email: false,
  },
]

/** SSM name of the optional external AI setting under {@link DEPLOY_CONFIG_PATH}. */
const AI_EXTERNAL_PROVIDERS_CONFIG = 'ai-external-providers'

/**
 * `AiExternalProviders` stack value for each accepted SSM value. SSM cannot store an empty string,
 * so `disabled` stands for the empty stack value.
 */
const AI_EXTERNAL_PROVIDERS_VALUES: ReadonlyMap<string, string> = new Map([
  ['disabled', ''],
  ['anthropic', 'anthropic'],
  ['openai', 'openai'],
  ['anthropic,openai', 'anthropic,openai'],
])

/**
 * Stack statuses that `cdk deploy` handles as a create. CDK deletes a stack whose creation rolled
 * back and starts over without its previous parameter values, and a stack in `REVIEW_IN_PROGRESS`
 * has never been created. A creation rollback or a deletion still in progress may finish before CDK
 * looks the stack up again, which also ends in a create.
 */
const NOT_CREATED_STATUSES: ReadonlySet<string> = new Set([
  'ROLLBACK_IN_PROGRESS',
  'ROLLBACK_COMPLETE',
  'ROLLBACK_FAILED',
  'REVIEW_IN_PROGRESS',
  'DELETE_IN_PROGRESS',
])

/**
 * One secret stack parameter and its SecureString parameter.
 */
interface SecretSpec {
  /** CloudFormation parameter name of the Mukuroji stack. */
  readonly stackParameter: string
  /** Name under {@link DEPLOY_SECRETS_PATH}. */
  readonly ssmName: string
  /** Format that the stack parameter accepts. */
  readonly pattern: RegExp
}

/** Secrets that the default stack (no SSO, no optional modules) requires. */
const SECRET_SPECS: readonly SecretSpec[] = [
  { stackParameter: 'WorkspaceAuditPseudonymKey', ssmName: 'workspace-audit-pseudonym-key', pattern: /^[0-9a-f]{64}$/ },
  { stackParameter: 'EnterpriseIdentityTokenHashSecret', ssmName: 'enterprise-identity-token-hash-secret', pattern: /^\S{32,256}$/ },
  { stackParameter: 'RequestTokenHashSecret', ssmName: 'request-token-hash-secret', pattern: /^\S{32,256}$/ },
  { stackParameter: 'EdgeOriginSecret', ssmName: 'edge-origin-secret', pattern: /^[A-Za-z0-9_-]{32,128}$/ },
]

/**
 * Application stack as `describe-stacks` reports it.
 */
export interface StackState {
  /** `StackStatus`. */
  readonly status: string
  /** Outputs by key. */
  readonly outputs: ReadonlyMap<string, string>
  /** Current parameter values by name; `NoEcho` ones are masked by CloudFormation. */
  readonly parameters: ReadonlyMap<string, string>
}

/**
 * Error that stops the operation with a message for the job log.
 */
export class GitHubDeployError extends Error {
  /**
   * Creates the error.
   *
   * @param message - Message printed to the job log.
   */
  constructor(message: string) {
    super(message)
    this.name = 'GitHubDeployError'
  }
}

/**
 * Parses the operation argument.
 *
 * @param args - Command-line arguments after the script path.
 * @returns The operation; `deploy` when no argument is given.
 * @throws GitHubDeployError for an unknown or extra argument.
 */
export function parseGitHubDeployOperation(args: readonly string[]): GitHubDeployOperation {
  if (args.length > 1) throw new GitHubDeployError('Pass one operation.')
  const value = args[0] ?? 'deploy'
  const operation = OPERATIONS.find((candidate) => candidate === value)
  if (operation === undefined) {
    throw new GitHubDeployError(`Unknown operation "${value}". Use one of: ${OPERATIONS.join(', ')}.`)
  }
  return operation
}

/**
 * Builds the API runtime configuration revision for one workflow run.
 *
 * Every run attempt gets a new value, so a deploy never reuses a revision for different content.
 *
 * @param runId - `GITHUB_RUN_ID`.
 * @param runAttempt - `GITHUB_RUN_ATTEMPT`.
 * @returns A revision that the stack's `ApiRuntimeConfigurationRevision` pattern accepts.
 * @throws GitHubDeployError when either value is not a positive integer.
 */
export function buildRuntimeConfigurationRevision(runId: string, runAttempt: string): string {
  if (!/^[1-9][0-9]{0,19}$/.test(runId) || !/^[1-9][0-9]{0,5}$/.test(runAttempt)) {
    throw new GitHubDeployError('GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be positive integers.')
  }
  return `gh-${runId}-${runAttempt}`
}

/**
 * Reads an object property as a string.
 *
 * @param value - Object to read.
 * @param key - Property name.
 * @returns The string, or `undefined` when the property is missing or not a string.
 */
function stringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const property: unknown = Reflect.get(value, key)
  return typeof property === 'string' ? property : undefined
}

/**
 * Reads an object property as an array.
 *
 * @param value - Object to read.
 * @param key - Property name.
 * @returns The array, or an empty array when the property is missing or not an array.
 */
function arrayProperty(value: unknown, key: string): readonly unknown[] {
  if (typeof value !== 'object' || value === null) return []
  const property: unknown = Reflect.get(value, key)
  return Array.isArray(property) ? property : []
}

/**
 * Parses JSON printed by the `aws` CLI.
 *
 * @param output - Standard output of an `aws` command run with `--output json`.
 * @param command - Command name for the error message.
 * @returns The parsed value.
 * @throws GitHubDeployError when the output is not JSON.
 */
function parseJson(output: string, command: string): unknown {
  try {
    return JSON.parse(output)
  } catch {
    throw new GitHubDeployError(`aws ${command} did not print JSON.`)
  }
}

/**
 * Describes a failed `aws` command without its error output, which is not known in advance.
 *
 * @param result - Result of the command.
 * @returns The error code and operation that AWS reported, or the exit code of the CLI.
 */
function describeAwsFailure(result: CommandResult): string {
  const [, code, operation] = /An error occurred \((\w{1,64})\) when calling the (\w{1,64}) operation/.exec(result.stderr) ?? []
  return code === undefined || operation === undefined ? `exit code ${result.exitCode}` : `${code} (${operation})`
}

/**
 * Runs an `aws` command and fails on a non-zero exit code.
 *
 * @param dependencies - Command runner.
 * @param args - Arguments after `aws`.
 * @returns Standard output.
 * @throws GitHubDeployError with the error code when the command fails.
 */
async function aws(dependencies: GitHubDeployDependencies, args: readonly string[]): Promise<string> {
  const result = await dependencies.run(['aws', ...args])
  if (result.exitCode !== 0) {
    throw new GitHubDeployError(`aws ${args.slice(0, 2).join(' ')} failed: ${describeAwsFailure(result)}.`)
  }
  return result.stdout
}

/**
 * Reads the non-secret deploy configuration.
 *
 * @param dependencies - Command runner.
 * @param region - AWS Region.
 * @returns The configuration.
 * @throws GitHubDeployError when a required value is missing or a value is not accepted.
 */
export async function readDeployConfiguration(
  dependencies: GitHubDeployDependencies,
  region: string,
): Promise<DeployConfiguration> {
  const output = await aws(dependencies, [
    'ssm', 'get-parameters-by-path', '--region', region, '--path', DEPLOY_CONFIG_PATH, '--output', 'json',
  ])
  const values = new Map<string, string>()
  for (const parameter of arrayProperty(parseJson(output, 'ssm get-parameters-by-path'), 'Parameters')) {
    const name = stringProperty(parameter, 'Name')
    const value = stringProperty(parameter, 'Value')
    if (name !== undefined && value !== undefined) values.set(name.slice(DEPLOY_CONFIG_PATH.length + 1), value)
  }
  const required = (name: string): string => {
    const value = values.get(name)?.trim() ?? ''
    if (!value) {
      throw new GitHubDeployError(
        `${DEPLOY_CONFIG_PATH}/${name} is missing. Create the deploy access stack from cdk/deploy-access first.`,
      )
    }
    return value
  }
  const aiSetting = values.get(AI_EXTERNAL_PROVIDERS_CONFIG)?.trim()
  const aiExternalProviders = aiSetting === undefined ? undefined : AI_EXTERNAL_PROVIDERS_VALUES.get(aiSetting)
  if (aiSetting !== undefined && aiExternalProviders === undefined) {
    throw new GitHubDeployError(
      `${DEPLOY_CONFIG_PATH}/${AI_EXTERNAL_PROVIDERS_CONFIG} must be one of: ` +
        `${[...AI_EXTERNAL_PROVIDERS_VALUES.keys()].join(' | ')}.`,
    )
  }
  const operatorSettings = new Map<string, string>()
  for (const setting of OPERATOR_SETTINGS) {
    const value = values.get(setting.ssmName)?.trim()
    if (value === undefined) continue
    if (setting.email && value === 'disabled') {
      operatorSettings.set(setting.stackParameter, '')
    } else if (setting.pattern.test(value)) {
      operatorSettings.set(setting.stackParameter, value)
    } else {
      // The value is left out, because the job log is public.
      throw new GitHubDeployError(`${DEPLOY_CONFIG_PATH}/${setting.ssmName} must be ${setting.expected}.`)
    }
  }
  const initialOwnerEmail = required('initial-owner-email')
  if (!OWNER_EMAIL_PATTERN.test(initialOwnerEmail)) {
    throw new GitHubDeployError(`${DEPLOY_CONFIG_PATH}/initial-owner-email must be a lowercase email address.`)
  }
  return {
    initialOwnerEmail,
    workspaceDirectoryId: required('workspace-directory-id'),
    alarmPrimaryTopicName: required('alarm-primary-topic-name'),
    alarmSecondaryTopicName: required('alarm-secondary-topic-name'),
    apiAllowedOrigins: values.get('api-allowed-origins')?.trim() ?? '',
    aiExternalProviders,
    operatorSettings,
  }
}

/**
 * Reads the application stack.
 *
 * @param dependencies - Command runner.
 * @param region - AWS Region.
 * @param stackName - Application stack name.
 * @returns The stack, or `undefined` when it does not exist yet.
 * @throws GitHubDeployError when the call fails for another reason.
 */
export async function readStack(
  dependencies: GitHubDeployDependencies,
  region: string,
  stackName: string,
): Promise<StackState | undefined> {
  const result = await dependencies.run([
    'aws', 'cloudformation', 'describe-stacks', '--region', region, '--stack-name', stackName, '--output', 'json',
  ])
  if (result.exitCode !== 0) {
    if (result.stderr.includes('does not exist')) return undefined
    throw new GitHubDeployError(`aws cloudformation describe-stacks failed: ${describeAwsFailure(result)}.`)
  }
  const stack = arrayProperty(parseJson(result.stdout, 'cloudformation describe-stacks'), 'Stacks')[0]
  const status = stringProperty(stack, 'StackStatus')
  if (status === undefined) throw new GitHubDeployError('aws cloudformation describe-stacks returned no StackStatus.')
  const outputs = new Map<string, string>()
  for (const output of arrayProperty(stack, 'Outputs')) {
    const key = stringProperty(output, 'OutputKey')
    const value = stringProperty(output, 'OutputValue')
    if (key !== undefined && value !== undefined) outputs.set(key, value)
  }
  const parameters = new Map<string, string>()
  for (const parameter of arrayProperty(stack, 'Parameters')) {
    const key = stringProperty(parameter, 'ParameterKey')
    const value = stringProperty(parameter, 'ParameterValue')
    if (key !== undefined && value !== undefined) parameters.set(key, value)
  }
  return { status, outputs, parameters }
}

/**
 * Reads the deploy secrets, creating missing ones only before the stack exists.
 *
 * @param dependencies - Command runner, secret generator, and log masking.
 * @param region - AWS Region.
 * @param stackExists - Whether the application stack exists (in any status).
 * @returns Secret values by stack parameter name.
 * @throws GitHubDeployError when a secret is missing after the stack exists, or has the wrong format.
 */
export async function ensureDeploySecrets(
  dependencies: GitHubDeployDependencies,
  region: string,
  stackExists: boolean,
): Promise<ReadonlyMap<string, string>> {
  const read = async (): Promise<Map<string, string>> => {
    const output = await aws(dependencies, [
      'ssm', 'get-parameters', '--region', region, '--with-decryption', '--output', 'json',
      '--names', ...SECRET_SPECS.map((spec) => `${DEPLOY_SECRETS_PATH}/${spec.ssmName}`),
    ])
    const values = new Map<string, string>()
    for (const parameter of arrayProperty(parseJson(output, 'ssm get-parameters'), 'Parameters')) {
      const name = stringProperty(parameter, 'Name')
      const value = stringProperty(parameter, 'Value')
      if (name !== undefined && value !== undefined) values.set(name, value)
    }
    return values
  }

  let values = await read()
  const missing = SECRET_SPECS.filter((spec) => !values.has(`${DEPLOY_SECRETS_PATH}/${spec.ssmName}`))
  if (missing.length > 0) {
    const names = missing.map((spec) => `${DEPLOY_SECRETS_PATH}/${spec.ssmName}`).join(', ')
    if (stackExists) {
      throw new GitHubDeployError(
        `${names} missing while the stack exists. Restore the value the stack uses instead of generating a new one.`,
      )
    }
    for (const spec of missing) {
      const name = `${DEPLOY_SECRETS_PATH}/${spec.ssmName}`
      const value = dependencies.generateSecret()
      dependencies.mask(value)
      const result = await dependencies.run([
        'aws', 'ssm', 'put-parameter', '--region', region, '--name', name, '--type', 'SecureString',
        '--no-overwrite', '--value', value, '--description', `Mukuroji stack parameter ${spec.stackParameter}`,
      ])
      // Another run may have created it first; the value read back below wins.
      if (result.exitCode !== 0 && !result.stderr.includes('ParameterAlreadyExists')) {
        throw new GitHubDeployError(`aws ssm put-parameter failed for ${name}: ${describeAwsFailure(result)}.`)
      }
      dependencies.log(`Created ${name}.`)
    }
    values = await read()
  }

  const secrets = new Map<string, string>()
  for (const spec of SECRET_SPECS) {
    const name = `${DEPLOY_SECRETS_PATH}/${spec.ssmName}`
    const value = values.get(name)
    if (value === undefined) throw new GitHubDeployError(`${name} could not be read.`)
    dependencies.mask(value)
    if (!spec.pattern.test(value)) {
      throw new GitHubDeployError(`${name} does not match the format ${spec.stackParameter} accepts.`)
    }
    secrets.set(spec.stackParameter, value)
  }
  return secrets
}

/**
 * Decides the `AiExternalProviders` stack value for one deploy.
 *
 * The stack parameter defaults to `anthropic,openai`, and CloudFormation applies that default when a
 * create leaves the parameter out. The GA scope (#625) excludes AI, so a create without an explicit
 * setting turns external AI off. An update without one leaves the parameter out to keep its value.
 * While a creation is still running, either could be wrong, so the deploy stops until it settles.
 *
 * @param configured - Explicit value from the deploy configuration, or `undefined`.
 * @param stackStatus - `StackStatus` before the deploy, or `undefined` when the stack does not exist.
 * @returns The value to pass, where empty means off; `undefined` to leave the parameter out.
 * @throws GitHubDeployError when nothing is configured and the stack is still being created.
 */
export function resolveAiExternalProviders(
  configured: string | undefined,
  stackStatus: string | undefined,
): string | undefined {
  if (configured !== undefined) return configured
  if (stackStatus === 'CREATE_IN_PROGRESS') {
    throw new GitHubDeployError(
      'The stack is still CREATE_IN_PROGRESS, so whether external AI must be turned off is not known yet. ' +
        'Run deploy again after the creation finishes or rolls back.',
    )
  }
  return stackStatus === undefined || NOT_CREATED_STATUSES.has(stackStatus) ? '' : undefined
}

/**
 * What one deploy does with the {@link OPERATOR_SETTINGS}.
 */
export interface OperatorSettingsReport {
  /** Action by stack parameter name, without values. */
  readonly actions: ReadonlyMap<string, string>
  /** Senders without an operator's value after this deploy; never the budget. */
  readonly unset: readonly string[]
}

/**
 * Describes the operator's settings for the job log and summary, which are public: only whether each
 * sender is set, never a value.
 *
 * A setting that is not passed keeps the stack's value on an update and takes the stack's default on
 * a create. A sender counts as unset when the stack ends up without one. The budget always has the
 * same text: the stack default is public, so showing that nothing is set would reveal the amount.
 *
 * @param settings - Explicit values by stack parameter name.
 * @param before - Stack before the deploy, or `undefined` when it does not exist.
 * @returns The action per setting and the unset ones.
 */
export function describeOperatorSettings(
  settings: ReadonlyMap<string, string>,
  before: StackState | undefined,
): OperatorSettingsReport {
  const current = before === undefined || NOT_CREATED_STATUSES.has(before.status) ? undefined : before.parameters
  const actions = new Map<string, string>()
  const unset: string[] = []
  for (const { stackParameter, email } of OPERATOR_SETTINGS) {
    if (!email) {
      actions.set(stackParameter, 'hidden (check it in AWS, see cdk/README.md)')
      continue
    }
    const configured = settings.get(stackParameter)
    const kept = current?.get(stackParameter)
    if (configured !== undefined) {
      actions.set(stackParameter, configured ? 'set (value hidden)' : 'disabled (empty)')
    } else if (current === undefined) {
      actions.set(stackParameter, 'NOT SET (stack default)')
    } else if (kept) {
      actions.set(stackParameter, 'not passed (keeps the current value)')
    } else {
      actions.set(stackParameter, 'NOT SET (keeps the current value)')
    }
    if (!(configured ?? kept)) unset.push(stackParameter)
  }
  return { actions, unset }
}

/**
 * Builds the `--parameters` values for `cdk deploy`.
 *
 * Parameters left out keep their previous value on a stack update (CDK's default), so optional
 * settings such as Bedrock or SSO that an operator set before stay as they are. On a create they take
 * the template default.
 *
 * @param configuration - Non-secret configuration.
 * @param secrets - Secret values by stack parameter name.
 * @param commitSha - Deployed commit.
 * @param revision - API runtime configuration revision.
 * @param apiAllowedOrigins - CORS origins, or empty to leave the parameter out.
 * @param aiExternalProviders - `AiExternalProviders` value, where empty means off; `undefined` to leave
 *   the parameter out.
 * @returns `Name=value` pairs.
 */
export function buildStackParameters(
  configuration: DeployConfiguration,
  secrets: ReadonlyMap<string, string>,
  commitSha: string,
  revision: string,
  apiAllowedOrigins: string,
  aiExternalProviders: string | undefined,
): string[] {
  const parameters: [string, string][] = [
    ['WorkspaceDirectoryId', configuration.workspaceDirectoryId],
    ['InitialOwnerEmail', configuration.initialOwnerEmail],
    ['InitialOwnerUsername', configuration.initialOwnerEmail],
    ['AlarmPrimaryTopicName', configuration.alarmPrimaryTopicName],
    ['AlarmSecondaryTopicName', configuration.alarmSecondaryTopicName],
    ['ApiRuntimeConfigurationRevision', revision],
    ['ApplicationCommitSha', commitSha],
    ...secrets.entries(),
  ]
  if (apiAllowedOrigins) parameters.push(['ApiAllowedOrigins', apiAllowedOrigins])
  if (aiExternalProviders !== undefined) parameters.push(['AiExternalProviders', aiExternalProviders])
  parameters.push(...configuration.operatorSettings.entries())
  return parameters.map(([name, value]) => `${name}=${value}`)
}

/**
 * Runs a command whose output goes to the job log and fails on a non-zero exit code.
 *
 * @param dependencies - Command runner.
 * @param filters - Filters of its output, or `unfiltered`.
 * @param command - Program and arguments.
 * @param description - What the command does, for the error message.
 * @param cwd - Working directory relative to the repository root.
 * @throws GitHubDeployError when the command fails.
 */
async function runStreaming(
  dependencies: GitHubDeployDependencies,
  filters: OutputFilters | 'unfiltered',
  command: readonly string[],
  description: string,
  cwd?: string,
): Promise<void> {
  const result = await dependencies.run(command, {
    filters,
    ...(cwd === undefined ? {} : { cwd }),
  })
  if (result.exitCode !== 0) throw new GitHubDeployError(`${description} failed with exit code ${result.exitCode}.`)
}

/**
 * Waits until `/api/health` reports the deployed commit.
 *
 * @param dependencies - HTTP client, sleep, and log.
 * @param webUrl - Canonical Web URL.
 * @param commitSha - Expected `applicationCommitSha`.
 * @param timing - Poll interval and attempts.
 * @throws GitHubDeployError when the commit does not match in time.
 */
async function waitForHealthyCommit(
  dependencies: GitHubDeployDependencies,
  webUrl: string,
  commitSha: string,
  timing: GitHubDeployTiming,
): Promise<void> {
  const healthUrl = new URL('/api/health', webUrl).toString()
  let reported: string | undefined
  for (let attempt = 1; attempt <= timing.healthAttempts; attempt += 1) {
    reported = stringProperty(await dependencies.fetchJson(healthUrl), 'applicationCommitSha')
    if (reported === commitSha) {
      dependencies.log(`${healthUrl} reports ${commitSha}.`)
      return
    }
    if (attempt < timing.healthAttempts) await dependencies.sleep(timing.healthPollMilliseconds)
  }
  throw new GitHubDeployError(`${healthUrl} reports ${reported ?? 'no applicationCommitSha'}, expected ${commitSha}.`)
}

/**
 * Reads the commit the running API reports, without failing the deploy when it cannot.
 *
 * @param dependencies - HTTP client.
 * @param webUrl - Canonical Web URL of the running stack, if any.
 * @returns The full commit SHA, or undefined when the stack is new or the health check fails.
 */
async function readRunningCommit(
  dependencies: GitHubDeployDependencies,
  webUrl: string | undefined,
): Promise<string | undefined> {
  if (webUrl === undefined) return undefined
  try {
    const reported = stringProperty(
      await dependencies.fetchJson(new URL('/api/health', webUrl).toString()),
      'applicationCommitSha',
    )
    return reported !== undefined && /^[0-9a-f]{40}$/.test(reported) ? reported : undefined
  } catch {
    return undefined
  }
}

/**
 * Describes what one deploy changed, as job summary Markdown.
 *
 * The app's version is the deployed commit (ADR 0057), so the change history of a deploy is the
 * range from the commit that ran before it to the commit it deployed.
 *
 * @param previousCommit - Commit the API reported before the deploy, if known.
 * @param commitSha - Deployed commit.
 * @param repositoryUrl - Repository web URL, or empty when unknown.
 * @returns Markdown lines for the summary.
 */
export function describeDeployedChanges(
  previousCommit: string | undefined,
  commitSha: string,
  repositoryUrl: string,
): string[] {
  if (previousCommit === undefined) {
    return ['| Previous commit | unknown (first deploy, or `/api/health` did not answer) |']
  }
  if (previousCommit === commitSha) {
    return [`| Previous commit | \`${previousCommit}\` (same commit, no changes) |`]
  }
  const repository = repositoryUrl.replace(/\/+$/, '')
  return [
    `| Previous commit | \`${previousCommit}\` |`,
    repository === ''
      ? `| Changes | \`${previousCommit.slice(0, 12)}...${commitSha.slice(0, 12)}\` |`
      : `| Changes | ${repository}/compare/${previousCommit}...${commitSha} |`,
  ]
}

/**
 * Deploys the stack and Web app, then checks the deployed commit.
 *
 * @param context - Workflow run values.
 * @param dependencies - Side effects.
 * @param redactor - Hides values in command output.
 * @param timing - Health check timing.
 * @returns The canonical Web URL.
 * @throws GitHubDeployError when a step fails.
 */
async function deploy(
  context: GitHubDeployContext,
  dependencies: GitHubDeployDependencies,
  redactor: OutputRedactor,
  timing: GitHubDeployTiming,
): Promise<string> {
  const head = await dependencies.run(['git', 'rev-parse', 'HEAD'])
  if (head.exitCode !== 0 || head.stdout.trim() !== context.commitSha) {
    throw new GitHubDeployError(`The checkout is not ${context.commitSha}.`)
  }
  // A re-run of an old workflow run keeps its old GITHUB_SHA; never let it roll production back.
  const mainTip = await dependencies.run(['git', 'ls-remote', '--exit-code', 'origin', 'refs/heads/main'])
  const mainSha = mainTip.stdout.trim().split(/\s+/)[0] ?? ''
  if (mainTip.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(mainSha)) {
    throw new GitHubDeployError('Could not read the current main commit from origin.')
  }
  if (mainSha !== context.commitSha) {
    throw new GitHubDeployError(
      `${context.commitSha} is no longer the tip of main (${mainSha}). Deploy the latest run instead; ` +
        'to roll back, revert on main.',
    )
  }
  const revision = buildRuntimeConfigurationRevision(context.runId, context.runAttempt)
  // Synthesis, bundling, and uploads fail outside CloudFormation, where only this log shows the cause.
  // They run before any value is read, so their output is printed as it is. --no-lookups keeps the
  // synthesis from reading the account. publish-assets is an opt-in ("unstable") command of the CLI.
  const assembly = join(dependencies.workDirectory, 'assembly')
  await runStreaming(dependencies, 'unfiltered', [
    'bun', 'run', '--silent', 'cdk', 'publish-assets', context.stackName,
    '--unstable', 'publish-assets', '--ci', '--no-lookups', '--output', assembly,
  ], 'cdk publish-assets', 'cdk')
  /**
   * Hides one address in this script's output and in the rest of the job log, from the moment it is read.
   *
   * The budget is not masked: hiding a number as short as `50` everywhere would reveal it, so nothing
   * prints it instead.
   *
   * @param address - Address to hide; an empty or missing one is ignored.
   */
  const hideAddress = (address: string | undefined): void => {
    if (!address) return
    redactor.addAddress(address)
    dependencies.mask(address)
  }
  const configuration = await readDeployConfiguration(dependencies, context.region)
  hideAddress(configuration.initialOwnerEmail)
  for (const { stackParameter, email } of OPERATOR_SETTINGS) {
    if (email) hideAddress(configuration.operatorSettings.get(stackParameter))
  }
  const before = await readStack(dependencies, context.region, context.stackName)
  for (const name of ADDRESS_PARAMETERS) hideAddress(before?.parameters.get(name))
  if (before?.status === 'ROLLBACK_COMPLETE') {
    dependencies.log(
      `${context.stackName} is ROLLBACK_COMPLETE after a failed first create. cdk deploy deletes it and creates it again; ` +
        'the stored secrets are kept and reused.',
    )
  }
  const previousCommit = await readRunningCommit(dependencies, before?.outputs.get('WebUrl'))
  const secrets = await ensureDeploySecrets(dependencies, context.region, before !== undefined)
  const apiAllowedOrigins = configuration.apiAllowedOrigins || (before?.outputs.get('WebUrl')?.replace(/\/+$/, '') ?? '')
  const aiExternalProviders = resolveAiExternalProviders(configuration.aiExternalProviders, before?.status)
  const parameters = buildStackParameters(
    configuration,
    secrets,
    context.commitSha,
    revision,
    apiAllowedOrigins,
    aiExternalProviders,
  )
  const aiExternalProvidersAction = aiExternalProviders === undefined
    ? 'not passed (keeps the current value)'
    : aiExternalProviders || 'disabled (empty)'
  dependencies.log(
    `Deploying ${context.commitSha} to ${context.stackName} in ${context.region} ` +
      `(${before === undefined ? 'new stack' : before.status}, revision ${revision}).`,
  )
  // Logged before cdk deploy: the summary is written only when every later step succeeds.
  dependencies.log(`AiExternalProviders: ${aiExternalProvidersAction}.`)
  const operatorSettings = describeOperatorSettings(configuration.operatorSettings, before)
  for (const [name, action] of operatorSettings.actions) dependencies.log(`${name}: ${action}.`)
  const unsetNotice = operatorSettings.unset.length === 0
    ? ''
    : `Not set by the operator: ${operatorSettings.unset.join(', ')}. The GA verification (#636) stays incomplete until they are set.`
  if (unsetNotice) dependencies.log(unsetNotice)
  const outputsFile = join(dependencies.workDirectory, 'cdk-outputs.json')
  // The assembly was built from this checkout above, and its assets are already published.
  // Without --silent, bun prints the command line with every parameter value.
  dependencies.log('cdk deploy: only resource events and failure reports are shown, because this log is public (see cdk/README.md).')
  const deployOutput = createDeployOutput(context.stackName, redactor.redactAddresses)
  const deployed = await dependencies.run([
    'bun', 'run', '--silent', 'cdk', 'deploy', context.stackName, '--app', assembly,
    '--ci', '--require-approval', 'never', '--progress', 'events',
    '--outputs-file', outputsFile,
    ...parameters.flatMap((parameter) => ['--parameters', parameter]),
  ], { filters: deployOutput, cwd: 'cdk' })
  if (deployed.exitCode !== 0) {
    throw new GitHubDeployError(`cdk deploy failed with exit code ${deployed.exitCode}. ${deployOutput.describeFailure()}`)
  }
  // Only the size and digest are logged: the outputs name resources but stay in the runner.
  const outputs = await dependencies.readText(outputsFile)
  const digest = new Bun.CryptoHasher('sha256').update(outputs).digest('hex')

  await runStreaming(dependencies, redactor.filters, ['bash', 'scripts/deploy-web.sh'], 'scripts/deploy-web.sh')

  const after = await readStack(dependencies, context.region, context.stackName)
  const webUrl = after?.outputs.get('WebUrl')
  if (webUrl === undefined) throw new GitHubDeployError(`Stack ${context.stackName} has no WebUrl output.`)
  await waitForHealthyCommit(dependencies, webUrl, context.commitSha, timing)

  await dependencies.summary([
    '### Deployed',
    '',
    '| | |',
    '| --- | --- |',
    `| Commit | \`${context.commitSha}\` |`,
    ...describeDeployedChanges(previousCommit, context.commitSha, context.repositoryUrl ?? ''),
    `| Stack | \`${context.stackName}\` (${context.region}, ${after?.status ?? 'unknown'}) |`,
    `| ApiRuntimeConfigurationRevision | \`${revision}\` |`,
    `| CDK outputs SHA-256 | \`${digest}\` |`,
    `| WorkspaceDirectoryId | \`${configuration.workspaceDirectoryId}\` |`,
    '| InitialOwnerEmail | set (value hidden) |',
    `| Alarm topics | \`${configuration.alarmPrimaryTopicName}\`, \`${configuration.alarmSecondaryTopicName}\` |`,
    `| ApiAllowedOrigins | ${apiAllowedOrigins ? `\`${apiAllowedOrigins}\`` : 'stack default'} |`,
    `| AiExternalProviders | ${aiExternalProvidersAction} |`,
    ...[...operatorSettings.actions].map(([name, action]) => `| ${name} | ${action} |`),
    `| Web | ${webUrl} |`,
    '',
    ...(unsetNotice ? [unsetNotice, ''] : []),
    before === undefined
      ? 'First deploy: runtime control is `disabled`, so sign-in also returns 503. Run the workflow with `runtime-control-enable` before the owner signs in.'
      : '',
    '',
  ].join('\n'))
  return webUrl
}

/**
 * Runs the selected operation.
 *
 * @param operation - Operation to run.
 * @param context - Workflow run values.
 * @param dependencies - Side effects.
 * @param timing - Health check timing.
 * @returns The canonical Web URL after `deploy`, otherwise `undefined`.
 * @throws GitHubDeployError when the operation fails.
 */
export async function runGitHubDeploy(
  operation: GitHubDeployOperation,
  context: GitHubDeployContext,
  dependencies: GitHubDeployDependencies,
  timing: GitHubDeployTiming = { healthPollMilliseconds: 10_000, healthAttempts: 30 },
): Promise<string | undefined> {
  const redactor = createOutputRedactor()
  try {
    return await runOperation(operation, context, {
      ...dependencies,
      run: async (command, options) => {
        try {
          return await dependencies.run(command, options)
        } catch (error) {
          // The error can repeat the arguments, so only its code is kept.
          const code = /^[A-Z][A-Z0-9_]{1,31}$/.exec(stringProperty(error, 'code') ?? '')?.[0] ?? 'unknown error'
          throw new GitHubDeployError(`${command[0]} could not run: ${code}.`)
        }
      },
      log: (line) => dependencies.log(redactor.redactAddresses(line)),
      summary: (markdown) => dependencies.summary(redactor.redactAddresses(markdown)),
    }, redactor, timing)
  } catch (error) {
    if (error instanceof GitHubDeployError) throw new GitHubDeployError(redactor.redactAddresses(error.message))
    // The message can repeat a value, so only the kind of the error and its place in the code are kept.
    const frames = error instanceof Error ? (error.stack ?? '').split('\n').filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line)) : []
    throw new GitHubDeployError([`Unexpected error: ${error instanceof Error ? error.constructor.name : typeof error}`, ...frames].join('\n'))
  }
}

/**
 * Runs the selected operation with side effects that already hide values.
 *
 * @param operation - Operation to run.
 * @param context - Workflow run values.
 * @param dependencies - Side effects.
 * @param redactor - Hides values in command output.
 * @param timing - Health check timing.
 * @returns The canonical Web URL after `deploy`, otherwise `undefined`.
 * @throws GitHubDeployError when the operation fails.
 */
async function runOperation(
  operation: GitHubDeployOperation,
  context: GitHubDeployContext,
  dependencies: GitHubDeployDependencies,
  redactor: OutputRedactor,
  timing: GitHubDeployTiming,
): Promise<string | undefined> {
  if (!context.region) throw new GitHubDeployError('AWS_REGION is required.')
  if (!/^[0-9a-f]{40}$/.test(context.commitSha)) throw new GitHubDeployError('GITHUB_SHA must be a full commit SHA.')
  switch (operation) {
    case 'deploy':
      return deploy(context, dependencies, redactor, timing)
    case 'runtime-control-enable':
      await runStreaming(dependencies, redactor.filters, ['bun', 'scripts/runtime-control.ts', 'enable'], 'scripts/runtime-control.ts')
      return undefined
    case 'runtime-control-disable':
      await runStreaming(dependencies, redactor.filters, ['bun', 'scripts/runtime-control.ts', 'disable'], 'scripts/runtime-control.ts')
      return undefined
    case 'runtime-control-disable-all-at-once':
      // Emergency stop decided by the incident commander: AppConfig.AllAtOnce instead of the canary.
      await runStreaming(
        dependencies,
        redactor.filters,
        ['bun', 'scripts/runtime-control.ts', 'disable', '--all-at-once'],
        'scripts/runtime-control.ts',
      )
      return undefined
    case 'web-rollback':
      if (!/^[0-9a-f]{40}$/.test(context.webReleaseCommit)) {
        throw new GitHubDeployError('web-rollback needs web_release_commit, a full 40-character commit SHA.')
      }
      await runStreaming(dependencies, redactor.filters, ['bash', 'scripts/rollback-web.sh', context.webReleaseCommit], 'scripts/rollback-web.sh')
      return undefined
  }
}

/**
 * Runs a command from the repository root without a shell.
 *
 * @param command - Program and arguments.
 * @param options - Working directory and output handling.
 * @returns Exit code and captured output.
 */
async function runCommand(command: readonly string[], options: CommandOptions = {}): Promise<CommandResult> {
  const repositoryRoot = join(import.meta.dir, '..')
  const cwd = options.cwd === undefined ? repositoryRoot : join(repositoryRoot, options.cwd)
  const { filters } = options
  if (filters === 'unfiltered') {
    // The command writes to the log itself, so nothing is lost when this process is stopped.
    const child = Bun.spawn([...command], { cwd, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' })
    return { exitCode: await child.exited, stdout: '', stderr: '' }
  }
  const child = Bun.spawn([...command], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (filters) {
    const [exitCode] = await Promise.all([
      child.exited,
      streamLines(child.stdout, process.stdout, filters.output),
      streamLines(child.stderr, process.stderr, filters.error),
    ])
    return { exitCode, stdout: '', stderr: '' }
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { exitCode, stdout, stderr }
}

/**
 * Prints lines and waits for the write, because `process.exit` drops output that is still queued.
 *
 * @param target - Stream of this process.
 * @param lines - Lines without their line breaks.
 */
async function printLines(target: NodeJS.WriteStream, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return
  await new Promise<void>((resolve, reject) => {
    target.write(`${lines.join('\n')}\n`, (error) => (error ? reject(error) : resolve()))
  })
}

/**
 * Copies output line by line as it arrives, so a value split over two chunks is still recognized.
 *
 * @param source - Output of a command.
 * @param target - Stream of this process.
 * @param filter - Rewrites or leaves out each line before it is printed.
 */
async function streamLines(
  source: ReadableStream<Uint8Array>,
  target: NodeJS.WriteStream,
  filter: LineFilter,
): Promise<void> {
  /**
   * Filters complete lines and prints what is left of them.
   *
   * @param lines - Lines without their line breaks.
   * @returns A promise that resolves when the lines are written.
   */
  const print = (lines: readonly string[]): Promise<void> =>
    printLines(target, lines.map((line) => filter(line)).filter((line) => line !== undefined))
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of source) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
    // One character more than the limit is enough to know that the line is too long.
    pending = (lines.pop() ?? '').slice(0, MAX_LINE_LENGTH + 1)
    await print(lines)
  }
  pending += decoder.decode()
  if (pending) await print([pending])
}

/**
 * Requests a URL without caching and parses a 200 JSON response.
 *
 * @param url - URL to request.
 * @returns The body, or `undefined` when the request failed.
 */
async function requestJson(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    if (response.status !== 200) {
      await response.body?.cancel()
      return undefined
    }
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * Entry point for `bun run deploy:github`.
 *
 * @returns The process exit code.
 */
async function main(): Promise<number> {
  const workDirectory = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), 'mukuroji-deploy-'))
  const inActions = process.env.GITHUB_ACTIONS === 'true'
  try {
    const operation = parseGitHubDeployOperation(process.argv.slice(2))
    const webUrl = await runGitHubDeploy(operation, {
      region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? '',
      stackName: process.env.MUKUROJI_STACK_NAME ?? 'Mukuroji',
      commitSha: process.env.GITHUB_SHA ?? '',
      runId: process.env.GITHUB_RUN_ID ?? '',
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? '',
      webReleaseCommit: process.env.WEB_RELEASE_COMMIT?.trim() ?? '',
      repositoryUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
        ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`
        : '',
    }, {
      run: runCommand,
      generateSecret: () => randomBytes(32).toString('hex'),
      mask: (value) => {
        if (inActions) console.log(buildMaskCommand(value))
      },
      fetchJson: requestJson,
      readText: (path) => readFile(path, 'utf8'),
      workDirectory,
      sleep: (milliseconds) => Bun.sleep(milliseconds),
      log: (line) => console.log(line),
      summary: async (markdown) => {
        const path = process.env.GITHUB_STEP_SUMMARY
        if (path) await appendFile(path, markdown)
      },
    })
    const outputPath = process.env.GITHUB_OUTPUT
    if (webUrl !== undefined && outputPath) await appendFile(outputPath, `web_url=${webUrl}\n`)
    return 0
  } catch (error) {
    if (error instanceof GitHubDeployError) {
      console.error(error.message)
      return 1
    }
    throw error
  } finally {
    await rm(workDirectory, { force: true, recursive: true })
  }
}

if (import.meta.main) process.exit(await main())
