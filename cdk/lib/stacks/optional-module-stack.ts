import * as cdk from 'aws-cdk-lib';

/**
 * Creates the nested stack that holds one optional module (ADR 0141).
 *
 * CloudFormation counts at most 500 resources per template. Each optional module keeps its
 * resources in its own nested stack, so turning modules on adds one resource to the root
 * stack instead of the module's whole set. References to the root stack become nested-stack
 * parameters and outputs, which CDK wires on synthesis.
 *
 * @param scope - Root stack that deploys the module.
 * @param id - Stable construct ID of the module stack.
 * @param moduleName - Module name used in the nested stack description.
 * @returns The nested stack to pass to the module's builder as its scope.
 */
export function createOptionalModuleStack(
  scope: cdk.Stack,
  id: string,
  moduleName: string,
): cdk.NestedStack {
  return new cdk.NestedStack(scope, id, {
    description: `Mukuroji optional module: ${moduleName}.`,
  });
}
