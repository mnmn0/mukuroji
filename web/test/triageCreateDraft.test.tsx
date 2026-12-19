import { describe, expect, test } from 'bun:test'
import type { TriageEntry } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTranslator } from '../src/shared/i18n/i18n'
import { triageEntryFixtures } from '../src/triage/fixtures'
import { draftTriageAcceptanceCriteria } from '../src/triage/model/acceptanceCriteriaDraft'
import { resolveTriageAgentDelegation, type TriageAgentDelegationInput } from '../src/triage/model/agentDelegation'
import { AiTriageDraftFields } from '../src/features/ai-assistance/ui/AiTriageDraftComposer'
import { TriageAgentDelegationNotice } from '../src/triage/ui/TriageAgentDelegation'
import { teamWorkItemConfigurationFixture } from '../src/work-items/fixtures'
import { resolveWorkItemTypes } from '../src/work-items/model/workItemDisplay'

const t = createTranslator('en')

/**
 * Returns a fixture entry with the given body and source kind.
 *
 * @param body - Request body preview.
 * @param overrides - Fields to replace.
 * @returns A mutable entry.
 */
function entryWith(body: string, overrides: Partial<TriageEntry> = {}): TriageEntry {
  const entry = triageEntryFixtures[0]
  if (!entry) throw new Error('Expected a triage fixture.')
  return { ...structuredClone(entry), ...overrides, sourcePreview: { ...entry.sourcePreview, title: 'Export fails', body } }
}

describe('triage acceptance criteria draft', () => {
  test('turns each listed line of the request into one criterion', () => {
    const body = [
      'Exports stopped working yesterday.',
      '- CSV export finishes',
      '* [ ] The file opens in Excel',
      '1. Totals match the screen',
      '2）日付が JST で出る',
      '① 既存のエクスポートは消えない',
      '- CSV export finishes',
      '10.5% of rows are missing',
    ].join('\n')
    expect(draftTriageAcceptanceCriteria(entryWith(body), t)).toEqual([
      'CSV export finishes',
      'The file opens in Excel',
      'Totals match the screen',
      '日付が JST で出る',
      '既存のエクスポートは消えない',
    ])
  })

  test('names the request when it has no list', () => {
    expect(draftTriageAcceptanceCriteria(entryWith('Label: value\nAnother: answer'), t)).toEqual([
      'What "Export fails" asked for is done, and the requester can check it',
    ])
  })

  test('asks a failed run to finish, and drafts nothing from a hidden body', () => {
    const run = entryWith('', { source: { kind: 'agent-run', sourceId: 'run-1' } })
    expect(draftTriageAcceptanceCriteria(run, t)).toEqual([t('triage.criteria.draft.agentRun')])
    const hidden = entryWith('- Secret', {
      permission: { ...entryWith('').permission, visibility: 'metadata-only' },
    })
    expect(draftTriageAcceptanceCriteria(hidden, t)).toEqual([])
  })

  test('needs a space after an ASCII bullet, but not after a Japanese one', () => {
    const body = ['-5 °C で保存する', '*.csv だけ出す', '+1 の件', '・合計が合う', '- 日付が出る'].join('\n')
    expect(draftTriageAcceptanceCriteria(entryWith(body), t)).toEqual(['合計が合う', '日付が出る'])
  })

  test('keeps at most the Work Item limit of criteria', () => {
    const body = Array.from({ length: 25 }, (_, index) => `- Criterion ${index}`).join('\n')
    expect(draftTriageAcceptanceCriteria(entryWith(body), t)).toHaveLength(20)
  })
})

const configuration = teamWorkItemConfigurationFixture
const workItemTypeId = resolveWorkItemTypes(configuration)[0]?.id ?? ''
const base: TriageAgentDelegationInput = {
  settings: { acceptNewRuns: true, readyStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false },
  configuration,
  workItemTypeId,
  acceptanceCriteria: [],
  customFieldValues: {},
}

describe('triage agent delegation', () => {
  test('is ready when the initial status is a candidate', () => {
    expect(resolveTriageAgentDelegation(base)).toMatchObject({ kind: 'ready', initialStatus: { id: 'backlog' } })
  })

  test('needs one move when the Team chose another Ready status', () => {
    const result = resolveTriageAgentDelegation({ ...base, settings: { ...base.settings, readyStatusIds: ['ready'] } })
    expect(result).toMatchObject({ kind: 'afterMove', initialStatus: { id: 'backlog' }, readyStatus: { id: 'ready' } })
  })

  test('lists every reason, and counts drafted or field criteria', () => {
    const settings = {
      acceptNewRuns: false, readyStatusIds: [], requireAcceptanceCriteria: true, acceptanceCriteriaFieldId: 'customer-impact', requireOriginReview: false,
    }
    expect(resolveTriageAgentDelegation({ ...base, settings })).toMatchObject({
      kind: 'blocked',
      reasons: ['notAcceptingRuns', 'noAcceptanceCriteria'],
    })
    const enabled = { ...settings, acceptNewRuns: true }
    expect(resolveTriageAgentDelegation({ ...base, settings: enabled, acceptanceCriteria: ['Export finishes'] }).kind).toBe('ready')
    expect(resolveTriageAgentDelegation({ ...base, settings: enabled, customFieldValues: { 'customer-impact': 'Done' } }).kind).toBe('ready')
    expect(resolveTriageAgentDelegation({ ...base, settings: enabled, customFieldValues: { 'customer-impact': null } }).kind).toBe('blocked')
  })

  test('names the unchecked external request when the Team requires a check of its text', () => {
    const settings = { ...base.settings, requireOriginReview: true }
    const external = { kind: 'external-request', channel: 'form' } as const
    expect(resolveTriageAgentDelegation({ ...base, settings, origin: external }))
      .toMatchObject({ kind: 'blocked', reasons: ['originUnreviewed'] })
    // A member's request, or a Team that does not require the check, can go to an agent.
    expect(resolveTriageAgentDelegation({ ...base, settings, origin: { kind: 'member' } }).kind).toBe('ready')
    expect(resolveTriageAgentDelegation({ ...base, settings }).kind).toBe('ready')
    expect(resolveTriageAgentDelegation({ ...base, origin: external }).kind).toBe('ready')
  })

  test('stops at a Ready status that requires a field the new Work Item leaves empty', () => {
    const settings = { ...base.settings, readyStatusIds: ['ready'] }
    /**
     * Returns the fixture configuration with the given requirements on the Ready status.
     *
     * @param status - Required built-in fields and custom field IDs to set on the `ready` status.
     * @returns A configuration whose `ready` status requires those fields.
     */
    const requiring = (status: { requiredFields?: ('due-date' | 'acceptance-criteria')[], requiredCustomFieldIds?: string[] }) => ({
      ...configuration,
      workflow: {
        ...configuration.workflow,
        statuses: configuration.workflow.statuses.map((candidate) =>
          candidate.id === 'ready' ? { ...candidate, ...status } : candidate),
      },
    })
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: requiring({ requiredFields: ['due-date'] }) }))
      .toMatchObject({ kind: 'blocked', reasons: ['readyStatusRequirements'] })
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: requiring({ requiredFields: ['due-date'] }), hasDueDate: true }).kind)
      .toBe('afterMove')
    const criteria = requiring({ requiredFields: ['acceptance-criteria'] })
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: criteria }).kind).toBe('blocked')
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: criteria, acceptanceCriteria: ['Export finishes'] }).kind)
      .toBe('afterMove')
    const field = requiring({ requiredCustomFieldIds: ['customer-impact'] })
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: field }).kind).toBe('blocked')
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: field, customFieldValues: { 'customer-impact': 'High' } }).kind)
      .toBe('afterMove')
  })

  test('moves to another Ready status when the first one requires an empty field', () => {
    const settings = { ...base.settings, readyStatusIds: ['ready', 'queued'] }
    const workflow = configuration.workflow
    const twoReady = {
      ...configuration,
      workflow: {
        ...workflow,
        statuses: [
          ...workflow.statuses.map((status) => status.id === 'ready' ? { ...status, requiredFields: ['due-date' as const] } : status),
          { id: 'queued', name: 'Queued', category: 'unstarted' as const, sortOrder: 6 },
        ],
        transitions: [...workflow.transitions, { fromStatusId: 'backlog', toStatusId: 'queued' }],
      },
    }
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: twoReady }))
      .toMatchObject({ kind: 'afterMove', readyStatus: { id: 'queued' } })
  })

  test('stops when the routed status requires a field the draft leaves empty', () => {
    const settings = { ...base.settings, readyStatusIds: ['ready'] }
    const routedRequiring = {
      ...configuration,
      workflow: {
        ...configuration.workflow,
        statuses: configuration.workflow.statuses.map((status) =>
          status.id === 'ready' ? { ...status, requiredFields: ['acceptance-criteria' as const] } : status),
      },
    }
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: routedRequiring, routedWorkflowStatusId: 'ready' }))
      .toMatchObject({ kind: 'blocked', reasons: ['startStatusRequirements'] })
    expect(resolveTriageAgentDelegation({
      ...base, settings, configuration: routedRequiring, routedWorkflowStatusId: 'ready', acceptanceCriteria: ['Export finishes'],
    }).kind).toBe('ready')
  })

  test('names who may create in a restricted routed status or make a restricted move', () => {
    const settings = { ...base.settings, readyStatusIds: ['ready'] }
    /**
     * Returns the fixture configuration with roles on the transition from Backlog to Ready.
     *
     * @param roles - Roles allowed to enter Ready from Backlog.
     * @returns A configuration whose only way into Ready is restricted to those roles.
     */
    const restricted = (roles: ('project-manager' | 'assignee')[]) => ({
      ...configuration,
      workflow: {
        ...configuration.workflow,
        transitions: configuration.workflow.transitions.map((transition) =>
          transition.toStatusId === 'ready' ? { ...transition, allowedActorRoles: roles } : transition),
      },
    })
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: restricted(['assignee']) }))
      .toMatchObject({ kind: 'afterMove', moveRoles: ['assignee'] })
    expect(resolveTriageAgentDelegation({ ...base, settings, configuration: restricted(['assignee']), routedWorkflowStatusId: 'ready' }))
      .toMatchObject({ kind: 'blocked', reasons: ['startStatusRestricted'] })
    expect(resolveTriageAgentDelegation({
      ...base, settings, configuration: restricted(['project-manager', 'assignee']), routedWorkflowStatusId: 'ready',
    })).toMatchObject({ kind: 'ready', createRoles: ['project-manager'] })
  })

  test('starts from the status a form routed the request to when the workflow has it', () => {
    const settings = { ...base.settings, readyStatusIds: ['ready'] }
    expect(resolveTriageAgentDelegation({ ...base, settings, routedWorkflowStatusId: 'ready' }))
      .toMatchObject({ kind: 'ready', initialStatus: { id: 'ready' } })
    expect(resolveTriageAgentDelegation({ ...base, settings, routedWorkflowStatusId: 'active' }))
      .toMatchObject({ kind: 'blocked', reasons: ['initialStatusNotCandidate'] })
    expect(resolveTriageAgentDelegation({ ...base, settings, routedWorkflowStatusId: 'missing' }))
      .toMatchObject({ kind: 'afterMove', initialStatus: { id: 'backlog' } })
  })

  test('offers a retry when the settings could not be read', () => {
    const withRetry = renderToStaticMarkup(<TriageAgentDelegationNotice onRetry={() => undefined} state={{ kind: 'unavailable' }} t={t} />)
    expect(withRetry).toContain(t('triage.agent.unavailable'))
    expect(withRetry).toContain(`>${t('triage.agent.retry')}</button>`)
  })

  test('shows the reasons with the starting status', () => {
    const markup = renderToStaticMarkup(
      <TriageAgentDelegationNotice
        state={{ kind: 'resolved', delegation: resolveTriageAgentDelegation({ ...base, settings: { ...base.settings, acceptNewRuns: false } }) }}
        t={t}
      />,
    )
    expect(markup).toContain(t('triage.agent.blocked'))
    expect(markup).toContain(t('triage.agent.blocked.notAcceptingRuns'))
  })

  test('names who may make a restricted move', () => {
    const markup = renderToStaticMarkup(
      <TriageAgentDelegationNotice
        state={{
          kind: 'resolved',
          delegation: {
            kind: 'afterMove',
            initialStatus: { id: 'backlog', name: 'Backlog', category: 'backlog', sortOrder: 0 },
            readyStatus: { id: 'ready', name: 'Ready', category: 'unstarted', sortOrder: 1 },
            moveRoles: ['assignee'],
          },
        }}
        t={t}
      />,
    )
    expect(markup).toContain('Only Assignee can move it to &quot;Ready&quot;.')
  })
})

describe('AI triage draft acceptance criteria', () => {
  test('lists each suggested criterion with its reason', () => {
    const markup = renderToStaticMarkup(
      <AiTriageDraftFields
        citations={[]}
        draft={{
          kind: 'triage',
          customFields: [],
          acceptanceCriteria: [{
            value: 'Exports finish again',
            reason: 'The request says exports stopped.',
            confidence: 'high',
            citationIds: ['citation-1'],
          }],
        }}
        t={t}
      />,
    )
    expect(markup).toContain(t('ai.triage.field.acceptanceCriterion').replace('{number}', '1'))
    expect(markup).toContain('Exports finish again')
    expect(markup).toContain('The request says exports stopped.')
  })
})
