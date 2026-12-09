import type * as cdk from 'aws-cdk-lib';

/**
 * Finds the top-level stack that a nested optional-module stack belongs to (ADR 0141).
 *
 * Names that operators and scripts look up, such as the restore-drill cleanup workflow and the
 * agent analytics database, follow the deployed stack and not the nested stack that holds them.
 *
 * @param stack - Stack or nested stack.
 * @returns The stack itself when it is top-level, otherwise its outermost parent.
 */
export function rootStackOf(stack: cdk.Stack): cdk.Stack {
  let current = stack;
  while (current.nestedStackParent !== undefined) {
    current = current.nestedStackParent;
  }
  return current;
}
