import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AiAssistanceGeneration } from '@mukuroji/contracts'
import type { AiAssistanceController } from '../src/features/ai-assistance/mutations/useAiAssistanceController'
import { aiTriageGenerationFixture } from '../src/features/ai-assistance/fixtures'
import { createTranslator } from '../src/shared/i18n/i18n'
import { triageEntryFixtures } from '../src/triage/fixtures'
import { createTriageEntryView } from '../src/triage/model/triageView'
import { TriageEntryDetail } from '../src/triage/ui/TriageEntryDetail'

const aiController: AiAssistanceController = {
  cancelGeneration: () => undefined,
  decide: async () => undefined,
  generate: async () => aiTriageGenerationFixture,
  generation: aiTriageGenerationFixture,
  isDecisionPending: false,
  isFeedbackPending: false,
  isGenerating: false,
  reset: () => undefined,
  revalidateGeneration: async () => undefined,
  sendFeedback: async () => undefined,
}

describe('TriageEntryDetail', () => {
  beforeEach(() => {
    // Keep the fixed AI fixtures within their retention window.
    setSystemTime(new Date('2026-08-26T00:00:00.000Z'))
  })

  afterEach(() => {
    setSystemTime()
  })

  test('renders source trace and safe action forms for full visibility', () => {
    const entry = triageEntryFixtures[0]
    if (!entry) throw new Error('Expected a triage fixture.')
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={aiController}
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView(entry)}
        onBack={() => undefined}
      />,
    )

    expect(html).toContain('Workspace provisioning blocks customer launch')
    expect(html).toContain('Open original source')
    expect(html).toContain('rel="noreferrer noopener"')
    expect(html).toContain('Create')
    expect(html).toContain('Change owner and project')
    expect(html).toContain('Ask for details')
    expect(html).toContain('data-testid="ai-triage-composer"')
    expect(html).toContain('Unblock customer Workspace provisioning')
    expect(html).toContain('Provisioning intake source')
  })

  test('does not render source body, email, routing, or reply action for metadata-only access', () => {
    const entry = triageEntryFixtures[1]
    if (!entry) throw new Error('Expected a triage fixture.')
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={aiController}
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView(entry)}
        onBack={() => undefined}
      />,
    )

    expect(html).not.toContain('This body must not be rendered')
    expect(html).not.toContain('Billing mailbox default route')
    expect(html).not.toContain('Ask for details')
    expect(html).not.toContain('data-testid="ai-triage-composer"')
    expect(html).not.toContain('Unblock customer Workspace provisioning')
    expect(html).not.toContain('Provisioning intake source')
    expect(html).toContain('Metadata only')
  })

  test('does not leak denied source title or body into the detail DOM', () => {
    const entry = triageEntryFixtures[3]
    if (!entry) throw new Error('Expected a triage fixture.')
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={aiController}
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView(entry)}
        onBack={() => undefined}
      />,
    )

    expect(html).not.toContain('This denied title must never render')
    expect(html).not.toContain('This denied body must never render')
    expect(html).not.toContain('data-testid="ai-triage-composer"')
    expect(html).not.toContain('Unblock customer Workspace provisioning')
    expect(html).not.toContain('Provisioning intake source')
    expect(html).toContain('Source unavailable')
    expect(html).toContain('No actions are available')
  })

  test('keeps a queue back action when a deep-linked entry is unavailable', () => {
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        errorMessage="Entry unavailable"
        locale="en"
        onBack={() => undefined}
        t={createTranslator('en')}
        teamId="core-team"
        view={undefined}
      />,
    )

    expect(html).toContain('Entry unavailable')
    expect(html).toContain('Back to list')
  })

  test('does not enable Work Item creation before the Team configuration loads', () => {
    const entry = triageEntryFixtures[0]
    if (!entry) throw new Error('Expected a triage fixture.')
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView({
          ...entry,
          capabilities: {
            ...entry.capabilities,
            canAcceptCreate: true,
            canAcceptLink: false,
          },
        })}
        onBack={() => undefined}
      />,
    )

    const acceptLabel = createTranslator('en')('triage.decision.create')
    const acceptButton = html.match(new RegExp(`<button[^>]*>${acceptLabel} `))?.[0]
    expect(acceptButton).toBeDefined()
    expect(acceptButton).toContain('disabled=""')
  })

  test('does not offer assignee-only adoption without Assign capability', () => {
    const entry = triageEntryFixtures[0]
    if (!entry) throw new Error('Expected a triage fixture.')
    const content = aiTriageGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'triage') {
      throw new Error('Triage fixture must stay available.')
    }
    const assigneeOnlyGeneration: AiAssistanceGeneration = {
      ...aiTriageGenerationFixture,
      content: {
        ...content,
        draft: {
          assigneeUserId: content.draft.assigneeUserId,
          customFields: [],
          kind: 'triage',
        },
      },
    }
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={{
          ...aiController,
          generation: assigneeOnlyGeneration,
        }}
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView({
          ...entry,
          capabilities: {
            ...entry.capabilities,
            canAcceptCreate: true,
            canAssign: false,
          },
        })}
        onBack={() => undefined}
      />,
    )

    expect(html).toContain('member-ada')
    expect(html).not.toContain('Use in Accept / Assign form')
  })

  test('does not offer adoption when the proposed project is not visible', () => {
    const entry = triageEntryFixtures[0]
    if (!entry) throw new Error('Expected a triage fixture.')
    const content = aiTriageGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'triage' || !content.draft.projectId) {
      throw new Error('Triage fixture must include a project proposal.')
    }
    const invisibleProjectGeneration: AiAssistanceGeneration = {
      ...aiTriageGenerationFixture,
      content: {
        ...content,
        draft: {
          ...content.draft,
          projectId: {
            ...content.draft.projectId,
            value: 'invisible-project',
          },
        },
      },
    }
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={{
          ...aiController,
          generation: invisibleProjectGeneration,
        }}
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView(entry)}
        visibleProjectIds={['launch-readiness']}
        onBack={() => undefined}
      />,
    )

    expect(html).toContain('invisible-project')
    expect(html).not.toContain('Use in Accept / Assign form')
  })

  test('does not offer adoption for an assignee outside the proposed Project directory', () => {
    const entry = triageEntryFixtures[0]
    if (!entry) throw new Error('Expected a triage fixture.')
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={aiController}
        eligibleAssigneeIdsByProject={new Map([
          ['launch-readiness', new Set(['member-eligible'])],
          ['launch-support', new Set(['member-ada'])],
        ])}
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView(entry)}
        visibleProjectIds={['launch-readiness', 'launch-support']}
        onBack={() => undefined}
      />,
    )

    expect(html).toContain('member-ada')
    expect(html).not.toContain('Use in Accept / Assign form')
  })

  test('keeps the AI composer startable while a parent operation fence is active', () => {
    const entry = triageEntryFixtures[0]
    if (!entry) throw new Error('Expected a triage fixture.')
    const generateLabel = createTranslator('en')('ai.triage.generate')
    const html = renderToStaticMarkup(
      <TriageEntryDetail
        accessToken="access-token"
        aiAssistanceController={aiController}
        isAiOperationPending
        locale="en"
        t={createTranslator('en')}
        teamId="core-team"
        view={createTriageEntryView(entry)}
        onBack={() => undefined}
      />,
    )

    const generateButton = html.match(
      new RegExp(`<button[^>]*>${generateLabel}</button>`),
    )?.[0]
    expect(generateButton).toBeDefined()
    expect(generateButton).not.toContain('disabled=""')
    expect(html).toContain('disabled="" type="button">Change owner and project')
  })
})
