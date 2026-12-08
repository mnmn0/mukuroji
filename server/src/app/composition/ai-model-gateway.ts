import type { AiModelGateway } from '../../modules/ai-assistance'
import {
  createMastraBedrockAiModelGateway,
  type MastraBedrockAiModelGatewayOptions,
} from '../../modules/ai-assistance/adapter-out/mastra/mastra-bedrock-ai-model-gateway'
import {
  createRoutingAiModelGateway,
  type RoutingAiModelGatewayOptions,
} from '../../modules/ai-assistance/adapter-out/providers/routing-ai-model-gateway'

/** Settings the AI runtime resolves before it builds the provider gateway. */
export interface ProductionAiModelGatewayInput {
  /** Bedrock gateway settings; absent when only external providers are configured. */
  readonly bedrock?: MastraBedrockAiModelGatewayOptions
  /** Decrypts the Workspace key for one external provider, or undefined when none is registered. */
  readonly resolveApiKey: RoutingAiModelGatewayOptions['resolveApiKey']
}

/** Builds the provider gateway that sends generations to Bedrock, Claude API, or OpenAI. */
export type ProductionAiModelGatewayFactory = (
  input: ProductionAiModelGatewayInput,
) => AiModelGateway

/**
 * Creates the production provider-routing gateway with the provider SDKs.
 *
 * This file is the only composition path that links Mastra and the provider SDKs. Only the
 * API runtime passes it to the dependency graph, so worker bundles that reuse the API
 * dependencies stay free of those SDKs.
 *
 * @param input - Bedrock settings and the Workspace key resolver.
 * @returns Provider-routing AI model gateway.
 */
export const createProductionAiModelGateway: ProductionAiModelGatewayFactory = (input) =>
  createRoutingAiModelGateway({
    ...(input.bedrock === undefined
      ? {}
      : { bedrock: createMastraBedrockAiModelGateway(input.bedrock) }),
    resolveApiKey: input.resolveApiKey,
  })
