/** Constructor of one AWS SDK v3 service client, such as `S3Client`. */
type AwsSdkClientConstructor<TClient, TConfig> = new (...configuration: [] | [TConfig]) => TClient

/** Settings the onprem process entry adds to one client class, by constructor. */
const onpremClientSettings = new Map<unknown, Readonly<Record<string, unknown>>>()

/**
 * Registers settings that every client of one class gets on the onprem platform, such as
 * path-style S3 URLs.
 *
 * Only the onprem process entry calls this, once at startup, so AWS Lambdas never bundle or apply
 * these settings.
 *
 * @param Client - AWS SDK client class.
 * @param settings - Settings that override what the caller passes.
 */
export function registerOnpremAwsSdkClientSettings<TClient, TConfig>(
  Client: AwsSdkClientConstructor<TClient, TConfig>,
  settings: NoInfer<Partial<TConfig>> & Readonly<Record<string, unknown>>,
): void {
  onpremClientSettings.set(Client, settings)
}

/**
 * Creates an AWS SDK service client other than DynamoDB.
 *
 * Outside `server/src/infrastructure/aws/`, server code builds AWS SDK clients only through this
 * function and `createDynamoDbSdkClient`, so the platform switch has one place to change how
 * clients are built. `scripts/check-aws-sdk-client-construction.ts` enforces this.
 * The settings are used as given, plus the ones the onprem entry registered for the class.
 *
 * @param Client - AWS SDK client class to construct.
 * @param config - SDK settings such as region, endpoint, and request handler.
 * @returns The constructed client.
 */
export function createAwsSdkClient<TClient, TConfig>(
  Client: AwsSdkClientConstructor<TClient, TConfig>,
  config: NoInfer<TConfig>,
): TClient {
  return new Client({ ...config, ...onpremClientSettings.get(Client) })
}
