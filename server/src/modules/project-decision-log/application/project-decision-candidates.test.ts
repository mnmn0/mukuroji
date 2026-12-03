import { expect, test } from 'bun:test'
import {
  addProjectDecisionCandidateDismissal,
  InMemoryProjectDecisionCandidateDismissalStore,
} from '../adapter-out/dynamodb/project-decision-candidate-dismissal-store'
import {
  createProjectDecisionCandidateId,
  isDecisionDocumentPath,
  looksLikeDecisionMessage,
  PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX,
  readProjectDecisionCandidatesUseCase,
} from './project-decision-candidates'

test('treats statements with a decision word as decisions, but not questions', () => {
  expect(looksLikeDecisionMessage('リリースは来週火曜に決定しました')).toBe(true)
  expect(looksLikeDecisionMessage('We AGREED to drop IE support.')).toBe(true)
  expect(looksLikeDecisionMessage('方針は決まりましたか？')).toBe(false)
  expect(looksLikeDecisionMessage('Did we decide?')).toBe(false)
  expect(looksLikeDecisionMessage('ランチどうする')).toBe(false)
  expect(looksLikeDecisionMessage('   ')).toBe(false)
})

test('treats Markdown under decision record directories as decision documents', () => {
  expect(isDecisionDocumentPath('docs/adr/0001-use-dynamodb.md')).toBe(true)
  expect(isDecisionDocumentPath('Decisions/2026-auth.MD')).toBe(true)
  expect(isDecisionDocumentPath('docs/adr/README.md')).toBe(false)
  expect(isDecisionDocumentPath('docs/adr/diagram.png')).toBe(false)
  expect(isDecisionDocumentPath('docs/guide/adr.md')).toBe(false)
})

test('derives the same URL-safe ID from the same source', () => {
  const id = createProjectDecisionCandidateId('slack:C1:1700000000.000100')
  expect(id).toBe(createProjectDecisionCandidateId('slack:C1:1700000000.000100'))
  expect(id).toMatch(/^[A-Za-z0-9_-]{32}$/u)
  expect(id).not.toBe(createProjectDecisionCandidateId('slack:C1:1700000000.000200'))
})

test('drops dismissals before the window and the oldest beyond the limit', () => {
  const old = new Map([['old', '2026-10-01T00:00:00.000Z'], ['recent', '2026-11-20T00:00:00.000Z']])
  const next = addProjectDecisionCandidateDismissal(old, 'new', '2026-12-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z')
  expect([...next.keys()]).toEqual(['new', 'recent'])

  const full = new Map(Array.from({ length: PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX }, (_, index) =>
    [`id${index}`, new Date(Date.UTC(2026, 10, 10, 0, index)).toISOString()]))
  const capped = addProjectDecisionCandidateDismissal(full, 'latest', '2026-12-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z')
  expect(capped.size).toBe(PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX)
  expect(capped.has('latest')).toBe(true)
  expect(capped.has('id0')).toBe(false)
})

test('leaves out candidates whose link does not point to Slack or GitHub', async () => {
  const now = new Date('2026-12-03T00:00:00.000Z')
  const store = new InMemoryProjectDecisionCandidateDismissalStore()
  const response = await readProjectDecisionCandidatesUseCase(
    store,
    { workspaceId: 'w', teamId: 't', projectId: 'p' },
    {
      slackMessages: [
        { channelId: 'C1', ts: '1', text: '決定しました', permalink: 'https://acme.slack.com/archives/C1/p1', postedAt: '2026-12-02T00:00:00.000Z' },
        { channelId: 'C1', ts: '2', text: '決定しました', permalink: 'https://acme.slack.com.evil.test/x', postedAt: '2026-12-02T00:00:00.000Z' },
      ],
      githubDocuments: [
        { repositoryId: 'r', repository: 'a/b', itemId: 'i1', path: 'docs/adr/1.md', title: 'One', url: 'https://github.com.attacker.example/x', updatedAt: '2026-12-02T00:00:00.000Z' },
      ],
      recordedSourceUrls: new Set(),
    },
    { now, canEdit: false },
  )
  expect(response.candidates.map((candidate) => candidate.url)).toEqual(['https://acme.slack.com/archives/C1/p1'])
})
