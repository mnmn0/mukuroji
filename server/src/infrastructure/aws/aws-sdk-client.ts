/** Constructor of one AWS SDK v3 service client, such as `S3Client`. */
type AwsSdkClientConstructor<TClient, TConfig> = new (...configuration: [] | [TConfig]) => TClient

/**
 * Creates an AWS SDK service client other than DynamoDB.
 *
 * Outside `server/src/infrastructure/aws/`, server code builds AWS SDK clients only through this
 * function and `createDynamoDbSdkClient`, so the platform switch has one place to change how
 * clients are built. `scripts/check-aws-sdk-client-construction.ts` enforces this.
 * The settings are used as given on every platform.
 *
 * @param Client - AWS SDK client class to construct.
 * @param config - SDK settings such as region, endpoint, and request handler.
 * @returns The constructed client.
 */
export function createAwsSdkClient<TClient, TConfig>(
  Client: AwsSdkClientConstructor<TClient, TConfig>,
  config: NoInfer<TConfig>,
): TClient {
  return new Client(config)
}
