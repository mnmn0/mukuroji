import { describe, expect, test } from 'bun:test'
import { parseAiAssistanceGenerationResponse } from '../src/features/ai-assistance/api/generationResponse'
import {
  aiPlanningGenerationFixture,
  aiSearchGenerationFixture,
  aiSummaryGenerationFixture,
  aiTriageGenerationFixture,
} from '../src/features/ai-assistance/fixtures'

describe('AI assistance generation response boundary', () => {
  /** Rejects unknown nested response fields before they can enter React state. */
  test('rejects unknown generation fields instead of retaining raw payloads', () => {
    const content = aiSearchGenerationFixture.content
    if (content.availability !== 'available') {
      throw new Error('Search fixture must stay available.')
    }

    const response = {
      ...aiSearchGenerationFixture,
      content: {
        ...content,
        unexpected: { nested: 'x'.repeat(100_000) },
      },
    }

    expect(() => parseAiAssistanceGenerationResponse(response, 'search')).toThrow(
      'AI assistance API returned an invalid response.',
    )
  })

  /** Keeps suggested acceptance criteria and rejects ones without a known citation. */
  test('accepts triage acceptance criteria that cite a supplied source', () => {
    const content = aiTriageGenerationFixture.content
    const criterion = {
      value: 'Customers can finish provisioning',
      reason: 'The source says provisioning blocks the launch.',
      confidence: 'high',
      citationIds: ['citation-triage-1'],
    }
    /**
     * Builds a generation response whose triage draft suggests the one criterion with these citations.
     *
     * @param citationIds - Citation IDs the criterion refers to.
     * @returns The generation response fixture.
     */
    const withCriteria = (citationIds: string[]) => ({
      ...aiTriageGenerationFixture,
      content: { ...content, draft: { ...content.draft, acceptanceCriteria: [{ ...criterion, citationIds }] } },
    })

    const parsed = parseAiAssistanceGenerationResponse(withCriteria(['citation-triage-1']), 'triage')
    if (parsed.content.availability !== 'available' || parsed.content.draft.kind !== 'triage') {
      throw new Error('Expected an available triage draft.')
    }
    expect(parsed.content.draft.acceptanceCriteria).toEqual([criterion])
    expect(() => parseAiAssistanceGenerationResponse(withCriteria(['citation-missing']), 'triage')).toThrow(
      'AI assistance API returned an invalid response.',
    )
  })

  /** Rejects a Planning response whose combined rows would overwhelm the review UI. */
  test('rejects an oversized aggregate Planning draft', () => {
    const content = aiPlanningGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'planning') {
      throw new Error('Planning fixture must stay available.')
    }

    const subtask = content.draft.subtasks[0]
    if (!subtask) {
      throw new Error('Planning fixture must include a subtask.')
    }

    const response = {
      ...aiPlanningGenerationFixture,
      content: {
        ...content,
        draft: {
          ...content.draft,
          subtasks: Array.from({ length: 50 }, (_, index) => ({
            ...subtask,
            description: 'x'.repeat(6_000),
            id: `subtask-${index}`,
          })),
        },
      },
    }

    expect(() => parseAiAssistanceGenerationResponse(response, 'planning')).toThrow(
      'AI assistance API returned an invalid response.',
    )
  })

  /** Rejects response envelopes whose expiry is not a coherent future retention boundary. */
  test('rejects expired and incoherent retention windows', () => {
    const content = aiSearchGenerationFixture.content
    if (content.availability !== 'available') {
      throw new Error('Search fixture must stay available.')
    }

    const now = Date.now()
    const createdAt = new Date(now - 60_000).toISOString()
    const expired = {
      ...aiSearchGenerationFixture,
      createdAt,
      expiresAt: new Date(now - 1).toISOString(),
    }
    const incoherent = {
      ...aiSearchGenerationFixture,
      createdAt,
      expiresAt: new Date(now - 1).toISOString(),
    }

    expect(() => parseAiAssistanceGenerationResponse(expired, 'search')).toThrow(
      'AI assistance API returned an invalid response.',
    )
    expect(() => parseAiAssistanceGenerationResponse({
      ...incoherent,
      expiresAt: new Date(now - 120_000).toISOString(),
    }, 'search')).toThrow(
      'AI assistance API returned an invalid response.',
    )
  })

  /** Accepts an expired server withholding without reintroducing retained content. */
  test('accepts a retention-expired withholding envelope', () => {
    const now = Date.now()
    const withheld = {
      ...aiSearchGenerationFixture,
      createdAt: new Date(now - 120_000).toISOString(),
      expiresAt: new Date(now - 60_000).toISOString(),
      content: {
        availability: 'withheld',
        reasonCode: 'retention-expired',
      },
    }

    expect(parseAiAssistanceGenerationResponse(withheld, 'search', now).content).toEqual({
      availability: 'withheld',
      reasonCode: 'retention-expired',
    })
  })

  /** Trusts the server's withholding reason even when the browser clock is behind. */
  test('accepts server-authoritative retention withholding before the local deadline', () => {
    const now = Date.now()
    const withheld = {
      ...aiSearchGenerationFixture,
      createdAt: new Date(now - 120_000).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      content: {
        availability: 'withheld',
        reasonCode: 'retention-expired',
      },
    }

    expect(parseAiAssistanceGenerationResponse(withheld, 'search', now).content).toEqual({
      availability: 'withheld',
      reasonCode: 'retention-expired',
    })
  })

  /** Rejects control characters that the downstream collaboration boundary cannot persist. */
  test('rejects unsafe control characters in Summary claims', () => {
    const content = aiSummaryGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'summary') {
      throw new Error('Summary fixture must stay available.')
    }

    const response = {
      ...aiSummaryGenerationFixture,
      content: {
        ...content,
        draft: {
          ...content.draft,
          overview: {
            ...content.draft.overview,
            text: 'Visible claim\u0000with an unsafe character',
          },
        },
      },
    }

    expect(() => parseAiAssistanceGenerationResponse(response, 'summary')).toThrow(
      'AI assistance API returned an invalid response.',
    )
  })
})
