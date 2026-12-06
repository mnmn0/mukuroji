import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { isAiAssistanceGeneration } from '../src/features/ai-assistance/model/aiGenerationValidation'
import { parseWorkspaceAskCandidatesResponse, WorkspaceAskApiError } from '../src/features/ai-assistance/api/askCandidates'
import {
  workspaceAskCandidatesFixture,
  workspaceAskEmptyCandidatesFixture,
  workspaceAskGenerationFixture,
  workspaceAskNotFoundGenerationFixture,
} from '../src/features/ai-assistance/workspaceAskFixtures'
import { workspaceAskSearchAnnouncement } from '../src/features/ai-assistance/model/workspaceAskAnnouncement'
import { createAskPath } from '../src/features/ai-assistance/model/askPath'
import { AskWorkspaceView } from '../src/features/ai-assistance/ui/AskWorkspaceView'
import { createTranslator } from '../src/shared/i18n/i18n'

const t = createTranslator('en')

/** Renders the view with no-op handlers. */
function render(props: Partial<Parameters<typeof AskWorkspaceView>[0]> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <AskWorkspaceView
      locale="en"
      onAnswer={() => undefined}
      onQuestionChange={() => undefined}
      onSearch={() => undefined}
      question="When does MK-12 ship?"
      t={t}
      {...props}
      />
    </MemoryRouter>,
  )
}

describe('parseWorkspaceAskCandidatesResponse', () => {
  test('keeps valid candidates', () => {
    expect(parseWorkspaceAskCandidatesResponse(workspaceAskCandidatesFixture)).toEqual(workspaceAskCandidatesFixture)
  })

  test('rejects a link that leaves the app', () => {
    const [first] = workspaceAskCandidatesFixture.candidates
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      candidates: [{ ...first, href: 'https://attacker.example/' }],
    })).toThrow(WorkspaceAskApiError)
  })

  test('rejects an external link to a host other than Slack', () => {
    const [, slack] = workspaceAskCandidatesFixture.candidates
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      candidates: [{ ...slack, externalUrl: 'https://example.com/archives/C1/p1' }],
    })).toThrow(WorkspaceAskApiError)
  })

  test('keeps the flag of a search that stopped early and rejects any other value', () => {
    expect(parseWorkspaceAskCandidatesResponse({ ...workspaceAskEmptyCandidatesFixture, incomplete: true }))
      .toMatchObject({ incomplete: true })
    expect(() => parseWorkspaceAskCandidatesResponse({ ...workspaceAskEmptyCandidatesFixture, incomplete: false }))
      .toThrow(WorkspaceAskApiError)
  })

  test('keeps a GitHub source and rejects a malformed one', () => {
    const github = workspaceAskCandidatesFixture.candidates[2]
    expect(github?.source.type).toBe('github-activity')
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      candidates: [{ ...github, source: { ...github?.source, itemId: '../x' } }],
    })).toThrow(WorkspaceAskApiError)
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      candidates: [{ ...github, externalUrl: 'https://github.com.attacker.example/x' }],
    })).toThrow(WorkspaceAskApiError)
  })

  test('rejects a timeline event with an unreadable time or a link that leaves the app', () => {
    const { timeline } = workspaceAskCandidatesFixture
    const [first] = timeline.events
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      timeline: { ...timeline, events: [{ ...first, at: 'yesterday' }] },
    })).toThrow(WorkspaceAskApiError)
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      timeline: { ...timeline, events: [{ ...first, href: 'https://attacker.example/' }] },
    })).toThrow(WorkspaceAskApiError)
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      timeline: { ...timeline, agentRuns: { count: -1 } },
    })).toThrow(WorkspaceAskApiError)
  })

  test('rejects an unknown source type', () => {
    const [first] = workspaceAskCandidatesFixture.candidates
    expect(() => parseWorkspaceAskCandidatesResponse({
      ...workspaceAskCandidatesFixture,
      candidates: [{ ...first, source: { type: 'project', projectId: 'p', expectedRevision: 1 } }],
    })).toThrow(WorkspaceAskApiError)
  })
})

describe('ask generations', () => {
  test('accepts found and not-found answers', () => {
    expect(isAiAssistanceGeneration(workspaceAskGenerationFixture)).toBe(true)
    expect(isAiAssistanceGeneration(workspaceAskNotFoundGenerationFixture)).toBe(true)
  })

  test('rejects a not-found answer that still has statements', () => {
    expect(isAiAssistanceGeneration({
      ...workspaceAskGenerationFixture,
      content: {
        ...workspaceAskGenerationFixture.content,
        draft: { ...workspaceAskGenerationFixture.content.draft, found: false },
      },
    })).toBe(false)
  })
})

describe('AskWorkspaceView', () => {
  test('lists the sources with a Slack link and offers the AI answer', () => {
    const html = render({ candidates: workspaceAskCandidatesFixture })
    expect(html).toContain('MK-12 ログイン画面の不具合を直す')
    expect(html).toContain('https://example.slack.com/archives/C0123456789/p1764374400000100')
    expect(html).toContain(t('workspaceAsk.answer'))
  })

  test('shows the named Work Item timeline with its recorded time, AI cost, and GitHub link', () => {
    const html = render({ candidates: workspaceAskCandidatesFixture })
    expect(html).toContain('What happened on MK-12')
    expect(html).toContain('4 h 30 min in 4 entries')
    expect(html).toContain('$0.84')
    expect(html).toContain('https://github.com/acme/app/pull/128')
    expect(html).toContain(t('workspaceAsk.candidates.openGitHub'))
  })

  test('shows a cost under a cent as below a cent instead of zero', () => {
    const html = render({
      candidates: {
        ...workspaceAskCandidatesFixture,
        timeline: { ...workspaceAskCandidatesFixture.timeline, agentRuns: { count: 1, estimatedCostUsd: 0.004 } },
      },
    })
    expect(html).toContain('&lt; $0.01')
    expect(html).not.toContain('$0.00')
  })

  test('says when no AI cost of the runs can be shown, without blaming permissions', () => {
    const html = render({
      candidates: {
        ...workspaceAskCandidatesFixture,
        timeline: { ...workspaceAskCandidatesFixture.timeline, agentRuns: { count: 2, costPartial: true } },
      },
    })
    expect(html).toContain(t('workspaceAsk.timeline.costUnavailable'))
  })

  test('lists the sources without the AI answer while the Workspace AI gate is off', () => {
    const html = render({ candidates: workspaceAskCandidatesFixture, canAnswer: false })
    expect(html).toContain('MK-12 ログイン画面の不具合を直す')
    expect(html).toContain(t('workspaceAsk.answer.unavailable'))
    expect(html).not.toContain(`>${t('workspaceAsk.answer')}<`)
  })

  test('does not offer the AI when nothing was found', () => {
    const html = render({ candidates: workspaceAskEmptyCandidatesFixture })
    expect(html).toContain(t('workspaceAsk.candidates.empty'))
    expect(html).not.toContain(t('workspaceAsk.answer'))
  })

  test('says the search stopped early instead of saying nothing was found', () => {
    const html = render({ candidates: { ...workspaceAskEmptyCandidatesFixture, incomplete: true } })
    expect(html).toContain(t('workspaceAsk.candidates.incomplete'))
    expect(html).not.toContain(t('workspaceAsk.candidates.empty'))
    // Shown once; it is announced through the app's live region, not from this inserted text.
    expect(html.split(t('workspaceAsk.candidates.incomplete'))).toHaveLength(2)
    expect(html).not.toContain('role="status"')
  })

  test('keeps the stopped-search note beside the candidates it did find', () => {
    const html = render({ candidates: { ...workspaceAskCandidatesFixture, incomplete: true } })
    expect(html).toMatch(new RegExp(`role="note"[^>]*>${escapeRegExp(t('workspaceAsk.candidates.incomplete'))}<`))
  })

  test('announces an empty or stopped lookup, and stays quiet when sources were found', () => {
    expect(workspaceAskSearchAnnouncement(workspaceAskEmptyCandidatesFixture, t))
      .toBe(t('workspaceAsk.candidates.empty'))
    expect(workspaceAskSearchAnnouncement({ ...workspaceAskEmptyCandidatesFixture, incomplete: true }, t))
      .toBe(t('workspaceAsk.candidates.incomplete'))
    expect(workspaceAskSearchAnnouncement({ ...workspaceAskCandidatesFixture, incomplete: true }, t))
      .toBe(t('workspaceAsk.candidates.incomplete'))
    expect(workspaceAskSearchAnnouncement(workspaceAskCandidatesFixture, t)).toBeUndefined()
  })

  test('shows cited answer statements', () => {
    const html = render({ candidates: workspaceAskCandidatesFixture, generation: workspaceAskGenerationFixture })
    expect(html).toContain('MK-12 は明日のリリースに入る予定です。')
    expect(html).toContain(t('ai.review.openSlack'))
  })

  test('says when the sources do not answer the question', () => {
    const html = render({ candidates: workspaceAskCandidatesFixture, generation: workspaceAskNotFoundGenerationFixture })
    expect(html).toContain(t('workspaceAsk.answer.notFound'))
  })
})

/**
 * Escapes text for use inside a regular expression.
 *
 * @param text - Literal text.
 * @returns The text with regular-expression syntax escaped.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

describe('createAskPath', () => {
  test('opens the empty screen for a blank question and carries a question in the address', () => {
    expect(createAskPath()).toBe('/ask')
    expect(createAskPath('   ')).toBe('/ask')
    expect(createAskPath(' MK-12 & リリース ')).toBe(`/ask?q=${encodeURIComponent('MK-12 & リリース').replace(/%20/g, '+')}`)
  })
})
