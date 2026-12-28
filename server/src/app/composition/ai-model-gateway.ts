import type { AiModelGateway } from '../../modules/ai-assistance'
import type {
  MastraBedrockAiModelGatewayOptions,
} from '../../modules/ai-assistance/adapter-out/mastra/mastra-bedrock-ai-model-gateway'
import type {
  RoutingAiModelGatewayOptions,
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
 * The SDKs are loaded with a dynamic import on the first generation. Mastra, the Claude API
 * SDK, and the OpenAI SDK are about a third of the API bundle, and evaluating them on every
 * Lambda cold start slowed requests that never generate anything.
 *
 * @param input - Bedrock settings and the Workspace key resolver.
 * @returns Provider-routing AI model gateway.
 */
export const createProductionAiModelGateway: ProductionAiModelGatewayFactory = (input) => {
  let gateway: Promise<AiModelGateway> | undefined
  return {
    /**
     * Loads the provider gateway once, then forwards the generation to it.
     *
     * @param generationInput - Authorized and bounded model request.
     * @returns Strict structured draft and usage metadata.
     */
    async generate(generationInput) {
      const loading = gateway ?? loadProductionAiModelGateway(input)
      gateway = loading
      let loaded: AiModelGateway
      try {
        loaded = await loading
      } catch (error) {
        // A failed load must not stay cached, so the next generation retries it.
        if (gateway === loading) gateway = undefined
        throw error
      }
      return await loaded.generate(generationInput)
    },
  }
}

/**
 * Imports the provider SDK adapters and builds the routing gateway.
 *
 * @param input - Bedrock settings and the Workspace key resolver.
 * @returns Provider-routing AI model gateway.
 */
async function loadProductionAiModelGateway(
  input: ProductionAiModelGatewayInput,
): Promise<AiModelGateway> {
  const [{ createMastraBedrockAiModelGateway }, { createRoutingAiModelGateway }] =
    await Promise.all([
      import('../../modules/ai-assistance/adapter-out/mastra/mastra-bedrock-ai-model-gateway'),
      import('../../modules/ai-assistance/adapter-out/providers/routing-ai-model-gateway'),
    ])
  return createRoutingAiModelGateway({
    ...(input.bedrock === undefined
      ? {}
      : { bedrock: createMastraBedrockAiModelGateway(input.bedrock) }),
    resolveApiKey: input.resolveApiKey,
  })
}
