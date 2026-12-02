import type { AiAssistanceGeneration, WorkspaceAskCandidatesResponse } from '@mukuroji/contracts'

/**
 * Retention deadline far enough ahead that stories and tests keep the answer visible.
 */
const fixtureRetentionExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000).toISOString()

/** Sources found for a question naming a Work Item key. */
export const workspaceAskCandidatesFixture = {
  schemaVersion: 1,
  workItemKey: 'MK-12',
  terms: ['ログイン', 'リリース'],
  candidates: [
    {
      source: { type: 'work-item', teamId: 'core-team', workItemId: 'wi-12', expectedRevision: 5 },
      title: 'MK-12 ログイン画面の不具合を直す',
      excerpt: 'Safari でログインボタンが反応しない。',
      href: '/teams/core-team/issues/wi-12',
    },
    {
      source: { type: 'slack-message', channelId: 'C0123456789', ts: '1764374400.000100', expectedRevision: 2 },
      title: '#dev 2026-11-29',
      excerpt: 'MK-12 は明日のリリースに入れます。',
      href: '/teams/core-team/overview',
      externalUrl: 'https://example.slack.com/archives/C0123456789/p1764374400000100',
      occurredAt: '2026-11-29T00:00:00.000Z',
    },
    {
      source: { type: 'github-activity', repositoryId: '42', itemType: 'issue', itemId: '128', expectedRevision: 1 },
      title: 'acme/app#128 MK-12 Safari のログインボタンを直す',
      excerpt: 'クリックイベントの登録順を直しました。CI は成功。',
      href: '/teams/core-team/overview',
      externalUrl: 'https://github.com/acme/app/pull/128',
      occurredAt: '2026-11-28T09:00:00.000Z',
    },
    {
      source: { type: 'document', documentId: 'doc-release', expectedRevision: 3 },
      title: 'リリース手順',
      href: '/documents/doc-release',
    },
  ],
  timeline: {
    events: [
      { at: '2026-11-20T01:00:00.000Z', kind: 'work-item-created', title: 'MK-12 ログイン画面の不具合を直す', href: '/teams/core-team/issues/wi-12' },
      { at: '2026-11-27T05:00:00.000Z', kind: 'agent-run', title: 'Claude Code', href: '/teams/core-team/issues/wi-12' },
      {
        at: '2026-11-28T09:00:00.000Z',
        kind: 'github-activity',
        title: 'acme/app#128 MK-12 Safari のログインボタンを直す',
        href: '/teams/core-team/overview',
        externalUrl: 'https://github.com/acme/app/pull/128',
      },
      {
        at: '2026-11-29T00:00:00.000Z',
        kind: 'slack-message',
        title: '#dev 2026-11-29',
        href: '/teams/core-team/overview',
        externalUrl: 'https://example.slack.com/archives/C0123456789/p1764374400000100',
      },
    ],
    effort: { recordedMinutes: 270, entryCount: 4, since: '2026-11-20T01:00:00.000Z' },
    agentRuns: { count: 1, estimatedCostUsd: 0.84 },
  },
} satisfies WorkspaceAskCandidatesResponse

/** Sources lookup that found nothing the member can read. */
export const workspaceAskEmptyCandidatesFixture = {
  schemaVersion: 1,
  terms: ['存在しない語'],
  candidates: [],
} satisfies WorkspaceAskCandidatesResponse

/** Answer grounded in one Work Item, one Slack message, and one GitHub pull request. */
export const workspaceAskGenerationFixture = {
  schemaVersion: 1,
  id: 'ai-generation-ask-1',
  task: 'ask',
  revision: 1,
  content: {
    availability: 'available',
    draft: {
      kind: 'ask',
      found: true,
      answer: [
        {
          id: 'ask-answer-1',
          text: 'MK-12 は明日のリリースに入る予定です。',
          confidence: 'medium',
          citationIds: ['citation-ask-1', 'citation-ask-2'],
        },
        {
          id: 'ask-answer-2',
          text: '修正の PR は CI が成功しています。',
          confidence: 'high',
          citationIds: ['citation-ask-3'],
        },
      ],
    },
    citations: [
      {
        id: 'citation-ask-1',
        sourceType: 'work-item',
        label: 'MK-12 ログイン画面の不具合を直す',
        href: '/teams/core-team/issues/wi-12',
        capturedRevision: 5,
      },
      {
        id: 'citation-ask-2',
        sourceType: 'slack-message',
        label: '#dev 2026-11-29',
        href: '/teams/core-team/overview',
        externalUrl: 'https://example.slack.com/archives/C0123456789/p1764374400000100',
        excerpt: 'MK-12 は明日のリリースに入れます。',
        capturedRevision: 2,
      },
      {
        id: 'citation-ask-3',
        sourceType: 'github-activity',
        label: 'acme/app#128 MK-12 Safari のログインボタンを直す',
        href: '/teams/core-team/overview',
        externalUrl: 'https://github.com/acme/app/pull/128',
        excerpt: 'クリックイベントの登録順を直しました。CI は成功。',
        capturedRevision: 1,
      },
    ],
    uncertainty: {
      level: 'medium',
      reason: 'リリース日は Slack の発言だけが根拠です。',
    },
  },
  details: {
    provider: 'bedrock',
    modelId: 'anthropic.claude-sonnet-4-20250514-v1:0',
    promptVersion: 'ai-assistance-v1',
    traceId: 'trace-ask-1',
    usage: { inputTokens: 640, outputTokens: 120, latencyMs: 1200, costUsd: 0.004 },
  },
  createdAt: '2026-11-29T01:00:00.000Z',
  expiresAt: fixtureRetentionExpiresAt,
} satisfies AiAssistanceGeneration

/** Answer that found nothing in the sources. */
export const workspaceAskNotFoundGenerationFixture = {
  ...workspaceAskGenerationFixture,
  id: 'ai-generation-ask-2',
  content: {
    ...workspaceAskGenerationFixture.content,
    draft: { kind: 'ask', found: false, answer: [] },
    citations: [],
  },
} satisfies AiAssistanceGeneration
