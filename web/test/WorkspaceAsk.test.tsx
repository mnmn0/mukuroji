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
