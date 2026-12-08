import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import type * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * Grants KMS key actions to a principal in an optional-module nested stack (ADR 0141).
 *
 * `IKey.grants` names the principal in the key policy as well. For a principal in a nested
 * stack, that makes the root key wait for the nested stack, which already waits for the
 * key: a dependency cycle. The key policy already lets the account's IAM policies grant
 * access, so the statement goes on the principal's own policy only.
 *
 * @param key - Root-stack key.
 * @param grantee - Principal in the nested stack.
 * @param actions - KMS actions to allow on the key.
 * @returns The identity-policy grant.
 */
export function grantKeyActionsToModulePrincipal(
  key: kms.IKey,
  grantee: iam.IGrantable,
  ...actions: string[]
): iam.Grant {
  return iam.Grant.addToPrincipal({ grantee, actions, resourceArns: [key.keyArn] });
}

/**
 * Grants read access to a root-stack secret to a principal in an optional-module nested stack.
 *
 * Mirrors `ISecret.grantRead` with identity-policy statements only, so a secret encrypted
 * with a customer-managed key does not put the nested principal into the key policy (see
 * `grantKeyActionsToModulePrincipal`). Decryption stays limited to calls made through
 * Secrets Manager.
 *
 * @param secret - Root-stack secret.
 * @param grantee - Principal in the nested stack.
 * @returns The identity-policy grant for the secret.
 */
export function grantSecretReadToModulePrincipal(
  secret: secretsmanager.ISecret,
  grantee: iam.IGrantable,
): iam.Grant {
  const grant = iam.Grant.addToPrincipal({
    grantee,
    actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
    resourceArns: [secret.secretArn],
  });
  if (secret.encryptionKey) {
    grant.combine(iam.Grant.addToPrincipal({
      grantee,
      actions: ['kms:Decrypt'],
      resourceArns: [secret.encryptionKey.keyArn],
      conditions: {
        StringEquals: {
          'kms:ViaService': `secretsmanager.${cdk.Stack.of(secret).region}.amazonaws.com`,
        },
      },
    }));
  }
  return grant;
}
