import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildMaskCommand,
  buildRuntimeConfigurationRevision,
  buildStackParameters,
  createOutputRedactor,
  DEPLOY_SECRETS_PATH,
  describeDeployedChanges,
  ensureDeploySecrets,
  GitHubDeployError,
  parseGitHubDeployOperation,
  readDeployConfiguration,
  resolveAiExternalProviders,
  runGitHubDeploy,
  type CommandOptions,
  type CommandResult,
  type GitHubDeployContext,
  type GitHubDeployDependencies,
} from './github-deploy'

const commitSha = '0123456789abcdef0123456789abcdef01234567'

const context: GitHubDeployContext = {
  region: 'ap-northeast-1',
  stackName: 'Mukuroji',
  commitSha,
  runId: '12345678901',
  runAttempt: '2',
  webReleaseCommit: '',
}

const config = [
  { Name: '/mukuroji/deploy/config/initial-owner-email', Value: 'owner@example.com' },
  { Name: '/mukuroji/deploy/config/workspace-directory-id', Value: 'workspace#production' },
  { Name: '/mukuroji/deploy/config/alarm-primary-topic-name', Value: 'mukuroji-alarms-primary' },
  { Name: '/mukuroji/deploy/config/alarm-secondary-topic-name', Value: 'mukuroji-alarms-secondary' },
]

/**
 * Options for the fake account used by {@link fakeDependencies}.
 */
interface FakeOptions {
  /** Whether the stack exists before the deploy. */
  readonly stackExists?: boolean
  /** Status of the existing stack before the deploy. */
  readonly stackStatus?: string
  /** Parameter values of the existing stack. */
  readonly stackParameters?: Readonly<Record<string, string>>
  /** Secrets already stored, by SSM name. */
  readonly storedSecrets?: ReadonlyMap<string, string>
  /** Config parameters in SSM. */
  readonly config?: readonly { Name: string; Value: string }[]
  /** `applicationCommitSha` values returned by successive health checks after the Web upload. */
  readonly healthCommits?: readonly (string | undefined)[]
  /** `applicationCommitSha` the running stack reports before the deploy; a throw when `'unreachable'`. */
  readonly previousCommit?: string | 'unreachable'
  /** Exit code of `cdk deploy`. */
  readonly cdkExitCode?: number
  /** Commit at the tip of main on origin. */
  readonly mainSha?: string
}

/**
 * Fake side effects with what they recorded.
 */
interface Fake {
  /** Dependencies to pass to the script. */
  readonly dependencies: GitHubDeployDependencies
  /** Every command, with its options. */
  readonly calls: { command: readonly string[]; options?: CommandOptions }[]
  /** Values passed to `mask`. */
  readonly masked: string[]
  /** Values already masked when `cdk deploy` started. */
  readonly maskedBeforeDeploy: string[]
  /** Secrets in the fake SSM store, by name. */
  readonly secrets: Map<string, string>
  /** Text added to the job summary. */
  readonly summaries: string[]
  /** Lines printed to the job log. */
  readonly logs: string[]
}

/**
 * Builds side effects that answer like an AWS account with the deploy access stack.
 *
 * @param options - Responses to vary per test.
 * @returns The dependencies and what they recorded.
 */
function fakeDependencies(options: FakeOptions = {}): Fake {
  const calls: Fake['calls'] = []
  const masked: string[] = []
  const maskedBeforeDeploy: string[] = []
  const summaries: string[] = []
  const logs: string[] = []
  const secrets = new Map(options.storedSecrets ?? [])
  let stackExists = options.stackExists ?? false
  let stackStatus = options.stackStatus ?? 'UPDATE_COMPLETE'
  let generated = 0
  const healthCommits = [...(options.healthCommits ?? [commitSha])]
  let webUploaded = false
  /**
   * Builds a successful command result.
   *
   * @param stdout - Standard output to return.
   * @returns A result with exit code 0.
   */
  const ok = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: '' })

  /**
   * Records a command and answers it like the fake account; `put-parameter` stores a new secret
   * and `cdk deploy` makes the stack exist.
   *
   * @param command - Program and arguments.
   * @param commandOptions - Working directory and output handling.
   * @returns The fake result.
   */
  const run = async (command: readonly string[], commandOptions?: CommandOptions): Promise<CommandResult> => {
    calls.push({ command, ...(commandOptions === undefined ? {} : { options: commandOptions }) })
    const joined = command.join(' ')
    if (joined === 'bash scripts/deploy-web.sh') webUploaded = true
    if (joined === 'git rev-parse HEAD') return ok(`${commitSha}\n`)
    if (joined.startsWith('git ls-remote')) return ok(`${options.mainSha ?? commitSha}\trefs/heads/main\n`)
    if (joined.startsWith('aws ssm get-parameters-by-path')) {
      return ok(JSON.stringify({ Parameters: options.config ?? config }))
    }
    if (joined.startsWith('aws ssm get-parameters ')) {
      const names = command.slice(command.indexOf('--names') + 1)
      return ok(JSON.stringify({
        Parameters: names.filter((name) => secrets.has(name)).map((name) => ({ Name: name, Value: secrets.get(name) })),
        InvalidParameters: names.filter((name) => !secrets.has(name)),
      }))
    }
    if (joined.startsWith('aws ssm put-parameter')) {
      const name = command[command.indexOf('--name') + 1] ?? ''
      if (secrets.has(name)) return { exitCode: 254, stdout: '', stderr: 'An error occurred (ParameterAlreadyExists)' }
      secrets.set(name, command[command.indexOf('--value') + 1] ?? '')
      return ok('{}')
    }
    if (joined.startsWith('aws cloudformation describe-stacks')) {
      if (!stackExists) {
        return { exitCode: 254, stdout: '', stderr: 'An error occurred (ValidationError): Stack with id Mukuroji does not exist' }
      }
      return ok(JSON.stringify({
        Stacks: [{ StackStatus: stackStatus, Parameters: Object.entries(options.stackParameters ?? {}).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })), Outputs: [{ OutputKey: 'WebUrl', OutputValue: 'https://d111.cloudfront.net/' }] }],
      }))
    }
    if (command[0] === 'bun' && command.includes('deploy')) {
      maskedBeforeDeploy.push(...masked)
      stackExists = true
      stackStatus = 'UPDATE_COMPLETE'
      return { exitCode: options.cdkExitCode ?? 0, stdout: '', stderr: '' }
    }
    return ok('')
  }

  return {
    calls,
    masked,
    maskedBeforeDeploy,
    secrets,
    summaries,
    logs,
    dependencies: {
      run,
      generateSecret: () => {
        generated += 1
        return generated.toString(16).padStart(64, 'a')
      },
      mask: (value) => masked.push(value),
      fetchJson: async () => {
        if (webUploaded) return { ok: true, applicationCommitSha: healthCommits.shift() }
        if (options.previousCommit === 'unreachable') throw new Error('connect ECONNREFUSED')
        return { ok: true, applicationCommitSha: options.previousCommit }
      },
      readText: async () => '{"Mukuroji":{}}',
      workDirectory: '/tmp/work',
      sleep: async () => {},
      log: (line) => logs.push(line),
      summary: async (markdown) => {
        summaries.push(markdown)
      },
    },
  }
}

/**
 * Builds a stored secret set with valid values.
 *
 * @returns Secrets by SSM name.
 */
function storedSecrets(): Map<string, string> {
  return new Map([
    [`${DEPLOY_SECRETS_PATH}/workspace-audit-pseudonym-key`, 'b'.repeat(64)],
    [`${DEPLOY_SECRETS_PATH}/enterprise-identity-token-hash-secret`, 'c'.repeat(64)],
    [`${DEPLOY_SECRETS_PATH}/request-token-hash-secret`, 'd'.repeat(64)],
    [`${DEPLOY_SECRETS_PATH}/edge-origin-secret`, 'e'.repeat(64)],
  ])
}

/**
 * Adds an external AI setting to the stored deploy configuration.
 *
 * @param value - Value of `/mukuroji/deploy/config/ai-external-providers`.
 * @returns Config parameters in SSM.
 */
function withAiSetting(value: string): { Name: string; Value: string }[] {
  return [...config, { Name: '/mukuroji/deploy/config/ai-external-providers', Value: value }]
}

/**
 * Lists the `AiExternalProviders` arguments that a deploy passed to `cdk deploy`.
 *
 * @param fake - Fake that ran the deploy.
 * @returns The matching `Name=value` arguments.
 */
function aiExternalProvidersArguments(fake: Fake): string[] {
  const cdk = fake.calls.find((call) => call.command[0] === 'bun' && call.command.includes('deploy'))
  if (cdk === undefined) throw new Error('cdk deploy did not run')
  return cdk.command.filter((value, index) =>
    cdk.command[index - 1] === '--parameters' && value.startsWith('AiExternalProviders'))
}

const fastTiming = { healthPollMilliseconds: 1, healthAttempts: 3 }

describe('parseGitHubDeployOperation', () => {
  test('defaults to deploy and accepts each operation', () => {
    expect(parseGitHubDeployOperation([])).toBe('deploy')
    expect(parseGitHubDeployOperation(['web-rollback'])).toBe('web-rollback')
    expect(parseGitHubDeployOperation(['runtime-control-enable'])).toBe('runtime-control-enable')
  })

  test('rejects unknown and extra arguments', () => {
    expect(() => parseGitHubDeployOperation(['destroy'])).toThrow(GitHubDeployError)
    expect(() => parseGitHubDeployOperation(['deploy', 'extra'])).toThrow(GitHubDeployError)
  })
})

describe('buildMaskCommand', () => {
  test('escapes what the runner decodes, so the exact value is masked', () => {
    expect(buildMaskCommand('notify@example.com')).toBe('::add-mask::notify@example.com')
    expect(buildMaskCommand('a%25b@example.com')).toBe('::add-mask::a%2525b@example.com')
    expect(buildMaskCommand('a\r\nb')).toBe('::add-mask::a%0D%0Ab')
  })
})

describe('buildRuntimeConfigurationRevision', () => {
  test('is unique per run attempt and fits the stack pattern', () => {
    const revision = buildRuntimeConfigurationRevision('12345678901', '2')
    expect(revision).toBe('gh-12345678901-2')
    expect(revision).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/)
    expect(buildRuntimeConfigurationRevision('99999999999999999999', '999999').length).toBeLessThanOrEqual(32)
  })

  test('rejects values that are not run numbers', () => {
    expect(() => buildRuntimeConfigurationRevision('', '1')).toThrow(GitHubDeployError)
    expect(() => buildRuntimeConfigurationRevision('1', '0')).toThrow(GitHubDeployError)
    expect(() => buildRuntimeConfigurationRevision('1;rm', '1')).toThrow(GitHubDeployError)
  })
})

describe('readDeployConfiguration', () => {
  test('reads required and optional values', async () => {
    const fake = fakeDependencies({
      config: [...config, { Name: '/mukuroji/deploy/config/api-allowed-origins', Value: 'https://wbs.example.com' }],
    })
    expect(await readDeployConfiguration(fake.dependencies, 'ap-northeast-1')).toEqual({
      initialOwnerEmail: 'owner@example.com',
      workspaceDirectoryId: 'workspace#production',
      alarmPrimaryTopicName: 'mukuroji-alarms-primary',
      alarmSecondaryTopicName: 'mukuroji-alarms-secondary',
      apiAllowedOrigins: 'https://wbs.example.com',
      aiExternalProviders: undefined,
      operatorSettings: new Map(),
    })
  })

  test.each([
    ['disabled', ''],
    ['anthropic', 'anthropic'],
    ['openai', 'openai'],
    ['anthropic,openai', 'anthropic,openai'],
  ])('reads the external AI setting %s', async (setting, expected) => {
    const fake = fakeDependencies({ config: withAiSetting(setting) })
    const { aiExternalProviders } = await readDeployConfiguration(fake.dependencies, 'ap-northeast-1')
    expect(aiExternalProviders).toBe(expected)
  })

  test('rejects an unknown external AI setting instead of falling back to a default', async () => {
    const fake = fakeDependencies({ config: withAiSetting('openai,anthropic') })
    await expect(readDeployConfiguration(fake.dependencies, 'ap-northeast-1')).rejects.toThrow(
      'ai-external-providers must be one of: disabled | anthropic | openai | anthropic,openai',
    )
  })

  test('fails when the deploy access stack has not written a required value', async () => {
    const fake = fakeDependencies({ config: config.slice(1) })
    await expect(readDeployConfiguration(fake.dependencies, 'ap-northeast-1')).rejects.toThrow(
      '/mukuroji/deploy/config/initial-owner-email is missing',
    )
  })
})

describe('ensureDeploySecrets', () => {
  test('creates missing secrets before the stack exists, without overwriting, and masks them', async () => {
    const fake = fakeDependencies()
    const secrets = await ensureDeploySecrets(fake.dependencies, 'ap-northeast-1', false)
    expect([...secrets.keys()]).toEqual([
      'WorkspaceAuditPseudonymKey',
      'EnterpriseIdentityTokenHashSecret',
      'RequestTokenHashSecret',
      'EdgeOriginSecret',
    ])
    const puts = fake.calls.filter((call) => call.command.join(' ').startsWith('aws ssm put-parameter'))
    expect(puts).toHaveLength(4)
    for (const put of puts) {
      expect(put.command).toContain('--no-overwrite')
      expect(put.command).not.toContain('--overwrite')
      expect(put.command).toContain('SecureString')
    }
    for (const value of secrets.values()) expect(fake.masked).toContain(value)
  })

  test('keeps a secret that another run stored first', async () => {
    const stored = storedSecrets()
    stored.delete(`${DEPLOY_SECRETS_PATH}/edge-origin-secret`)
    const fake = fakeDependencies({ storedSecrets: stored })
    const realRun = fake.dependencies.run
    const racing: GitHubDeployDependencies = {
      ...fake.dependencies,
      run: async (command, options) => {
        if (command.join(' ').startsWith('aws ssm put-parameter')) {
          fake.secrets.set(`${DEPLOY_SECRETS_PATH}/edge-origin-secret`, 'f'.repeat(64))
        }
        return realRun(command, options)
      },
    }
    const secrets = await ensureDeploySecrets(racing, 'ap-northeast-1', false)
    expect(secrets.get('EdgeOriginSecret')).toBe('f'.repeat(64))
  })

  test('refuses to generate a secret once the stack exists', async () => {
    const stored = storedSecrets()
    stored.delete(`${DEPLOY_SECRETS_PATH}/workspace-audit-pseudonym-key`)
    const fake = fakeDependencies({ storedSecrets: stored })
    await expect(ensureDeploySecrets(fake.dependencies, 'ap-northeast-1', true)).rejects.toThrow(
      'workspace-audit-pseudonym-key missing while the stack exists',
    )
    expect(fake.calls.some((call) => call.command.includes('put-parameter'))).toBe(false)
  })

  test('rejects a stored value the stack would refuse', async () => {
    const stored = storedSecrets()
    stored.set(`${DEPLOY_SECRETS_PATH}/workspace-audit-pseudonym-key`, 'NOT-HEX')
    const fake = fakeDependencies({ storedSecrets: stored })
    await expect(ensureDeploySecrets(fake.dependencies, 'ap-northeast-1', true)).rejects.toThrow('does not match')
  })
})

describe('buildStackParameters', () => {
  test('uses the owner email as username and leaves origins out when empty', () => {
    const parameters = buildStackParameters(
      {
        initialOwnerEmail: 'owner@example.com',
        workspaceDirectoryId: 'workspace#production',
        alarmPrimaryTopicName: 'p',
        alarmSecondaryTopicName: 's',
        apiAllowedOrigins: '',
        aiExternalProviders: undefined,
        operatorSettings: new Map(),
      },
      new Map([['EdgeOriginSecret', 'x'.repeat(64)]]),
      commitSha,
      'gh-1-1',
      '',
      undefined,
    )
    expect(parameters).toContain('InitialOwnerUsername=owner@example.com')
    expect(parameters).toContain(`ApplicationCommitSha=${commitSha}`)
    expect(parameters).toContain('ApiRuntimeConfigurationRevision=gh-1-1')
    expect(parameters).toContain(`EdgeOriginSecret=${'x'.repeat(64)}`)
    expect(parameters.some((parameter) => parameter.startsWith('ApiAllowedOrigins='))).toBe(false)
  })
})

describe('runGitHubDeploy', () => {
  test('first deploy creates secrets, deploys, publishes the Web app, and checks the commit', async () => {
    const fake = fakeDependencies({ healthCommits: [undefined, commitSha] })
    const webUrl = await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
    expect(webUrl).toBe('https://d111.cloudfront.net/')

    const cdk = fake.calls.find((call) => call.command[0] === 'bun' && call.command.includes('deploy'))
    expect(cdk?.options).toEqual({ createLineFilter: expect.any(Function), cwd: 'cdk', errorAfterOutput: true })
    expect(cdk?.command.slice(0, 6)).toEqual(['bun', 'run', '--silent', 'cdk', 'deploy', 'Mukuroji'])
    expect(cdk?.command).toContain('--require-approval')
    expect(cdk?.command).toContain('ApiRuntimeConfigurationRevision=gh-12345678901-2')
    expect(cdk?.command.some((value) => value.startsWith('ApiAllowedOrigins='))).toBe(false)

    const order = fake.calls.map((call) => call.command.slice(0, 3).join(' '))
    expect(order.indexOf('bash scripts/deploy-web.sh')).toBeGreaterThan(order.indexOf('bun run cdk'))
    expect(fake.summaries.join('')).toContain('runtime-control-enable')
  })

  test('later deploys pass the WebUrl origin and never create secrets', async () => {
    const fake = fakeDependencies({ stackExists: true, storedSecrets: storedSecrets() })
    await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
    const cdk = fake.calls.find((call) => call.command[0] === 'bun' && call.command.includes('deploy'))
    expect(cdk?.command).toContain('ApiAllowedOrigins=https://d111.cloudfront.net')
    expect(fake.calls.some((call) => call.command.includes('put-parameter'))).toBe(false)
  })

  describe('external AI providers', () => {
    test('first deploy without a setting passes an explicit empty value', async () => {
      const fake = fakeDependencies()
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(aiExternalProvidersArguments(fake)).toEqual(['AiExternalProviders='])
      expect(fake.summaries.join('')).toContain('| AiExternalProviders | disabled (empty) |')
    })

    test.each([
      'ROLLBACK_IN_PROGRESS', 'ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'REVIEW_IN_PROGRESS', 'DELETE_IN_PROGRESS',
    ])(
      'a deploy that CDK can handle as a create after %s is still a first deploy',
      async (stackStatus) => {
        const fake = fakeDependencies({ stackExists: true, stackStatus, storedSecrets: storedSecrets() })
        await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
        expect(aiExternalProvidersArguments(fake)).toEqual(['AiExternalProviders='])
      },
    )

    test('stops while the stack is still being created, unless a setting decides the value', async () => {
      const options = { stackExists: true, stackStatus: 'CREATE_IN_PROGRESS', storedSecrets: storedSecrets() }
      const unset = fakeDependencies(options)
      await expect(runGitHubDeploy('deploy', context, unset.dependencies, fastTiming)).rejects.toThrow(
        'still CREATE_IN_PROGRESS',
      )
      expect(unset.calls.some((call) => call.command[0] === 'bun')).toBe(false)

      const set = fakeDependencies({ ...options, config: withAiSetting('disabled') })
      await runGitHubDeploy('deploy', context, set.dependencies, fastTiming)
      expect(aiExternalProvidersArguments(set)).toEqual(['AiExternalProviders='])
    })

    test('an update without a setting leaves the parameter out so the stack keeps its value', async () => {
      const fake = fakeDependencies({ stackExists: true, storedSecrets: storedSecrets() })
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(aiExternalProvidersArguments(fake)).toEqual([])
      expect(fake.summaries.join('')).toContain('| AiExternalProviders | not passed (keeps the current value) |')
    })

    test('logs the decision even when cdk deploy fails before the summary', async () => {
      const fake = fakeDependencies({ cdkExitCode: 1 })
      await expect(runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)).rejects.toThrow('cdk deploy failed')
      expect(fake.logs).toContain('AiExternalProviders: disabled (empty).')
    })

    test.each([
      ['first deploy', false, 'anthropic,openai', 'anthropic,openai'],
      ['first deploy', false, 'disabled', ''],
      ['update', true, 'anthropic', 'anthropic'],
      ['update', true, 'disabled', ''],
    ])('%s (stack exists: %p) follows the explicit setting %s', async (_name, stackExists, setting, expected) => {
      const fake = fakeDependencies({ stackExists, storedSecrets: storedSecrets(), config: withAiSetting(setting) })
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(aiExternalProvidersArguments(fake)).toEqual([`AiExternalProviders=${expected}`])
    })

    test('a stack that was created once is an update even after a failed update', () => {
      for (const status of ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_FAILED']) {
        expect(resolveAiExternalProviders(undefined, status)).toBeUndefined()
      }
    })
  })

  describe('email senders and the monthly budget', () => {
    const names = ['NotificationEmailSender', 'CognitoEmailSender', 'MonthlyCostBudgetUsd']
    const explicit = [
      ...config,
      { Name: '/mukuroji/deploy/config/notification-email-sender', Value: 'notify@example.com' },
      { Name: '/mukuroji/deploy/config/cognito-email-sender', Value: 'invite@example.com' },
      { Name: '/mukuroji/deploy/config/monthly-cost-budget-usd', Value: '45.50' },
    ]

    /**
     * Lists the operator settings that a deploy passed to `cdk deploy`.
     *
     * @param fake - Fake that ran the deploy.
     * @returns The matching `Name=value` arguments.
     */
    const passed = (fake: Fake): string[] => {
      const cdk = fake.calls.find((call) => call.command[0] === 'bun' && call.command.includes('deploy'))
      if (cdk === undefined) throw new Error('cdk deploy did not run')
      return cdk.command.filter((value) => names.some((name) => value.startsWith(`${name}=`)))
    }

    test.each([
      ['no stack', {}],
      ['a rolled back create', { stackExists: true, stackStatus: 'ROLLBACK_COMPLETE', stackParameters: { NotificationEmailSender: 'old@example.com' } }],
    ])('first deploy without settings passes nothing and reports each sender as not set (%s)', async (_name, options) => {
      const fake = fakeDependencies({ ...options, storedSecrets: storedSecrets() })
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(passed(fake)).toEqual([])
      for (const name of ['NotificationEmailSender', 'CognitoEmailSender']) {
        expect(fake.logs).toContain(`${name}: NOT SET (stack default).`)
        expect(fake.summaries.join('')).toContain(`| ${name} | NOT SET (stack default) |`)
      }
      expect(fake.logs).toContain('MonthlyCostBudgetUsd: hidden (check it in AWS, see cdk/README.md).')
      expect(fake.summaries.join('')).toContain('Not set by the operator: NotificationEmailSender, CognitoEmailSender.')
    })

    test.each([['first deploy', false], ['update', true]])('%s passes explicit settings and hides addresses', async (_name, stackExists) => {
      const stackParameters = stackExists
        ? { NotificationEmailSender: 'old-notify@example.com', CognitoEmailSender: 'old-invite@example.com' }
        : undefined
      const fake = fakeDependencies({ stackExists, stackParameters, storedSecrets: storedSecrets(), config: explicit })
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(passed(fake)).toEqual([
        'NotificationEmailSender=notify@example.com',
        'CognitoEmailSender=invite@example.com',
        'MonthlyCostBudgetUsd=45.50',
      ])
      expect(fake.maskedBeforeDeploy).toEqual(expect.arrayContaining([
        'notify@example.com', 'invite@example.com', ...Object.values(stackParameters ?? {}),
      ]))
      const reported = [...fake.logs, ...fake.summaries].join('\n')
      expect(reported).not.toMatch(/notify@|invite@/)
      for (const name of ['InitialOwnerEmail', 'NotificationEmailSender', 'CognitoEmailSender']) {
        expect(reported).toContain(`| ${name} | set (value hidden) |`)
      }
      expect(reported).toContain('| MonthlyCostBudgetUsd | hidden (check it in AWS, see cdk/README.md) |')
      expect(reported).not.toContain('45.5')
      expect(reported).not.toContain('owner@example.com')
      expect(reported).not.toContain('Not set by the operator')
    })

    test('update without settings passes nothing, so the stack keeps its values', async () => {
      const fake = fakeDependencies({
        stackExists: true,
        storedSecrets: storedSecrets(),
        stackParameters: { NotificationEmailSender: 'kept@example.com', CognitoEmailSender: '', MonthlyCostBudgetUsd: '20' },
      })
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(passed(fake)).toEqual([])
      const summary = fake.summaries.join('')
      expect(summary).toContain('| NotificationEmailSender | not passed (keeps the current value) |')
      expect(summary).toContain('| CognitoEmailSender | NOT SET (keeps the current value) |')
      expect(summary).toContain('| MonthlyCostBudgetUsd | hidden (check it in AWS, see cdk/README.md) |')
      expect(summary).toContain('Not set by the operator: CognitoEmailSender.')
      expect([...fake.logs, summary].join('\n')).not.toContain('kept@example.com')
      expect(fake.maskedBeforeDeploy).toContain('kept@example.com')
      expect(fake.maskedBeforeDeploy).toContain('owner@example.com')
      expect(fake.maskedBeforeDeploy).not.toContain('20')
      expect(fake.maskedBeforeDeploy).not.toContain('')
    })

    test('disabled clears a sender and still counts as not set', async () => {
      const fake = fakeDependencies({
        stackExists: true,
        storedSecrets: storedSecrets(),
        stackParameters: { NotificationEmailSender: 'old@example.com' },
        config: explicit.map((entry) => (entry.Name.endsWith('notification-email-sender') ? { ...entry, Value: 'disabled' } : entry)),
      })
      await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
      expect(passed(fake)).toContain('NotificationEmailSender=')
      expect(fake.maskedBeforeDeploy).toContain('old@example.com')
      expect(fake.summaries.join('')).toContain('Not set by the operator: NotificationEmailSender.')
    })

    test.each([
      ['initial-owner-email', 'private-owner'],
      ['initial-owner-email', 'Private-Owner@example.com'],
      ['notification-email-sender', 'private-address'],
      ['notification-email-sender', 'a@example.com,b@example.com'],
      ['cognito-email-sender', `${'a'.repeat(250)}@example.com`],
      ['cognito-email-sender', ' '],
      ['monthly-cost-budget-usd', '0'],
      ['monthly-cost-budget-usd', '100001'],
      ['monthly-cost-budget-usd', '100000.01'],
      ['monthly-cost-budget-usd', '20USD'],
      ['monthly-cost-budget-usd', 'disabled'],
    ])('stops before cdk deploy on an invalid %s without printing it', async (name, value) => {
      const fake = fakeDependencies({ config: [...config, { Name: `/mukuroji/deploy/config/${name}`, Value: value }] })
      const expected = name === 'initial-owner-email'
        ? 'a lowercase email address'
        : name === 'monthly-cost-budget-usd' ? 'a USD amount from 1 to 100000' : 'one email address or disabled'
      const message = await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming).then(
        () => 'deployed',
        (error: unknown) => (error instanceof GitHubDeployError ? error.message : 'unexpected error'),
      )
      expect(message).toBe(`/mukuroji/deploy/config/${name} must be ${expected}.`)
      expect([...fake.logs, ...fake.summaries]).toEqual([])
      expect(fake.calls.some((call) => call.command[0] === 'bun')).toBe(false)
    })
  })

  test('records the previous commit and the compare link of the deployed changes', async () => {
    const previous = 'f'.repeat(40)
    const fake = fakeDependencies({ stackExists: true, storedSecrets: storedSecrets(), previousCommit: previous })
    await runGitHubDeploy('deploy', { ...context, repositoryUrl: 'https://github.com/mnmn0/mukuroji' }, fake.dependencies, fastTiming)
    const summary = fake.summaries.join('')
    expect(summary).toContain(`| Previous commit | \`${previous}\` |`)
    expect(summary).toContain(`https://github.com/mnmn0/mukuroji/compare/${previous}...${commitSha}`)
  })

  test('deploys even when the running stack does not report its commit', async () => {
    const fake = fakeDependencies({ stackExists: true, storedSecrets: storedSecrets(), previousCommit: 'unreachable' })
    await runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)
    expect(fake.summaries.join('')).toContain('| Previous commit | unknown')
  })

  test('stops before the Web upload when cdk deploy fails', async () => {
    const fake = fakeDependencies({ stackExists: true, storedSecrets: storedSecrets(), cdkExitCode: 1 })
    await expect(runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)).rejects.toThrow('cdk deploy failed')
    expect(fake.calls.some((call) => call.command.includes('scripts/deploy-web.sh'))).toBe(false)
  })

  test('fails when /api/health keeps reporting another commit', async () => {
    const fake = fakeDependencies({
      stackExists: true,
      storedSecrets: storedSecrets(),
      healthCommits: ['f'.repeat(40), 'f'.repeat(40), 'f'.repeat(40)],
    })
    await expect(runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)).rejects.toThrow(
      `expected ${commitSha}`,
    )
  })

  test('refuses to deploy a commit that is no longer the tip of main, such as a re-run of an old run', async () => {
    const fake = fakeDependencies({ stackExists: true, storedSecrets: storedSecrets(), mainSha: 'b'.repeat(40) })
    await expect(runGitHubDeploy('deploy', context, fake.dependencies, fastTiming)).rejects.toThrow(
      'is no longer the tip of main',
    )
    expect(fake.calls.some((call) => call.command[0] === 'bun' || call.command[0] === 'aws')).toBe(false)
  })

  test('refuses a checkout that is not GITHUB_SHA', async () => {
    const fake = fakeDependencies()
    await expect(
      runGitHubDeploy('deploy', { ...context, commitSha: 'a'.repeat(40) }, fake.dependencies, fastTiming),
    ).rejects.toThrow('The checkout is not')
  })

  test('runs runtime control and Web rollback through the existing scripts', async () => {
    const fake = fakeDependencies()
    await runGitHubDeploy('runtime-control-enable', context, fake.dependencies, fastTiming)
    await runGitHubDeploy('runtime-control-disable', context, fake.dependencies, fastTiming)
    await runGitHubDeploy('runtime-control-disable-all-at-once', context, fake.dependencies, fastTiming)
    await runGitHubDeploy('web-rollback', { ...context, webReleaseCommit: 'a'.repeat(40) }, fake.dependencies, fastTiming)
    expect(fake.calls.map((call) => call.command.join(' '))).toEqual([
      'bun scripts/runtime-control.ts enable',
      'bun scripts/runtime-control.ts disable',
      'bun scripts/runtime-control.ts disable --all-at-once',
      `bash scripts/rollback-web.sh ${'a'.repeat(40)}`,
    ])
  })

  test('web rollback needs a full commit SHA', async () => {
    const fake = fakeDependencies()
    await expect(
      runGitHubDeploy('web-rollback', { ...context, webReleaseCommit: 'main' }, fake.dependencies, fastTiming),
    ).rejects.toThrow('full 40-character commit SHA')
    expect(fake.calls).toHaveLength(0)
  })
})

describe('describeDeployedChanges', () => {
  test('describes an unknown, an unchanged, and a changed previous commit', () => {
    const previous = 'f'.repeat(40)
    expect(describeDeployedChanges(undefined, commitSha, '')[0]).toContain('unknown')
    expect(describeDeployedChanges(commitSha, commitSha, '')).toEqual([
      `| Previous commit | \`${commitSha}\` (same commit, no changes) |`,
    ])
    expect(describeDeployedChanges(previous, commitSha, 'https://github.com/o/r/')).toEqual([
      `| Previous commit | \`${previous}\` |`,
      `| Changes | https://github.com/o/r/compare/${previous}...${commitSha} |`,
    ])
    expect(describeDeployedChanges(previous, commitSha, '')[1]).toBe('| Changes | `ffffffffffff...0123456789ab` |')
  })
})

describe('createOutputRedactor', () => {
  test('hides addresses in any case and encoding, but keeps package versions', () => {
    const redactor = createOutputRedactor()
    redactor.addAddress('owner+a@corp')
    expect(redactor.startCommand(false)()('x \u001b[31mOWNER+A@corp\u001b[39m owner%2Ba%40corp other@example.com aws-cdk@2.1132.0'))
      .toBe('x [address hidden] [address hidden] [address hidden] aws-cdk@2.1132.0')
  })

  const guide = 'Details are not shown here. An authorized person can read them in the CloudFormation console (see cdk/README.md).'
  const leftOut = `[output about the monthly budget left out] ${guide}`

  test('replaces the reason of a budget failure in every layout, and keeps other resources', () => {
    const filter = createOutputRedactor().startCommand(true)()
    expect([
      'Mukuroji |  4/90 | 1:02:03 AM | CREATE_COMPLETE | AWS::SQS::Queue | Queue50',
      'Mukuroji |  5/90 | 1:02:04 AM | CREATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget reason one',
      'reason two',
      '  reason three',
      'Mukuroji |  6 | 1:02:05 AM | CREATE_FAILED | AWS::SQS::Queue | Queue50 limit 120',
      '\t at line 7',
      'Mukuroji | 6/90 | 1:02:05 AM | ROLLBACK_IN_PROGRESS | AWS::CloudFormation::Stack | Mukuroji The following resource(s) failed to create: [Queue50, MonthlyCostBudget]. ',
      'Mukuroji | 6/90 | 1:02:05 AM | ROLLBACK_FAILED | AWS::CloudFormation::Stack | Mukuroji reason one',
      '',
      'Failed resources:',
      'Mukuroji | 1:02:04 AM | CREATE_FAILED | AWS::Budgets::Budget | Mukuroji/MonthlyCostBudget (MonthlyCostBudget) reason one',
      '❌  Mukuroji failed: ToolkitError: Resource updates failed:',
      'Mukuroji/MonthlyCostBudget  (AWS::Budgets::Budget MonthlyCostBudget)',
      '  reason one',
      '',
      '  reason two',
      'Mukuroji/Queue50  (AWS::SQS::Queue Queue50)',
      '  status 400',
      'Source Location: Stack (/app/stack.ts:5:1)',
      ' ❌  Mukuroji failed: reason one',
      'reason two',
    ].map(filter)).toEqual([
      'Mukuroji | 1:02:03 AM | CREATE_COMPLETE | AWS::SQS::Queue | Queue50',
      `Mukuroji | 1:02:04 AM | CREATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget The cause is not a known one. ${guide}`,
      leftOut,
      undefined,
      'Mukuroji | 1:02:05 AM | CREATE_FAILED | AWS::SQS::Queue | Queue50 limit 120',
      '\t at line 7',
      'Mukuroji | 1:02:05 AM | ROLLBACK_IN_PROGRESS | AWS::CloudFormation::Stack | Mukuroji The following resource(s) failed to create: [Queue50, MonthlyCostBudget]. ',
      `Mukuroji | 1:02:05 AM | ROLLBACK_FAILED | AWS::CloudFormation::Stack | ${leftOut}`,
      '',
      'Failed resources:',
      `Mukuroji | 1:02:04 AM | CREATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget The cause is not a known one. ${guide}`,
      '❌  Mukuroji failed: ToolkitError: Resource updates failed:',
      `MonthlyCostBudget: ${guide}`,
      undefined,
      '',
      undefined,
      'Mukuroji/Queue50  (AWS::SQS::Queue Queue50)',
      '  status 400',
      'Source Location: Stack (/app/stack.ts:5:1)',
      undefined,
      undefined,
    ])
  })

  test.each([
    ['(Service: Budgets, Status Code: 400) (HandlerErrorCode: AccessDenied)', 'the deploy has no permission to manage AWS Budgets (AccessDenied)'],
    ['User is not allowed (Error Code: AccessDeniedException)', 'the deploy has no permission to manage AWS Budgets (AccessDeniedException)'],
    ['(HandlerErrorCode: InvalidCredentials)', 'the deploy has no permission to manage AWS Budgets (InvalidCredentials)'],
    ['(HandlerErrorCode: ServiceLimitExceeded)', 'an AWS Budgets limit was reached (ServiceLimitExceeded)'],
    ['CreationLimitExceededException', 'an AWS Budgets limit was reached (CreationLimitExceededException)'],
    ['(HandlerErrorCode: InvalidRequest)', 'AWS Budgets rejected an input value (InvalidRequest)'],
    ['InvalidParameterException: 50', 'AWS Budgets rejected an input value (InvalidParameterException)'],
    ['(HandlerErrorCode: Throttling)', 'AWS throttled the request; run the deploy again later (Throttling)'],
    ['ThrottlingException', 'AWS throttled the request; run the deploy again later (ThrottlingException)'],
    ['(HandlerErrorCode: AlreadyExists)', 'a budget with the same name already exists (AlreadyExists)'],
    ['DuplicateRecordException', 'a budget with the same name already exists (DuplicateRecordException)'],
    ['(HandlerErrorCode: NotFound)', 'the budget no longer exists (NotFound)'],
    ['(HandlerErrorCode: ServiceInternalError)', 'AWS had an internal or temporary error; run the deploy again later (ServiceInternalError)'],
    ['(HandlerErrorCode: Limit50)', undefined],
    ['ThrottlingException for 50 (HandlerErrorCode: Usd50)', undefined],
    ['FiftyDollarsException', undefined],
    ['the default of $20 was refused', undefined],
    ['', undefined],
  ])('sums up the budget failure %j in fixed words', (reason, cause) => {
    const line = createOutputRedactor().startCommand(true)()(
      `Mukuroji | 5/90 | 1:02:04 AM | UPDATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget ${reason}`,
    )
    expect(line).toBe('Mukuroji | 1:02:04 AM | UPDATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget ' +
      `${cause === undefined ? 'The cause is not a known one' : `Cause: ${cause}`}. ${guide}`)
  })

  test('leaves out a budget that did not fail itself, and keeps the numbers of the real failure', () => {
    const command = createOutputRedactor().startCommand(true)
    const filter = command()
    expect([
      'Mukuroji | 3/9 | 1:02:03 AM | UPDATE_IN_PROGRESS | AWS::Budgets::Budget | MonthlyCostBudget',
      '3/9 Currently in progress: Queue, MonthlyCostBudget',
      '  5 Currently in progress: MonthlyCostBudget',
      'Mukuroji | 3/9 | 1:02:04 AM | UPDATE_FAILED | AWS::SQS::Queue | Queue status 400, request 7f3a-1234',
      'Mukuroji | 3/9 | 1:02:04 AM | UPDATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget Resource update cancelled',
      '\tnew Stack (/app/stack.ts:50:1)',
      'Mukuroji | 3/9 | 1:02:05 AM | UPDATE_ROLLBACK_IN_P | AWS::CloudFormation::Stack | Mukuroji failed to update: [Queue, MonthlyCostBudget].',
    ].map(filter)).toEqual([
      undefined,
      'Currently in progress: Queue',
      undefined,
      'Mukuroji | 1:02:04 AM | UPDATE_FAILED | AWS::SQS::Queue | Queue status 400, request 7f3a-1234',
      undefined,
      undefined,
      'Mukuroji | 1:02:05 AM | UPDATE_ROLLBACK_IN_P | AWS::CloudFormation::Stack | Mukuroji failed to update: [Queue].',
    ])
    expect(command()('Mukuroji failed: Queue status 400, request 7f3a-1234')).toBe(
      'Mukuroji failed: Queue status 400, request 7f3a-1234',
    )
  })

  test('leaves out a final error on the other stream that repeats the reason without naming the budget', () => {
    const command = createOutputRedactor().startCommand(true)
    const [stdout, stderr] = [command(), command()]
    stdout('Mukuroji | 5/90 | 1:02:04 AM | CREATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget no')
    stdout('Mukuroji | 6/90 | 1:02:05 AM | ROLLBACK_IN_PROGRESS | AWS::CloudFormation::Stack | Mukuroji')
    expect(stderr('Mukuroji failed: value 50 is not accepted')).toBe(leftOut)
  })

  test('keeps the state of each stream when their lines alternate', () => {
    const command = createOutputRedactor().startCommand(true)
    const [stdout, stderr] = [command(), command()]
    expect(stderr('Mukuroji/MonthlyCostBudget  (AWS::Budgets::Budget MonthlyCostBudget)')).toBe(`MonthlyCostBudget: ${guide}`)
    expect(stdout('Mukuroji | 6/90 | 1:02:05 AM | CREATE_FAILED | AWS::SQS::Queue | Queue')).toContain('Queue')
    expect(stderr('  value 50')).toBe(leftOut)
    expect(stdout('  status 400')).toBe('  status 400')
  })

  test('starts each command without the state of the one before it', () => {
    const redactor = createOutputRedactor()
    redactor.startCommand(true)()('Mukuroji | 5/90 | 1:02:04 AM | CREATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget no')
    expect(redactor.startCommand(true)()('status 400')).toBe('status 400')
  })

  test('keeps the numbers after a Web page with budget in its name', () => {
    const filter = createOutputRedactor().startCommand(false)()
    for (const line of [
      'dist/assets/ProjectBudgetPage-Bk50.js  12.34 kB',
      `HTTP 503, request 7f3a-1234, commit ${commitSha}`,
    ]) expect(filter(line)).toBe(line)
    expect(filter('MonthlyCostBudgetUsd=50')).toBe(leftOut)
  })

  test('stays fast on a long line', () => {
    const started = performance.now()
    createOutputRedactor().startCommand(true)()('a'.repeat(1_000_000))
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

/**
 * Inputs of one run of the real script against fake programs.
 */
interface ScriptRunOptions {
  /** Values under `/mukuroji/deploy/config/` added to the required ones. */
  readonly settings?: Readonly<Record<string, string>>
  /** Parameter values of the existing stack; `undefined` for a first deploy. */
  readonly stackParameters?: Readonly<Record<string, string>>
  /** Reason of the budget failure; `{amount}` and `{owner}` stand for the values of the stack. */
  readonly reason?: string
  /** What fails after printing the values it was given; `cdk` fails on the budget and a queue. */
  readonly failing?: 'cdk' | 'other-resource' | 'describe-stacks' | 'deploy-web' | 'spawn'
}

/**
 * What one run of the real script left behind.
 */
interface ScriptRun {
  /** Exit code. */
  readonly exitCode: number
  /** Standard output and error of the process and everything it started, and the job summary. */
  readonly published: string
  /** Lines with `::add-mask::`, which the runner consumes instead of printing. */
  readonly masks: readonly string[]
  /** Arguments of `cdk deploy`; empty when it did not run. */
  readonly cdkArguments: readonly string[]
}

/**
 * Fake `aws`, `git`, `bash`, and `bun`, selected by the name they are started with. The `bun` one
 * echoes the command line without `--silent`, as the real one does, and the failure texts follow the
 * two layouts of the pinned CDK CLI: event lines and a wrapped report. Like CloudFormation, it reports
 * and counts the budget only when its amount changes.
 */
const FAKE_PROGRAM = String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { basename, join } = require('node:path')
const root = process.env.FAKE_ROOT
const state = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
const [name, ...args] = process.argv.slice(2)
const joined = [name, ...args].join(' ')
const values = Object.fromEntries(args.filter((arg) => arg.includes('=')).map((arg) => arg.split(/=(.*)/s).slice(0, 2)))
const stack = { ...state.stackParameters, ...values }
const budget = stack.MonthlyCostBudgetUsd ?? '20'
const deployed = join(root, 'deployed')
const print = (value) => process.stdout.write(JSON.stringify(value))
const fail = (text) => { process.stderr.write(text); process.exitCode = 9 }
if (joined === 'git rev-parse HEAD') process.stdout.write(state.commit)
else if (name === 'git') process.stdout.write(state.commit + '\trefs/heads/main')
else if (joined.startsWith('aws ssm get-parameters-by-path')) print({ Parameters: state.config })
else if (joined.startsWith('aws ssm get-parameters ')) print({ Parameters: state.secrets })
else if (joined.startsWith('aws cloudformation describe-stacks')) {
  if (state.failing === 'describe-stacks') fail('An error occurred for owner@example.com: MonthlyCostBudgetUsd=' + state.budget)
  else if (!state.stackParameters && !existsSync(deployed)) fail('Stack with id Mukuroji does not exist')
  else print({ Stacks: [{ StackStatus: 'UPDATE_COMPLETE',
    Parameters: Object.entries(state.stackParameters ?? {}).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
    Outputs: [{ OutputKey: 'WebUrl', OutputValue: state.webUrl }] }] })
} else if (name === 'bun') {
  writeFileSync(join(root, 'cdk.json'), JSON.stringify(args))
  if (!args.includes('--silent')) console.error('$ cdk ' + args.join(' '))
  const changed = !state.stackParameters || Number(budget) !== Number(state.stackParameters.MonthlyCostBudgetUsd)
  const progress = changed ? '1/9' : '1/8'
  const event = (status, type, text) => 'Mukuroji | ' + progress + ' | 1:02:03 AM | ' + status + ' | ' + type + ' | ' + text
  const owner = stack.InitialOwnerEmail
  // Splits an address over two writes.
  process.stdout.write(event('CREATE_IN_PROGRESS', 'Custom::AWS', 'CreateInitialOwner ' + owner.slice(0, 7)))
  setTimeout(() => {
    process.stdout.write(owner.slice(7) + '\n')
    if (state.failing === 'cdk') {
      const reason = state.reason.replaceAll('{amount}', budget).replaceAll('{owner}', owner)
      const queue = 'Queue status 400, request 7f3a-1234'
      const failed = (progress) => progress.replace(/ \d\/\d \|/, '')
      const block = (heading, text) => heading + '\n' + text.match(/(?:[^]{1,30})(?: |\n|$)/g).map((line) => '  ' + line).join('\n')
      // Arrives before the events, and starts with the layout that does not name the failed resource.
      console.error('\n ❌  Mukuroji failed: The stack named Mukuroji failed to deploy: UPDATE_ROLLBACK_COMPLETE: ' + reason + ', ' + queue +
        '\nsenders ' + stack.NotificationEmailSender + ' ' + stack.CognitoEmailSender +
        '\n\n ❌  Mukuroji failed: ToolkitError: Resource updates failed:\n' +
        block('Mukuroji/MonthlyCostBudget  (AWS::Budgets::Budget MonthlyCostBudget)', reason) + '\n\n' +
        block('Mukuroji/Queue  (AWS::SQS::Queue Queue)', 'status 400, request 7f3a-1234') +
        '\n\n ❌  Mukuroji failed: ' + reason)
      setTimeout(() => {
        const budgetEvent = event('CREATE_FAILED', 'AWS::Budgets::Budget', '\x1b[31mMonthlyCostBudget ' + reason + '\x1b[39m')
        console.log(budgetEvent)
        console.log(event('CREATE_FAILED', 'AWS::SQS::Queue', queue))
        console.log(event('ROLLBACK_IN_PROGRESS', 'AWS::CloudFormation::Stack', 'Mukuroji The following resource(s) failed to create: [MonthlyCostBudget, Queue]. '))
        console.log(event('ROLLBACK_FAILED', 'AWS::CloudFormation::Stack', 'Mukuroji ' + reason))
        console.log('\nFailed resources:\n' + failed(budgetEvent) + '\n' + failed(event('CREATE_FAILED', 'AWS::SQS::Queue', queue)))
      }, 50)
      process.exitCode = 1
      return
    }
    if (changed) console.log(event('CREATE_IN_PROGRESS', 'AWS::Budgets::Budget', 'MonthlyCostBudget'))
    console.log(progress + ' Currently in progress: Queue' + (changed ? ', MonthlyCostBudget' : ''))
    if (state.failing === 'other-resource') {
      console.log(event('CREATE_FAILED', 'AWS::SQS::Queue', 'Queue status 400, request 7f3a-1234'))
      if (changed) console.log(event('CREATE_FAILED', 'AWS::Budgets::Budget', 'MonthlyCostBudget Resource creation cancelled'))
      console.log(event('ROLLBACK_IN_PROGRESS', 'AWS::CloudFormation::Stack', 'Mukuroji The following resource(s) failed to create: [Queue' + (changed ? ', MonthlyCostBudget' : '') + ']. '))
      console.error('Mukuroji failed: Queue status 400, request 7f3a-1234')
      process.exitCode = 1
      return
    }
    if (changed) console.log(event('CREATE_COMPLETE', 'AWS::Budgets::Budget', 'MonthlyCostBudget'))
    writeFileSync(args[args.indexOf('--outputs-file') + 1], '{}')
    writeFileSync(deployed, '')
  }, 20)
} else if (name === 'bash') {
  console.log('dist/assets/ProjectBudgetPage-Bk1.js  12.34 kB')
  console.log('HTTP 503, request 7f3a-1234, commit ' + state.commit)
  if (state.failing === 'deploy-web') { console.log('MonthlyCostBudgetUsd=' + state.budget); fail('upload failed for owner@example.com') }
  else console.log('Web app uploaded.')
}
`

/** Directory of the fake programs, shared by all runs. */
let fakePrograms = ''

/** Time limit of a test that runs the script; runs wait for each other on a machine with few cores. */
const SCRIPT_TEST_TIMEOUT = 60_000

/** Script runs that may start now; each one starts about ten processes. */
let freeRuns = 8

/** Script runs that wait for a free place, in order. */
const waitingRuns: (() => void)[] = []

/**
 * Runs the script when fewer than eight runs are active.
 *
 * @param options - Settings, existing stack, and failure of this run.
 * @returns The result of {@link runScriptNow}.
 */
async function runScript(options: ScriptRunOptions): Promise<ScriptRun> {
  if (freeRuns > 0) freeRuns -= 1
  else await new Promise<void>((resolve) => { waitingRuns.push(resolve) })
  try {
    return await runScriptNow(options)
  } finally {
    // Hands its place to the next run, or gives it back.
    const next = waitingRuns.shift()
    if (next) next()
    else freeRuns += 1
  }
}

/**
 * Runs `scripts/github-deploy.ts deploy` as the workflow does, with fake programs on `PATH`.
 *
 * @param options - Settings, existing stack, and failure of this run.
 * @returns Everything the run would publish, and what it passed to `cdk deploy`.
 */
async function runScriptNow(options: ScriptRunOptions): Promise<ScriptRun> {
  const root = await mkdtemp(join(tmpdir(), 'mukuroji-deploy-test-'))
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ applicationCommitSha: commitSha }) })
  try {
    await writeFile(join(root, 'state.json'), JSON.stringify({
      commit: commitSha,
      config: [
        ...config,
        ...Object.entries(options.settings ?? {}).map(([name, Value]) => ({ Name: `/mukuroji/deploy/config/${name}`, Value })),
      ],
      secrets: [...storedSecrets()].map(([Name, Value]) => ({ Name, Value })),
      stackParameters: options.stackParameters,
      budget: options.settings?.['monthly-cost-budget-usd'] ?? options.stackParameters?.MonthlyCostBudgetUsd ?? '20',
      failing: options.failing,
      reason: options.reason ?? 'Resource handler returned message: "budget limit {amount} rejected" (HandlerErrorCode: InvalidRequest)',
      webUrl: server.url.toString(),
    }))
    const summaryPath = join(root, 'summary.md')
    await writeFile(summaryPath, '')
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'github-deploy.ts'), 'deploy'], {
      env: {
        PATH: [join(fakePrograms, 'common'), ...(options.failing === 'spawn' ? [] : [join(fakePrograms, 'bun')])].join(':'),
        FAKE_ROOT: root,
        RUNNER_TEMP: root,
        GITHUB_ACTIONS: 'true',
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_SHA: commitSha,
        GITHUB_RUN_ID: '7',
        GITHUB_RUN_ATTEMPT: '1',
        AWS_REGION: 'ap-northeast-1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const lines = `--- stdout\n${stdout}\n--- stderr\n${stderr}\n--- summary\n${await readFile(summaryPath, 'utf8')}`.split('\n')
    const isMask = (line: string): boolean => line.startsWith('::add-mask::')
    const cdkArguments: unknown = JSON.parse(await readFile(join(root, 'cdk.json'), 'utf8').catch(() => '[]'))
    return {
      exitCode,
      // The port of the local server changes per run.
      published: lines.filter((line) => !isMask(line)).join('\n').replaceAll(server.url.toString(), 'https://web.test/')
        .replaceAll(server.url.origin, 'https://web.test').replaceAll(root, '/work'),
      masks: lines.filter(isMask),
      cdkArguments: Array.isArray(cdkArguments) ? cdkArguments.map(String) : [],
    }
  } finally {
    await server.stop(true)
    await rm(root, { force: true, recursive: true })
  }
}

describe('public job log and summary', () => {
  beforeAll(async () => {
    fakePrograms = await mkdtemp(join(tmpdir(), 'mukuroji-deploy-programs-'))
    await writeFile(join(fakePrograms, 'fake.cjs'), FAKE_PROGRAM)
    for (const [directory, names] of [['common', ['aws', 'git', 'bash']], ['bun', ['bun']]] as const) {
      await mkdir(join(fakePrograms, directory))
      for (const name of names) {
        const path = join(fakePrograms, directory, name)
        await writeFile(path, `#!/bin/sh\nexec '${process.execPath}' '${join(fakePrograms, 'fake.cjs')}' ${name} "$@"\n`)
        await chmod(path, 0o755)
      }
    }
  })

  afterAll(async () => {
    await rm(fakePrograms, { force: true, recursive: true })
  })

  const senders = { 'notification-email-sender': 'notify@example.com', 'cognito-email-sender': 'invite@example.com' }
  const existing = {
    InitialOwnerEmail: 'previous-owner@example.com',
    InitialOwnerUsername: 'previous-owner@example.com',
    CostBudgetAlertEmail: 'alerts@example.com',
    NotificationEmailSender: 'old-notify@example.com',
    CognitoEmailSender: 'old-invite@example.com',
  }

  /**
   * Checks that a run published no address and did not mask the budget.
   *
   * @param run - Finished run.
   */
  const expectNoAddress = (run: ScriptRun): void => {
    expect(run.published).not.toMatch(/@example\.com/i)
    expect(run.published).not.toMatch(/previous-owner|old-notify|old-invite/)
    for (const line of run.masks) expect(line).toMatch(/^::add-mask::(?:[a-z-]+@example\.com|[b-e]{64})$/)
  }

  const cases = [
    ['first deploy, senders set', { settings: true, stack: false }],
    ['update, senders set', { settings: true, stack: true }],
    ['update, senders kept', { settings: false, stack: true }],
  ] as const
  // Not set, the stack default, two spellings of a short amount, decimals, and a longer amount.
  const amounts = [undefined, '20', '50', '50.0', '45.50', '1234.5']

  test.concurrent.each(cases.flatMap(([name, scenario]) => (
    [undefined, 'cdk', 'other-resource', 'describe-stacks', 'deploy-web'] as const
  ).map((failing) => [name, failing ?? 'success', scenario, failing] as const)))(
    '%s, %s: publishes the same text whether and however the budget is set, and no address',
    async (_name, _result, scenario, failing) => {
      const variants = [
        ...amounts.map((amount) => ({ amount, current: '20' })),
        // Kept amounts of an update; a first deploy has none.
        ...(scenario.stack ? ['50', '45.50'].map((current) => ({ amount: undefined, current })) : []),
      // On an update only a changed budget can fail. That failure is reported, so it is the one case
      // where the log tells a changed budget from a kept one; the amount still stays hidden.
      ].filter(({ amount, current }) => !(failing === 'cdk' && scenario.stack) || (amount !== undefined && amount !== current))
      const runs = await Promise.all(variants.map(({ amount, current }) => runScript({
        settings: {
          ...(scenario.settings ? senders : {}),
          ...(amount === undefined ? {} : { 'monthly-cost-budget-usd': amount }),
        },
        ...(scenario.stack ? { stackParameters: { ...existing, MonthlyCostBudgetUsd: current } } : {}),
        ...(failing === undefined ? {} : { failing }),
      })))
      for (const [index, run] of runs.entries()) {
        expectNoAddress(run)
        expect(run.exitCode).toBe(failing === undefined ? 0 : 1)
        // Equal output for every variant means that nothing about the budget can be read from it.
        expect(run.published).toBe(runs[0]?.published ?? '')
        expect(run.masks).toEqual(runs[0]?.masks ?? [])
        expect(run.published).not.toMatch(/(?<![\w.])(?:20|50(?:\.0)?|45\.50?|1234\.5)(?![\w.])/)
        if (failing === 'describe-stacks') continue
        const amount = variants[index]?.amount
        const passed = run.cdkArguments.filter((value, at) => run.cdkArguments[at - 1] === '--parameters')
        expect(passed).toContain('InitialOwnerEmail=owner@example.com')
        expect(passed.filter((value) => /^(?:MonthlyCostBudgetUsd|NotificationEmailSender|CognitoEmailSender)=/.test(value)))
          .toEqual([
            ...(scenario.settings ? ['NotificationEmailSender=notify@example.com', 'CognitoEmailSender=invite@example.com'] : []),
            ...(amount === undefined ? [] : [`MonthlyCostBudgetUsd=${amount}`]),
          ])
      }
      const published = runs[0]?.published ?? ''
      if (failing === undefined) {
        expect(published).toContain('| MonthlyCostBudgetUsd | hidden (check it in AWS, see cdk/README.md) |')
        expect(published).toContain('| InitialOwnerEmail | set (value hidden) |')
      }
      if (failing === undefined || failing === 'deploy-web') {
        expect(published).toContain(`12.34 kB\nHTTP 503, request 7f3a-1234, commit ${commitSha}`)
      }
      if (failing === 'other-resource') {
        expect(published).toContain('| Queue status 400, request 7f3a-1234')
        expect(published).toContain('\nMukuroji failed: Queue status 400, request 7f3a-1234')
        expect(published).toContain('failed to create: [Queue].')
        expect(published).not.toMatch(/AWS::Budgets|MonthlyCostBudget\b/)
      }
    },
    SCRIPT_TEST_TIMEOUT,
  )

  test.concurrent('first deploy without any setting reports only the senders as not set', async () => {
    const run = await runScript({})
    expect(run.exitCode).toBe(0)
    expectNoAddress(run)
    expect(run.published).toContain('| MonthlyCostBudgetUsd | hidden (check it in AWS, see cdk/README.md) |')
    expect(run.published).toContain('Not set by the operator: NotificationEmailSender, CognitoEmailSender. ')
    expect(run.cdkArguments.some((value) => value.startsWith('MonthlyCostBudgetUsd='))).toBe(false)
  }, SCRIPT_TEST_TIMEOUT)

  test.concurrent.each([
    ['a known cause', 'limit {amount} for {owner} (HandlerErrorCode: AccessDenied)', 'Cause: the deploy has no permission to manage AWS Budgets (AccessDenied).'],
    ['a short amount', 'value {amount} refused', undefined],
    ['other spellings', 'BudgetLimit $50.00, USD 50, ¥50, €50, 1,234.50, 1.234,50, 5e1, fifty dollars', undefined],
    ['the stack default', 'the default value $20 of the template was used', undefined],
    ['addresses', 'subscribers {owner}, NOTIFY@EXAMPLE.COM and invite%40example.com', undefined],
    ['several and long lines', `first {amount}\nsecond default ${'long '.repeat(40)}\n\n  third {owner} {amount}`, undefined],
  ])('a budget failure with %s shows only a fixed text, and keeps the other failure', async (_name, reason, cause) => {
    const runs = await Promise.all(['50', '45.50'].map((amount) => runScript({
      settings: { ...senders, 'monthly-cost-budget-usd': amount },
      stackParameters: { ...existing, MonthlyCostBudgetUsd: '20' },
      reason,
      failing: 'cdk',
    })))
    for (const { exitCode, published } of runs) {
      expect(exitCode).toBe(1)
      expect(published).toBe(runs[0]?.published ?? '')
      expect(published).toContain(
        `CREATE_FAILED | AWS::Budgets::Budget | MonthlyCostBudget ${cause ?? 'The cause is not a known one.'} Details are not shown here. ` +
          'An authorized person can read them in the CloudFormation console (see cdk/README.md).',
      )
      // Nothing of the reason is left, whatever it says.
      expect(published).not.toMatch(/example|(?<![\w.])(?:20|50|45\.50)(?![\w])|1,234|1\.234|5e1|fifty|refused|subscribers|default|first|second|third|long |HandlerErrorCode/i)
      expect(published.match(/CREATE_FAILED \| AWS::SQS::Queue \| Queue status 400, request 7f3a-1234/g)).toHaveLength(2)
      expect(published).toContain('Mukuroji/Queue  (AWS::SQS::Queue Queue)\n  status 400,')
      expect(published).toContain('failed to create: [MonthlyCostBudget, Queue].')
      expect(published).toContain('cdk deploy failed with exit code 1.')
    }
  }, SCRIPT_TEST_TIMEOUT)

  test.concurrent('a program that cannot start is reported without its arguments', async () => {
    const run = await runScript({ settings: { ...senders, 'monthly-cost-budget-usd': '45.50' }, failing: 'spawn' })
    expect(run.exitCode).toBe(1)
    expectNoAddress(run)
    expect(run.published).toContain('Unexpected error: ')
    expect(run.published).not.toContain('45.50')
  }, SCRIPT_TEST_TIMEOUT)

  test.concurrent.each([
    ['monthly-cost-budget-usd', '50USD'],
    ['monthly-cost-budget-usd', '45.505'],
    ['initial-owner-email', 'Private-Owner@example.com'],
    ['cognito-email-sender', 'invite@example.com,other@example.com'],
  ])('an invalid %s (%s) is reported by name only', async (name, value) => {
    const run = await runScript({ settings: { [name]: value } })
    expect(run.exitCode).toBe(1)
    expectNoAddress(run)
    expect(run.published).toContain(`/mukuroji/deploy/config/${name} must be `)
    expect(run.published).not.toContain(value)
    expect(run.cdkArguments).toEqual([])
  }, SCRIPT_TEST_TIMEOUT)

  test.concurrent('the real bun prints the arguments of a script only without --silent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mukuroji-bun-silent-'))
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { cdk: 'exit 3;' } }))
      const output = async (args: readonly string[]): Promise<string> => {
        const child = Bun.spawn([process.execPath, 'run', ...args, 'cdk', 'deploy', 'MonthlyCostBudgetUsd=50'], {
          cwd: root, stdout: 'pipe', stderr: 'pipe',
        })
        const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
        expect(await child.exited).not.toBe(0)
        return stdout + stderr
      }
      expect(await output([])).toContain('MonthlyCostBudgetUsd=50')
      expect(await output(['--silent'])).not.toContain('MonthlyCostBudgetUsd')
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  }, SCRIPT_TEST_TIMEOUT)
})
