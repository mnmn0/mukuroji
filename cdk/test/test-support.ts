import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect } from '@jest/globals';
import { AwsSolutionsChecks } from 'cdk-nag';
import { acknowledgeKnownNagFindings } from '../lib/acknowledge-nag-findings';
import { ALL_STACK_MODULE_PROPS } from '../bin/stack-modules';
import { MukurojiStack, type MukurojiStackProps } from '../lib/stacks/mukuroji-stack';

/** Stable logical ID of the single API runtime-configuration secret. */
export const API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID =
  'ApiRuntimeConfigurationSecretC4AED5C4';

/** Stable logical ID of the shared Workspace audit pseudonym secret. */
export const WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID =
  'WorkspaceAuditPseudonymSecretF30E6C2E';

/**
 * Synthesizes the application stack for infrastructure assertions.
 *
 * The shared template turns on every optional module so each suite can assert its resources.
 * Optional modules live in nested stacks (ADR 0141); the returned template is the flattened
 * deployment view from `flattenStackTemplate`, so suites assert each resource with the same
 * references whether it sits in the root stack or in a module stack.
 *
 * @param props - Optional modules to deploy; every module is on by default.
 * @param extraContext - Additional feature flags, such as those set in `cdk.json`.
 * @returns The flattened CloudFormation template of the deployment.
 */
export function createTemplate(
  props: MukurojiStackProps = ALL_STACK_MODULE_PROPS,
  extraContext: Record<string, unknown> = {},
): Template {
  return flattenStackTemplate(synthesizeStack(props, extraContext));
}

/**
 * Builds the application stack in a fresh app with the test feature flags and cdk-nag.
 *
 * @param props - Optional modules to deploy.
 * @param extraContext - Additional feature flags.
 * @returns The root stack.
 */
export function synthesizeStack(
  props: MukurojiStackProps = ALL_STACK_MODULE_PROPS,
  extraContext: Record<string, unknown> = {},
): MukurojiStack {
  const app = new cdk.App({
    context: {
      '@aws-cdk/aws-iam:minimizePolicies': true,
      '@aws-cdk/aws-lambda:createNewPoliciesWithAddToRolePolicy': false,
      '@aws-cdk/aws-lambda:useCdkManagedLogGroup': true,
      '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true,
      ...extraContext,
    },
  });
  cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  const stack = new MukurojiStack(app, 'Test', props);
  acknowledgeKnownNagFindings(stack);

  return stack;
}

/**
 * Narrows a synthesized CloudFormation fragment to a string-keyed record.
 *
 * @param value - Synthesized value.
 * @returns Whether the value is a non-array object.
 */
function isTemplateRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Narrows a rewritten template section back to a record.
 *
 * @param value - Rewritten section.
 * @returns The section as a record.
 */
function asTemplateRecord(value: unknown): Record<string, unknown> {
  if (!isTemplateRecord(value)) throw new Error('Template section is not an object.');
  return value;
}

/**
 * Reads one top-level section of a template as a record.
 *
 * @param template - Template JSON.
 * @param section - Section name such as `Resources`.
 * @returns The section, or an empty record when the template has none.
 */
function templateSection(template: unknown, section: string): Record<string, unknown> {
  if (!isTemplateRecord(template)) throw new Error('Template is not an object.');
  const value = template[section];
  if (value === undefined) return {};
  if (!isTemplateRecord(value)) throw new Error(`Template section ${section} is not an object.`);
  return value;
}

/**
 * Copies a template fragment, replacing every value that `replace` maps to something else.
 *
 * @param value - Fragment to copy.
 * @param replace - Returns a replacement, or `undefined` to keep and descend into the value.
 * @returns The rewritten copy.
 */
function rewriteFragment(value: unknown, replace: (fragment: unknown) => unknown): unknown {
  const replacement = replace(value);
  if (replacement !== undefined) return replacement;
  if (Array.isArray(value)) return value.map((item) => rewriteFragment(item, replace));
  if (!isTemplateRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, rewriteFragment(item, replace)]),
  );
}

/**
 * Adds entries to a template section, refusing a logical ID that would mean two things.
 *
 * @param target - Section being built.
 * @param entries - Entries to add.
 * @param section - Section name for the error message.
 */
function mergeSection(
  target: Record<string, unknown>,
  entries: Record<string, unknown>,
  section: string,
): void {
  for (const [logicalId, entry] of Object.entries(entries)) {
    const existing = target[logicalId];
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(entry)) {
      if (section === 'Resources' && logicalId === 'CDKMetadata') continue;
      throw new Error(`${section} ${logicalId} differs between the root and a module stack.`);
    }
    target[logicalId] = entry;
  }
}

/**
 * Flattens the root stack and its optional-module nested stacks into one deployment template.
 *
 * Each nested-stack parameter is replaced by the value the root passes to it, each root
 * reference to a nested-stack output by that output's value, and each module resource inherits
 * the root dependencies of its nested-stack resource. The nested-stack resources then
 * reference root resources exactly as they did before the modules moved (ADR 0141), and a
 * parameter the root does not pass, or an output the module does not declare, fails here.
 *
 * @param stack - Synthesized root stack.
 * @returns Template with the module resources merged into the root resources.
 */
export function flattenStackTemplate(stack: cdk.Stack): Template {
  const root = Template.fromStack(stack).toJSON();
  const resources = { ...templateSection(root, 'Resources') };
  const conditions = { ...templateSection(root, 'Conditions') };
  const outputValues = new Map<string, Map<string, unknown>>();

  for (const child of stack.node.children) {
    if (!cdk.NestedStack.isNestedStack(child) || child.nestedStackResource === undefined) continue;
    const nestedLogicalId = stack.getLogicalId(child.nestedStackResource);
    const nestedResource = resources[nestedLogicalId];
    if (!isTemplateRecord(nestedResource)) {
      throw new Error(`Nested stack resource ${nestedLogicalId} was not synthesized.`);
    }
    const passed = templateSection(nestedResource, 'Properties').Parameters;
    const passedParameters = isTemplateRecord(passed) ? passed : {};
    const nested = Template.fromStack(child).toJSON();
    for (const parameter of Object.keys(templateSection(nested, 'Parameters'))) {
      if (!(parameter in passedParameters)) {
        throw new Error(`Root stack does not pass nested parameter ${parameter}.`);
      }
    }
    /**
     * Replaces `{ Ref: <nested parameter> }` with the value the root passes.
     *
     * @param fragment - Template fragment.
     * @returns The passed value, or `undefined` to keep the fragment.
     */
    const resolveParameter = (fragment: unknown): unknown => {
      if (!isTemplateRecord(fragment) || Object.keys(fragment).length !== 1) return undefined;
      const ref = fragment.Ref;
      return typeof ref === 'string' && ref in passedParameters ? passedParameters[ref] : undefined;
    };
    // A root resource that a module resource depends on becomes a dependency of the whole
    // module stack, so every module resource inherits the nested-stack resource's DependsOn.
    const moduleDependsOn = [nestedResource.DependsOn ?? []].flat();
    const moduleResources = asTemplateRecord(
      rewriteFragment(templateSection(nested, 'Resources'), resolveParameter),
    );
    for (const [logicalId, resource] of Object.entries(moduleResources)) {
      if (!isTemplateRecord(resource) || moduleDependsOn.length === 0) continue;
      const own = [resource.DependsOn ?? []].flat();
      moduleResources[logicalId] = { ...resource, DependsOn: [...new Set([...own, ...moduleDependsOn])] };
    }
    mergeSection(resources, moduleResources, 'Resources');
    mergeSection(
      conditions,
      asTemplateRecord(rewriteFragment(templateSection(nested, 'Conditions'), resolveParameter)),
      'Conditions',
    );
    const values = new Map<string, unknown>();
    for (const [name, output] of Object.entries(templateSection(nested, 'Outputs'))) {
      values.set(name, rewriteFragment(templateSection({ output }, 'output').Value, resolveParameter));
    }
    outputValues.set(nestedLogicalId, values);
    delete resources[nestedLogicalId];
  }

  /**
   * Replaces `{ 'Fn::GetAtt': [<nested stack>, 'Outputs.<name>'] }` with the output's value.
   *
   * @param fragment - Template fragment.
   * @returns The output value, or `undefined` to keep the fragment.
   */
  const resolveOutput = (fragment: unknown): unknown => {
    if (!isTemplateRecord(fragment) || Object.keys(fragment).length !== 1) return undefined;
    const getAtt = fragment['Fn::GetAtt'];
    if (!Array.isArray(getAtt) || getAtt.length !== 2) return undefined;
    const [logicalId, attribute] = getAtt;
    if (typeof logicalId !== 'string' || typeof attribute !== 'string') return undefined;
    const values = outputValues.get(logicalId);
    if (values === undefined) return undefined;
    const name = attribute.replace(/^Outputs\./u, '');
    if (!values.has(name)) throw new Error(`Module stack ${logicalId} has no output ${name}.`);
    return values.get(name);
  };
  const flattened = rewriteFragment({ ...root, Resources: resources, Conditions: conditions }, resolveOutput);
  if (!isTemplateRecord(flattened)) throw new Error('Flattened template is not an object.');
  return Template.fromJSON(flattened);
}

/**
 * Finds the custom resource that invokes a specified AWS SDK action.
 *
 * @param template - The synthesized template to search.
 * @param action - The AWS SDK action expected in the custom resource.
 * @returns The matching logical ID and custom resource definition.
 */
export function findCustomResource(template: Template, action: string) {
  const resource = Object.entries(template.findResources('Custom::AWS')).find(([, candidate]) =>
    JSON.stringify(candidate).includes(action),
  );

  if (!resource) {
    throw new Error(`Custom resource for ${action} was not found.`);
  }

  return resource;
}

/**
 * Serializes an AWS SDK call containing CloudFormation intrinsic functions.
 *
 * @param value - The SDK call fragment to serialize.
 * @returns A deterministic string representation for assertions.
 */
export function serializeAwsSdkCall(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(serializeAwsSdkCall).join('');
  }

  if (!value || typeof value !== 'object') {
    return String(value ?? '');
  }

  const entries = Object.entries(value);
  const join = entries.find(([key]) => key === 'Fn::Join')?.[1];

  if (Array.isArray(join) && Array.isArray(join[1])) {
    return join[1].map(serializeAwsSdkCall).join(String(join[0] ?? ''));
  }

  const ref = entries.find(([key]) => key === 'Ref')?.[1];
  if (typeof ref === 'string') {
    return `{{Ref:${ref}}}`;
  }

  return entries
    .map(([key, entry]) => `${key}:${serializeAwsSdkCall(entry)}`)
    .join('');
}

/**
 * Finds one encoded value source in a synthesized API configuration envelope.
 *
 * @param secretString - Synthesized transform-free SecretString expression.
 * @param name - Canonical API environment-variable name.
 * @param kind - Whether the envelope line holds a value or nested-secret ARN.
 * @returns The Fn::Base64 expression following the exact named line prefix.
 */
export function findApiRuntimeConfigurationSource(
  secretString: unknown,
  name: string,
  kind: 'secret' | 'value' = 'value',
): unknown {
  if (!secretString || typeof secretString !== 'object' ||
      Array.isArray(secretString)) {
    throw new Error('API runtime configuration SecretString is invalid.');
  }
  const joinExpression = Object.entries(secretString)
    .find(([key]) => key === 'Fn::Join')?.[1];
  if (!Array.isArray(joinExpression) ||
      joinExpression[0] !== '' ||
      !Array.isArray(joinExpression[1])) {
    throw new Error('API runtime configuration envelope is invalid.');
  }
  const suffix = `${kind}:${name}:`;
  const matchingIndexes = joinExpression[1]
    .map((part, index) =>
      typeof part === 'string' && part.endsWith(suffix)
        ? index
        : undefined)
    .filter((index): index is number => index !== undefined);
  if (matchingIndexes.length !== 1) {
    throw new Error(
      `API runtime configuration source ${kind}:${name} is not unique.`,
    );
  }
  const source = joinExpression[1][matchingIndexes[0] + 1];
  if (!source || typeof source !== 'object' || Array.isArray(source) ||
      !Object.hasOwn(source, 'Fn::Base64')) {
    throw new Error(
      `API runtime configuration source ${kind}:${name} is invalid.`,
    );
  }
  return source;
}

/**
 * Verifies that an SQS queue rejects requests made without TLS.
 *
 * @param template - The synthesized template containing the queue.
 * @param logicalIdPrefix - The logical ID prefix of the queue under test.
 * @returns Nothing.
 */
export function expectQueueRequiresSsl(template: Template, logicalIdPrefix: string): void {
  const queueEntry = Object.entries(template.findResources('AWS::SQS::Queue'))
    .find(([logicalId]) => logicalId.startsWith(logicalIdPrefix));
  expect(queueEntry).toBeDefined();
  if (!queueEntry) {
    throw new Error(`${logicalIdPrefix} was not synthesized.`);
  }
  const [queueId] = queueEntry;
  const queuePolicy = Object.values(template.findResources('AWS::SQS::QueuePolicy'))
    .find((resource) => JSON.stringify(resource.Properties?.Queues).includes(queueId));

  expect(queuePolicy).toEqual(expect.objectContaining({
    Properties: expect.objectContaining({
      PolicyDocument: expect.objectContaining({
        Statement: expect.arrayContaining([
          expect.objectContaining({
            Action: 'sqs:*',
            Condition: {
              Bool: {
                'aws:SecureTransport': 'false',
              },
            },
            Effect: 'Deny',
            Principal: { AWS: '*' },
            Resource: { 'Fn::GetAtt': [queueId, 'Arn'] },
          }),
        ]),
      }),
      Queues: expect.arrayContaining([{ Ref: queueId }]),
    }),
  }));
}

/** The synthesized CloudFormation template shared by tests in a Jest module. */
export const synthesizedTemplate = createTemplate();

/**
 * Template value of the Cognito user pool ID the API trusts.
 *
 * The stack creates a user pool when the `CognitoUserPoolId` parameter is blank, so every
 * consumer reads the ID through this condition.
 */
export const COGNITO_USER_POOL_ID_VALUE = {
  'Fn::If': [
    'CognitoUserPoolCreated',
    { Ref: 'UserPool6BA7E5F2' },
    { Ref: 'CognitoUserPoolId' },
  ],
} as const;

/** Template value of the Cognito password client ID the API uses. */
export const COGNITO_USER_POOL_CLIENT_ID_VALUE = {
  'Fn::If': [
    'CognitoUserPoolCreated',
    { Ref: 'UserPoolUserPoolPasswordClient77DEDE49' },
    { Ref: 'CognitoUserPoolClientId' },
  ],
} as const;

/** Description of the Lambda that runs every periodic job. */
export const SCHEDULED_JOBS_FUNCTION_DESCRIPTION =
  'Runs the periodic Automation, Triage, Agent Run, Slack, analytics, notification, and Cycle jobs.';

/**
 * Finds the logical ID of the Lambda that runs every periodic job.
 *
 * @param template Synthesized stack template.
 * @returns The function's logical ID.
 */
export function findScheduledJobsFunctionLogicalId(template: Template): string {
  const entry = Object.entries(template.findResources('AWS::Lambda::Function', {
    Properties: { Description: SCHEDULED_JOBS_FUNCTION_DESCRIPTION },
  }))[0];
  if (!entry) throw new Error('The scheduled jobs Lambda was not synthesized.');
  return entry[0];
}

/**
 * Lists the statements of one periodic job's own IAM policy on the shared role.
 *
 * @param template Synthesized stack template.
 * @param jobId PascalCase job ID, such as `AnalyticsSchedule`.
 * @returns The policy's logical ID and statements.
 */
export function findScheduledJobPolicy(
  template: Template,
  jobId: string,
): { logicalId: string; statements: Array<Record<string, unknown>> } {
  const entry = Object.entries(template.findResources('AWS::IAM::ManagedPolicy'))
    .find(([logicalId]) => logicalId.startsWith(`${jobId}JobPolicy`));
  if (!entry) throw new Error(`The ${jobId} job policy was not synthesized.`);
  const statements: unknown = entry[1].Properties?.PolicyDocument?.Statement;
  if (!Array.isArray(statements)) throw new Error(`The ${jobId} job policy has no statements.`);
  return { logicalId: entry[0], statements: statements as Array<Record<string, unknown>> };
}
