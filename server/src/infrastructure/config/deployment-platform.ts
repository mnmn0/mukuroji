/** Platforms a Mukuroji deployment can run on, selected by `MUKUROJI_PLATFORM`. */
export const deploymentPlatforms = ['aws', 'onprem'] as const

/**
 * Platform the server runs on: `aws` is the CDK deployment, `onprem` is the Helm deployment.
 */
export type DeploymentPlatform = typeof deploymentPlatforms[number]

/** Message used when `MUKUROJI_PLATFORM` names an unknown platform. */
export const DEPLOYMENT_PLATFORM_MESSAGE = 'MUKUROJI_PLATFORM must be aws or onprem.'

/**
 * Parses the configured deployment platform. A missing or blank value selects `aws`.
 *
 * @param value - Raw `MUKUROJI_PLATFORM` text.
 * @returns The selected platform, or `undefined` when the value names no known platform.
 */
export function parseDeploymentPlatform(value: string | undefined): DeploymentPlatform | undefined {
  const normalized = value?.trim() || 'aws'
  return deploymentPlatforms.find((platform) => platform === normalized)
}

/**
 * Reads the deployment platform without validating the rest of the server configuration.
 *
 * Client factories call this on every construction, so an unrelated configuration problem does not
 * stop a client from being created where it could be before the platform switch existed.
 *
 * @param environment - Environment map that holds `MUKUROJI_PLATFORM`.
 * @returns The selected platform.
 * @throws TypeError when `MUKUROJI_PLATFORM` names an unknown platform.
 */
export function readDeploymentPlatform(
  environment: Readonly<Record<string, string | undefined>>,
): DeploymentPlatform {
  const platform = parseDeploymentPlatform(environment.MUKUROJI_PLATFORM)
  if (!platform) throw new TypeError(DEPLOYMENT_PLATFORM_MESSAGE)
  return platform
}
