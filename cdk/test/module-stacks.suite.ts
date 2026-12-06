/** Registers tests for the optional-module nested stacks (ADR 0141). */
import { expect, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { synthesizeStack } from './test-support';

/** CloudFormation's per-template resource limit. */
const CLOUDFORMATION_RESOURCE_LIMIT = 500;

/** CloudFormation's per-template body limit for templates uploaded through S3, in bytes. */
const CLOUDFORMATION_TEMPLATE_BYTES_LIMIT = 1_000_000;

/** Nested stacks that hold each optional module when every module is on. */
const MODULE_STACKS = [
  { id: 'ConnectorsModule', resourcePrefix: 'ConnectorSyncFunction' },
  { id: 'GitHubAppModule', resourcePrefix: 'GitHubSyncFunction' },
  { id: 'RequestEmailModule', resourcePrefix: 'RequestEmailIngestionFunction' },
  { id: 'RestoreDrillModule', resourcePrefix: 'RestoreDrillStateTable' },
] as const;

/** Root stack with every optional module on, shared by the tests in this file. */
const rootStack = synthesizeStack();

/** Synthesized root template, read once for the tests in this file. */
const rootTemplate = Template.fromStack(rootStack).toJSON();

/**
 * Narrows a synthesized CloudFormation fragment to a string-keyed record.
 *
 * @param value - Synthesized value.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lists the optional-module nested stacks directly under a root stack.
 *
 * @param stack - Root stack.
 * @returns The nested stacks.
 */
function moduleStacksOf(stack: cdk.Stack): cdk.NestedStack[] {
  return stack.node.children.filter((child): child is cdk.NestedStack =>
    cdk.NestedStack.isNestedStack(child));
}

/**
 * Reads the resources of a synthesized template.
 *
 * @param template - Template JSON.
 * @returns The Resources section.
 */
function resourcesOf(template: unknown): Record<string, unknown> {
  if (!isRecord(template) || !isRecord(template.Resources)) {
    throw new Error('Template has no Resources section.');
  }
  return template.Resources;
}

test('each optional module deploys from its own nested stack', () => {
  const moduleStacks = moduleStacksOf(rootStack);
  expect(moduleStacks.map((stack) => stack.node.id).sort())
    .toEqual(MODULE_STACKS.map(({ id }) => id));

  for (const { id, resourcePrefix } of MODULE_STACKS) {
    const moduleStack = moduleStacks.find((stack) => stack.node.id === id);
    if (moduleStack === undefined) throw new Error(`${id} was not synthesized.`);
    const moduleResources = Object.keys(resourcesOf(Template.fromStack(moduleStack).toJSON()));
    expect(moduleResources.some((logicalId) => logicalId.startsWith(resourcePrefix))).toBe(true);
    expect(Object.keys(resourcesOf(rootTemplate))
      .some((logicalId) => logicalId.startsWith(resourcePrefix))).toBe(false);
  }
});

test('every template stays well inside the CloudFormation limits with every module on', () => {
  const templates = [
    { id: 'root', template: rootTemplate },
    ...moduleStacksOf(rootStack).map((stack) => ({
      id: stack.node.id,
      template: Template.fromStack(stack).toJSON(),
    })),
  ];
  for (const { id, template } of templates) {
    const resourceCount = Object.keys(resourcesOf(template)).length;
    const bytes = Buffer.byteLength(JSON.stringify(template));
    // Leave a fifth of each limit for features added later.
    expect({ id, overResources: resourceCount > CLOUDFORMATION_RESOURCE_LIMIT * 0.8 })
      .toEqual({ id, overResources: false });
    expect({ id, overBytes: bytes > CLOUDFORMATION_TEMPLATE_BYTES_LIMIT * 0.8 })
      .toEqual({ id, overBytes: false });
  }
});

test('no NoEcho root parameter is passed into a module stack', () => {
  const parameters = isRecord(rootTemplate.Parameters) ? rootTemplate.Parameters : {};
  const noEchoParameters = new Set(Object.entries(parameters)
    .filter(([, parameter]) => isRecord(parameter) && parameter.NoEcho === true)
    .map(([name]) => name));
  expect(noEchoParameters.size).toBeGreaterThan(0);

  const nestedStackResources = Object.values(resourcesOf(rootTemplate))
    .filter((resource) => isRecord(resource) && resource.Type === 'AWS::CloudFormation::Stack');
  expect(nestedStackResources).toHaveLength(MODULE_STACKS.length);
  const leaked = nestedStackResources.flatMap((resource) => {
    if (!isRecord(resource) || !isRecord(resource.Properties)) return [];
    const passed = resource.Properties.Parameters;
    if (!isRecord(passed)) return [];
    // A nested-stack parameter is stored and shown as plain text, so a NoEcho value must stay
    // in a root resource such as a Secrets Manager secret.
    return Object.values(passed).filter((value) =>
      [...noEchoParameters].some((name) => JSON.stringify(value).includes(`{"Ref":"${name}"}`)));
  });
  expect(leaked).toEqual([]);
});

test('the default deployment has no module stacks', () => {
  expect(moduleStacksOf(synthesizeStack({}))).toEqual([]);
});
