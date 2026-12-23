import {
  AGENT_SETTINGS_BRIEF_MAX_BYTES,
  type AgentRunReportAnswer,
  type AgentSettings,
  type UpdateAgentSettingsRequest,
} from '@mukuroji/contracts'
import { createAgentSettingsDraft, createUpdateAgentSettingsRequest } from '../../features/agent-settings/model/agentSettingsForm'

/** Brief that an answer is added to: the Team brief, or the brief of the Work Item's Project. */
export type AgentRunAnswerBriefTarget = 'team' | 'project'

/** Longest part of the agent's question copied into a brief entry, in characters. */
const questionExcerptLength = 300

/**
 * Builds the text a member starts from when adding an answer to a brief: the agent's question,
 * shortened to one paragraph without the agent name label the server puts first, and the person's
 * answer. The member edits it before saving, so it only needs to be a sensible starting point.
 *
 * @param question - Comment body that carries the agent's question; empty when it is not at hand.
 * @param answer - Person's answer.
 * @returns Markdown entry, or an empty string when there is no answer.
 */
export function createAgentRunAnswerBriefEntry(question: string, answer: AgentRunReportAnswer | undefined): string {
  if (!answer) return ''
  const body = answer.body.trim().replace(/\n/g, '\n  ')
  const text = question.replace(/^\[[^\]\n]*\]\s*/, '').replace(/\s+/g, ' ').trim()
  if (text === '') return `- ${body}`
  const excerpt = text.length > questionExcerptLength ? `${text.slice(0, questionExcerptLength)}…` : text
  return `- ${excerpt}\n  ${body}`
}

/**
 * Appends an entry to a brief, separated by a blank line.
 *
 * @param brief - Current brief; empty when there is none.
 * @param entry - Text to add.
 * @returns Brief with the entry at the end.
 */
export function appendAgentRunAnswerToBrief(brief: string, entry: string): string {
  const head = brief.trimEnd()
  const tail = entry.trim()
  return head === '' ? tail : `${head}\n\n${tail}`
}

/**
 * Returns whether a brief fits the server's size limit.
 *
 * @param brief - Brief text.
 * @returns Whether its UTF-8 size is within {@link AGENT_SETTINGS_BRIEF_MAX_BYTES}.
 */
export function isAgentBriefWithinLimit(brief: string): boolean {
  return new TextEncoder().encode(brief).length <= AGENT_SETTINGS_BRIEF_MAX_BYTES
}

/** Settings replacement that adds an entry to a brief, or why it cannot be built. */
export type AgentRunAnswerBriefRequest =
  | {
      /** The request can be sent. */
      kind: 'request'
      /** Full settings replacement fenced by the loaded revision. */
      request: UpdateAgentSettingsRequest
    }
  | {
      /** The brief would exceed its size limit. */
      kind: 'too-long'
    }
  | {
      /** The entry is empty, the target has no Project, or the loaded values cannot be saved. */
      kind: 'invalid'
    }

/**
 * Builds the full settings replacement that adds an entry to one brief and keeps every other value
 * as loaded. The settings endpoint replaces the whole configuration, so the request is built with
 * the same helpers as the Agent settings panel and fenced by the loaded revision.
 *
 * @param settings - Settings as loaded, with their revision.
 * @param target - Brief to add to.
 * @param entry - Text to add.
 * @param projectId - Work Item's Project; required for the `project` target.
 * @returns The request, or why it cannot be built.
 */
export function createAgentRunAnswerBriefRequest(
  settings: AgentSettings,
  target: AgentRunAnswerBriefTarget,
  entry: string,
  projectId?: string,
): AgentRunAnswerBriefRequest {
  if (entry.trim() === '') return { kind: 'invalid' }
  const draft = createAgentSettingsDraft(settings)
  if (target === 'project') {
    if (!projectId) return { kind: 'invalid' }
    const brief = appendAgentRunAnswerToBrief(draft.projectBriefs[projectId] ?? '', entry)
    if (!isAgentBriefWithinLimit(brief)) return { kind: 'too-long' }
    draft.projectBriefs = { ...draft.projectBriefs, [projectId]: brief }
  } else {
    const brief = appendAgentRunAnswerToBrief(draft.brief, entry)
    if (!isAgentBriefWithinLimit(brief)) return { kind: 'too-long' }
    draft.brief = brief
  }
  const request = createUpdateAgentSettingsRequest(draft, settings.revision)
  return request ? { kind: 'request', request } : { kind: 'invalid' }
}
