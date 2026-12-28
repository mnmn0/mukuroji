import { expect, test } from 'bun:test'
import type { AiModelGenerationInput } from '../../modules/ai-assistance/application/ports/ai-assistance-ports'
import { createProductionAiModelGateway } from './ai-model-gateway'

/**
 * Creates one gateway input for a model that this deployment does not allow.
 *
 * @returns Bounded generation input.
 */
function createDisallowedModelInput(): AiModelGenerationInput {
  return {
    workspaceId: 'workspace-1',
    modelId: 'not-a-deployment-model',
    task: 'search',
    locale: 'ja',
    promptVersion: 'ai-assistance-v1',
    request: { task: 'search', locale: 'ja', query: '未完了の項目' },
    promptContext: 'Visible search catalog.',
    citations: [],
    allowedValues: {
      assigneeUserIds: [],
      creatorUserIds: [],
      teamIds: [],
      projectIds: [],
      workItemTypeIds: [],
      customFieldIds: [],
      relationIds: [],
      statuses: ['todo'],
      workItemEndpoints: [],
    },
    traceId: 'trace-1',
    maxOutputTokens: 1_000,
    timeoutMs: 100,
    async onProviderDispatch() {},
  }
}

test('the lazily loaded gateway routes every generation through the provider gateway', async () => {
  let keyLookups = 0
  const gateway = createProductionAiModelGateway({
    async resolveApiKey() {
      keyLookups += 1
      return undefined
    },
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(gateway.generate(createDisallowedModelInput())).rejects.toMatchObject({
      code: 'AiAssistanceModelNotAllowed',
    })
  }
  expect(keyLookups).toBe(0)
})
