import {
  isSlackChannelId,
  PROJECT_DECISION_TEXT_MAX_LENGTH,
  PROJECT_DECISION_TITLE_MAX_LENGTH,
} from '@mukuroji/contracts'
import { isSlackTeamOrAppId, isSlackTs, isSlackUserId } from './slack-events'

/** `callback_id` of the message shortcut and of the modal it opens (#830, ADR 0125). */
export const SLACK_RECORD_DECISION_CALLBACK_ID = 'record_decision'

/** Block IDs of the modal's inputs; each input uses the action ID `value`. */
export const SLACK_DECISION_BLOCKS = {
  title: 'title',
  content: 'content',
  rationale: 'rationale',
} as const

/** Longest `private_metadata` Slack keeps on a view. */
const PRIVATE_METADATA_MAX_LENGTH = 3_000

/** Shape of Slack trigger IDs, such as `12345.98765.abcd2358fdea`. */
const TRIGGER_ID_PATTERN = /^[0-9A-Za-z._-]{1,255}$/u

/** Shape of Slack view IDs. */
const VIEW_ID_PATTERN = /^V[A-Z0-9]{8,20}$/u

/** Longest Team or Project ID carried through the modal; the submission compares it with the mapping. */
const DIRECTORY_ID_MAX_LENGTH = 128

/** Control characters the decision log refuses; newlines and tabs stay. */
// eslint-disable-next-line no-control-regex -- the pattern names the control characters to drop.
const DISALLOWED_CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu

/** A Slack modal view, sent to Slack as JSON. */
export type SlackModalView = {
  /** Always `modal`. */
  type: 'modal'
  /** Callback ID; present on the form so its submission comes back to the shortcut. */
  callback_id?: string
  /** Title shown at the top of the modal. */
  title: SlackPlainText
  /** Submit button; absent on a modal that only informs. */
  submit?: SlackPlainText
  /** Close button. */
  close: SlackPlainText
  /** Opaque data Slack returns with the submission. */
  private_metadata?: string
  /** Layout blocks. */
  blocks: SlackBlock[]
}

/** A Slack plain text object. */
export type SlackPlainText = {
  /** Always `plain_text`. */
  type: 'plain_text'
  /** Text. */
  text: string
}

/** A Slack layout block the modal uses. */
export type SlackBlock =
  | {
      /** A form input. */
      type: 'input'
      /** Block ID that keys the submitted value. */
      block_id: string
      /** Whether the input may stay empty. */
      optional?: boolean
      /** Label above the input. */
      label: SlackPlainText
      /** The text input. */
      element: {
        /** Always `plain_text_input`. */
        type: 'plain_text_input'
        /** Action ID that keys the submitted value. */
        action_id: 'value'
        /** Whether the input takes several lines. */
        multiline?: boolean
        /** Longest text Slack accepts. */
        max_length: number
        /** Prefilled text. */
        initial_value?: string
      }
    }
  | {
      /** A paragraph of text. */
      type: 'section'
      /** The text. */
      text: {
        /** Always `plain_text`, so Slack markup in Mukuroji's own messages is not interpreted. */
        type: 'plain_text'
        /** Text. */
        text: string
      }
    }

/** What the modal carries from the shortcut to its submission. */
export type SlackDecisionModalMetadata = {
  /** Channel of the message. */
  channelId: string
  /** Timestamp of the message. */
  messageTs: string
  /** Team of the Project the channel was mapped to when the modal opened. */
  teamId: string
  /** Project the channel was mapped to when the modal opened. */
  projectId: string
}

/** A message shortcut invocation, as far as the decision shortcut reads it. */
export type SlackMessageShortcut = {
  /** Always `message-shortcut`. */
  kind: 'message-shortcut'
  /** Slack team the request came from. */
  teamId: string
  /** Slack app the request came for, when Slack sent it. */
  apiAppId?: string
  /** Shortcut callback ID. */
  callbackId: string
  /** Trigger ID used to open the modal. */
  triggerId: string
  /** User who ran the shortcut. */
  userId: string
  /** Channel of the message. */
  channelId: string
  /** Timestamp of the message. */
  messageTs: string
  /** Message text, possibly empty. */
  text: string
}

/** A submitted modal, as far as the decision shortcut reads it. */
export type SlackViewSubmission = {
  /** Always `view-submission`. */
  kind: 'view-submission'
  /** Slack team the request came from. */
  teamId: string
  /** Slack app the request came for, when Slack sent it. */
  apiAppId?: string
  /** View callback ID. */
  callbackId: string
  /** View ID; one per opened modal, so it keys retries of one submission. */
  viewId: string
  /** User who submitted the modal. */
  userId: string
  /** Raw `private_metadata`. */
  privateMetadata: string
  /** Submitted text of each block, by block ID. */
  values: Record<string, string | undefined>
}

/** An interaction payload the decision shortcut handles, or one it ignores. */
export type SlackInteraction = SlackMessageShortcut | SlackViewSubmission | {
  /** Any other interaction, such as a closed modal. */
  kind: 'other'
  /** Slack team the request came from. */
  teamId: string
  /** Slack app the request came for, when Slack sent it. */
  apiAppId?: string
}

/**
 * Narrows an unknown value to a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads the ID of a nested `{ id }` object.
 *
 * @param value - Raw object.
 * @returns Its `id` when it is a string.
 */
function readNestedId(value: unknown): string | undefined {
  return isRecord(value) && typeof value.id === 'string' ? value.id : undefined
}

/**
 * Reads the submitted text values of a view state, one per block.
 *
 * @param state - Raw `view.state`.
 * @returns Each block's `value` text, by block ID.
 */
function readStateValues(state: unknown): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = {}
  const blocks = isRecord(state) && isRecord(state.values) ? state.values : {}
  for (const blockId of Object.values(SLACK_DECISION_BLOCKS)) {
    const block = blocks[blockId]
    const action = isRecord(block) ? block.value : undefined
    const text = isRecord(action) ? action.value : undefined
    values[blockId] = typeof text === 'string' ? text : undefined
  }
  return values
}

/**
 * Parses the form body of a Slack interactivity request.
 *
 * @param rawBody - `application/x-www-form-urlencoded` body with a JSON `payload` field.
 * @returns The interaction.
 * @throws SyntaxError when the body or payload is malformed.
 */
export function parseSlackInteraction(rawBody: string): SlackInteraction {
  const payloadText = new URLSearchParams(rawBody).get('payload')
  if (payloadText === null) throw new SyntaxError('The interaction has no payload.')
  const payload: unknown = JSON.parse(payloadText)
  if (!isRecord(payload)) throw new SyntaxError('The interaction payload is not an object.')
  const teamId = readNestedId(payload.team)
  if (!isSlackTeamOrAppId(teamId)) throw new SyntaxError('The interaction has no team.')
  const apiAppId = isSlackTeamOrAppId(payload.api_app_id) ? payload.api_app_id : undefined
  const common = { teamId, ...(apiAppId ? { apiAppId } : {}) }
  const userId = readNestedId(payload.user)
  if (payload.type === 'message_action') {
    const channelId = readNestedId(payload.channel)
    const message = isRecord(payload.message) ? payload.message : {}
    const messageTs = message.ts ?? payload.message_ts
    if (
      typeof payload.callback_id !== 'string' || typeof payload.trigger_id !== 'string' ||
      !TRIGGER_ID_PATTERN.test(payload.trigger_id) || !isSlackUserId(userId) || !isSlackChannelId(channelId) ||
      !isSlackTs(messageTs)
    ) {
      throw new SyntaxError('The message shortcut is malformed.')
    }
    return {
      kind: 'message-shortcut',
      ...common,
      callbackId: payload.callback_id,
      triggerId: payload.trigger_id,
      userId,
      channelId,
      messageTs,
      text: typeof message.text === 'string' ? message.text : '',
    }
  }
  if (payload.type === 'view_submission') {
    const view = isRecord(payload.view) ? payload.view : {}
    if (
      typeof view.callback_id !== 'string' || typeof view.id !== 'string' || !VIEW_ID_PATTERN.test(view.id) ||
      !isSlackUserId(userId) || typeof view.private_metadata !== 'string'
    ) {
      throw new SyntaxError('The view submission is malformed.')
    }
    return {
      kind: 'view-submission',
      ...common,
      callbackId: view.callback_id,
      viewId: view.id,
      userId,
      privateMetadata: view.private_metadata,
      values: readStateValues(view.state),
    }
  }
  return { kind: 'other', ...common }
}

/**
 * Encodes what the modal carries to its submission.
 *
 * @param metadata - Message and Project.
 * @returns The `private_metadata` text.
 */
export function encodeSlackDecisionModalMetadata(metadata: SlackDecisionModalMetadata): string {
  const text = JSON.stringify([metadata.channelId, metadata.messageTs, metadata.teamId, metadata.projectId])
  if (text.length > PRIVATE_METADATA_MAX_LENGTH) throw new RangeError('The modal metadata is too long.')
  return text
}

/**
 * Decodes what the modal carried from the shortcut.
 *
 * @param text - `private_metadata` text.
 * @returns The metadata, or `undefined` when it is not one this shortcut wrote.
 */
export function decodeSlackDecisionModalMetadata(text: string): SlackDecisionModalMetadata | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!Array.isArray(value) || value.length !== 4) return undefined
  const [channelId, messageTs, teamId, projectId]: unknown[] = value
  if (!isSlackChannelId(channelId) || !isSlackTs(messageTs)) return undefined
  if (!isDirectoryId(teamId) || !isDirectoryId(projectId)) return undefined
  return { channelId, messageTs, teamId, projectId }
}

/**
 * Tells whether a value can be a Team or Project ID from the channel mapping.
 *
 * @param value - Decoded value.
 * @returns Whether it is a non-empty string of at most {@link DIRECTORY_ID_MAX_LENGTH} characters.
 */
function isDirectoryId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= DIRECTORY_ID_MAX_LENGTH
}

/**
 * Converts a Slack message timestamp to the UTC time the decision was made.
 *
 * @param messageTs - Slack `ts`, seconds with six fraction digits.
 * @returns ISO 8601 time with milliseconds.
 */
export function slackTsToIsoTime(messageTs: string): string {
  const [seconds = '0', fraction = '000000'] = messageTs.split('.')
  return new Date(Number(seconds) * 1000 + Number(fraction.slice(0, 3))).toISOString()
}

/**
 * Prepares message text for a prefilled input: undoes Slack's escaping, drops control characters
 * the decision log refuses, and cuts the text to the input's length.
 *
 * @param text - Message text.
 * @param maxLength - Longest text the input accepts.
 * @returns The prefill, possibly empty.
 */
function toPrefill(text: string, maxLength: number): string {
  // Slack escapes these three characters in message text; the form shows what the author typed.
  const unescaped = text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  const cleaned = unescaped.replace(DISALLOWED_CONTROL_CHARACTERS, '').trim()
  // The decision log counts UTF-16 code units, so the cut does too, without splitting a character.
  let prefill = ''
  for (const character of cleaned) {
    if (prefill.length + character.length > maxLength) break
    prefill += character
  }
  return prefill.trim()
}

/**
 * Builds a plain text object.
 *
 * @param text - Text.
 * @returns The object.
 */
function plain(text: string): SlackPlainText {
  return { type: 'plain_text', text }
}

/**
 * Builds the form that records a message as a decision, prefilled from the message.
 *
 * @param metadata - Message and Project carried to the submission.
 * @param messageText - Text of the message.
 * @returns The modal.
 */
export function buildSlackDecisionFormModal(metadata: SlackDecisionModalMetadata, messageText: string): SlackModalView {
  const title = toPrefill(messageText.split('\n').find((line) => line.trim().length > 0) ?? '', PROJECT_DECISION_TITLE_MAX_LENGTH)
  const content = toPrefill(messageText, PROJECT_DECISION_TEXT_MAX_LENGTH)
  return {
    type: 'modal',
    callback_id: SLACK_RECORD_DECISION_CALLBACK_ID,
    title: plain('決定として記録'),
    submit: plain('記録'),
    close: plain('キャンセル'),
    private_metadata: encodeSlackDecisionModalMetadata(metadata),
    blocks: [
      {
        type: 'input',
        block_id: SLACK_DECISION_BLOCKS.title,
        label: plain('決定の要約'),
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          max_length: PROJECT_DECISION_TITLE_MAX_LENGTH,
          ...(title ? { initial_value: title } : {}),
        },
      },
      {
        type: 'input',
        block_id: SLACK_DECISION_BLOCKS.content,
        label: plain('決めた内容'),
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          multiline: true,
          max_length: PROJECT_DECISION_TEXT_MAX_LENGTH,
          ...(content ? { initial_value: content } : {}),
        },
      },
      {
        type: 'input',
        block_id: SLACK_DECISION_BLOCKS.rationale,
        optional: true,
        label: plain('理由'),
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          multiline: true,
          max_length: PROJECT_DECISION_TEXT_MAX_LENGTH,
        },
      },
      {
        type: 'section',
        text: plain('この channel に対応づけた Project の意思決定ログに記録します。決めた日時はこの発言の時刻になり、出典としてこの発言へのリンクを残します。'),
      },
    ],
  }
}

/**
 * Builds a modal that only shows a message, such as why the shortcut cannot be used here.
 *
 * @param message - Text to show.
 * @returns The modal.
 */
export function buildSlackDecisionNoticeModal(message: string): SlackModalView {
  return {
    type: 'modal',
    title: plain('決定として記録'),
    close: plain('閉じる'),
    blocks: [{ type: 'section', text: plain(message) }],
  }
}
