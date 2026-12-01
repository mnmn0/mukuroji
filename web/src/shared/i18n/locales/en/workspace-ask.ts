import type { workspaceAskMessages as japaneseWorkspaceAskMessages } from '../ja/workspace-ask'

/** English copy for the question screen (#829, ADR 0124). */
export const workspaceAskMessages = {
  'workspaceAsk.title': 'Ask',
  'workspaceAsk.question.label': 'Question',
  'workspaceAsk.question.placeholder': 'For example: When will MK-12 be done? / What happened to the sign-in bug?',
  'workspaceAsk.question.hint': 'Write a Work Item key such as MK-12 to look at that Work Item and the Slack messages that mention it first.',
  'workspaceAsk.search': 'Find sources',
  'workspaceAsk.searching': 'Finding sources',
  'workspaceAsk.candidates.title': 'Sources found',
  'workspaceAsk.candidates.empty': 'Nothing you can read answers this question. Try other words.',
  'workspaceAsk.candidates.workItemKey': '{key} is shown first.',
  'workspaceAsk.candidates.terms': 'Searched for: {terms}',
  'workspaceAsk.candidates.incomplete': 'The search stopped at its read or result limit before looking at everything. Try fewer or more specific words.',
  'workspaceAsk.candidates.openSlack': 'Open in Slack',
  'workspaceAsk.source.work-item': 'Work Item',
  'workspaceAsk.source.work-item-comment': 'Comment',
  'workspaceAsk.source.document': 'Document',
  'workspaceAsk.source.slack-message': 'Slack',
  'workspaceAsk.answer': 'Answer with AI',
  'workspaceAsk.answering': 'Writing the answer',
  'workspaceAsk.answerCancel': 'Cancel',
  'workspaceAsk.answer.title': 'Answer',
  'workspaceAsk.answer.notFound': 'The sources found do not answer this question.',
  'workspaceAsk.answer.unavailable': 'AI answers are turned off in this Workspace. You can still open and read the sources found.',
  'workspaceAsk.answer.cost': 'AI use counts toward the Workspace monthly limit.',
  'workspaceAsk.error.search': 'Sources could not be searched. Try again later.',
} as const satisfies Record<keyof typeof japaneseWorkspaceAskMessages, string>
