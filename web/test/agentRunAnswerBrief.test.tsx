import { describe, expect, test } from 'bun:test'
import { AGENT_SETTINGS_BRIEF_MAX_BYTES } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { agentSettingsFixture } from '../src/features/agent-settings/fixtures'
import { agentRunHandoffReportFixture } from '../src/work-items/agentRunFixtures'
import {
  appendAgentRunAnswerToBrief,
  createAgentRunAnswerBriefEntry,
  createAgentRunAnswerBriefRequest,
} from '../src/work-items/model/agentRunAnswerBrief'
import { AgentRunReportChips } from '../src/work-items/ui/AgentRunReportChips'
import { createAgentRunReportChipsLabels } from '../src/work-items/ui/agentRunReportLabels'

const answer = {
  body: 'Use the staging bucket.\nNever touch production.',
  answeredBy: 'member-avery',
  answeredAt: '2026-12-20T10:00:00.000Z',
  commentId: 'comment-answer',
}

describe('adding an answer to an agent brief', () => {
  test('quotes the question without the agent label and keeps the answer lines together', () => {
    expect(createAgentRunAnswerBriefEntry('[claude-code] Which bucket\n should I use?', answer))
      .toBe('- Which bucket should I use?\n  Use the staging bucket.\n  Never touch production.')
    expect(createAgentRunAnswerBriefEntry('', answer)).toBe('- Use the staging bucket.\n  Never touch production.')
    expect(createAgentRunAnswerBriefEntry('[agent] Question', undefined)).toBe('')
    const long = createAgentRunAnswerBriefEntry('x'.repeat(400), answer)
    expect(long.split('\n')[0]).toBe(`- ${'x'.repeat(300)}…`)
  })

  test('appends after a blank line, and starts an empty brief with the entry', () => {
    expect(appendAgentRunAnswerToBrief('Rules\n\n', '- New rule\n')).toBe('Rules\n\n- New rule')
    expect(appendAgentRunAnswerToBrief('', '- New rule')).toBe('- New rule')
  })

  test('builds a full replacement that changes only the chosen brief and keeps the revision fence', () => {
    const team = createAgentRunAnswerBriefRequest(agentSettingsFixture, 'team', '- Ask before deleting data')
    expect(team.kind).toBe('request')
    if (team.kind !== 'request') return
    expect(team.request).toMatchObject({
      expectedRevision: 4,
      leaseMinutes: 45,
      allowTakeoverAfterLeaseExpiry: true,
      readyStatusIds: ['ready'],
      acceptanceCriteriaFieldId: 'definition-of-done',
      brief: `${agentSettingsFixture.brief}\n\n- Ask before deleting data`,
      projectBriefs: agentSettingsFixture.projectBriefs,
      fileFailedRunsToTriage: true,
      acceptNewRuns: true,
    })

    const project = createAgentRunAnswerBriefRequest(agentSettingsFixture, 'project', '- Keep v1 paths', 'project-api')
    expect(project.kind === 'request' && project.request.brief).toBe(agentSettingsFixture.brief)
    expect(project.kind === 'request' && project.request.projectBriefs).toEqual({
      'project-api': `${agentSettingsFixture.projectBriefs['project-api']}\n\n- Keep v1 paths`,
    })
    const newProject = createAgentRunAnswerBriefRequest(agentSettingsFixture, 'project', '- First rule', 'project-web')
    expect(newProject.kind === 'request' && newProject.request.projectBriefs?.['project-web']).toBe('- First rule')
  })

  test('refuses an empty entry, a Project target without a Project, and a brief over the limit', () => {
    expect(createAgentRunAnswerBriefRequest(agentSettingsFixture, 'team', '  ').kind).toBe('invalid')
    expect(createAgentRunAnswerBriefRequest(agentSettingsFixture, 'project', '- Rule').kind).toBe('invalid')
    expect(createAgentRunAnswerBriefRequest(agentSettingsFixture, 'team', 'x'.repeat(AGENT_SETTINGS_BRIEF_MAX_BYTES)).kind)
      .toBe('too-long')
  })
})

describe('report chips', () => {
  const labels = createAgentRunReportChipsLabels('en')
  const answered = { ...agentRunHandoffReportFixture, answer }

  test('offer to add an answered question to a brief only when the action is given', () => {
    const save = async () => 'saved' as const
    expect(renderToStaticMarkup(<AgentRunReportChips labels={labels} onAddAnswerToBrief={save} report={answered} />))
      .toContain(labels.answerBrief.open)
    expect(renderToStaticMarkup(<AgentRunReportChips labels={labels} report={answered} />))
      .not.toContain(labels.answerBrief.open)
    // A question still waiting for its answer has nothing to add yet.
    expect(renderToStaticMarkup(<AgentRunReportChips labels={labels} onAddAnswerToBrief={save} report={agentRunHandoffReportFixture} />))
      .not.toContain(labels.answerBrief.open)
  })
})
