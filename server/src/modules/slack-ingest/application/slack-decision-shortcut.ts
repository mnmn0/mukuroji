import { PROJECT_DECISION_TEXT_MAX_LENGTH, PROJECT_DECISION_TITLE_MAX_LENGTH } from '@mukuroji/contracts'
import {
  buildSlackDecisionFormModal,
  buildSlackDecisionNoticeModal,
  decodeSlackDecisionModalMetadata,
  parseSlackInteraction,
  SLACK_DECISION_BLOCKS,
  SLACK_RECORD_DECISION_CALLBACK_ID,
  slackTsToIsoTime,
  type SlackMessageShortcut,
  type SlackModalView,
  type SlackViewSubmission,
} from '../domain/slack-decision-modal'
import { verifySlackSignature } from '../domain/slack-signature'
import { SlackIngestError } from '../errors'
import { SLACK_EVENT_BODY_MAX_BYTES } from './slack-event-receiver'
import type {
  SlackChannelRecord,
  SlackIngestConfig,
  SlackIngestConfigSource,
  SlackIngestStore,
  SlackWebApi,
} from './ports/slack-ingest-ports'

/** One received interactivity request. */
export type SlackInteractionRequest = {
  /** Raw form body exactly as received. */
  rawBody: string
  /** `X-Slack-Request-Timestamp` header. */
  timestamp: string | undefined
  /** `X-Slack-Signature` header. */
  signature: string | undefined
  /** Receive time. */
  now: Date
}

/** Body of a view submission answer that changes the modal. */
export type SlackViewResponse =
  | {
      /** Shows errors under the named inputs and keeps the modal open. */
      response_action: 'errors'
      /** Error text by block ID. */
      errors: Record<string, string>
    }
  | {
      /** Replaces the modal. */
      response_action: 'update'
      /** New modal. */
      view: SlackModalView
    }

/** What the handler answers Slack. */
export type SlackInteractionResponse =
  | {
      /** Accepted; an empty body closes nothing and changes nothing. */
      status: 200
      /** Answer to a view submission, when the modal should change. */
      body?: SlackViewResponse
    }
  | {
      /** Rejected. */
      status: 400 | 401 | 403 | 404 | 413
      /** Stable code. */
      body: { code: string }
    }

/** A decision the shortcut asks the decision log to record. */
export type SlackDecisionRecordRequest = {
  /** Workspace the Slack app is tied to. */
  workspaceId: string
  /** Slack user who submitted the modal. */
  slackUserId: string
  /** Member key (normalized email) of the Mukuroji member the Slack user maps to. */
  memberKey: string
  /** Team of the Project. */
  teamId: string
  /** Project whose log records the decision. */
  projectId: string
  /** Channel whose mapping chose the Project, as read before recording. */
  channel: {
    /** Channel ID. */
    channelId: string
    /** Mapping revision that was read; the record commits only while it is unchanged. */
    mappingRevision: number
  }
  /** Request body for the decision log, under `entry`, without an origin. */
  body: {
    /** Decision fields. */
    entry: {
      /** Summary. */
      title: string
      /** What was decided. */
      content: string
      /** Why, when given. */
      rationale?: string
      /** Time of the Slack message. */
      decidedAt: string
      /** Always `active`. */
      status: 'active'
      /** Link to the Slack message. */
      sources: Array<{
        /** Permalink. */
        url: string
        /** Label. */
        label: string
      }>
    }
  }
  /** Idempotency key derived from the Slack view, so a resubmitted modal records once. */
  idempotencyKey: string
}

/** Outcome of recording a decision. */
export type SlackDecisionRecordResult =
  | {
      /** The decision was recorded, or an earlier submission of the same modal had recorded it. */
      status: 'recorded'
    }
  | {
      /** The decision log refused the request. */
      status: 'refused'
      /** Why. */
      reason: 'forbidden' | 'invalid' | 'full' | 'conflict' | 'changed' | 'unavailable'
    }

/** Ports of the decision shortcut. */
export type SlackDecisionShortcutPorts = {
  /** Slack app settings. */
  config: SlackIngestConfigSource
  /** Channel rows. */
  store: Pick<SlackIngestStore, 'getChannel'>
  /**
   * Creates a Web API client with the bot token.
   *
   * @param botToken - Bot token from the settings.
   * @returns The client.
   */
  createSlackWebApi(botToken: string): SlackWebApi
  /**
   * Fails while the Workspace is suspended or closed.
   *
   * @param workspaceId - Workspace ID.
   */
  assertWorkspaceActive(workspaceId: string): Promise<void>
  /**
   * Records a decision as the mapped member, with the member's current access.
   *
   * @param request - Decision and member.
   * @returns Whether it was recorded.
   */
  recordDecision(request: SlackDecisionRecordRequest): Promise<SlackDecisionRecordResult>
}

/** Notices shown in the modal, in the language of the Mukuroji screens. */
const NOTICES = {
  channelNotMapped: 'この channel は Mukuroji の Project に対応づけられていないため、決定を記録できません。Workspace の管理者に、channel を Project に対応づけるよう依頼してください。',
  mappingChanged: 'この channel の対応先がモーダルを開いたあとで変わったため、記録しませんでした。発言からもう一度ショートカットを実行してください。',
  memberNotFound: 'Slack のアカウントを Mukuroji のメンバーと対応づけられませんでした。Slack と Mukuroji で同じメールアドレスを使っているか確かめてください。',
  forbidden: 'この Project に決定を記録する権限がありません。Project のメンバーに依頼してください。',
  invalid: '入力が決定として保存できない形でした。内容を確かめて、もう一度ショートカットを実行してください。',
  full: 'この Project の意思決定ログは上限（100 件）に達しているため、記録できません。',
  conflict: 'このフォームからは、すでに別の内容で記録しています。Mukuroji の意思決定ログで確かめて、直すときは Mukuroji で編集してください。',
  changed: '記録の途中で channel の対応先か権限が変わったため、記録しませんでした。発言からもう一度ショートカットを実行してください。',
  unavailable: '一時的に記録できませんでした。しばらくしてから、もう一度「記録」を押してください。',
  messageNotFound: '元の発言が見つからないため、記録できませんでした。',
  recorded: 'Mukuroji の Project の意思決定ログに記録しました。',
} as const

/**
 * Handles one Slack interactivity request for the "決定として記録" message shortcut (#830, ADR 0125).
 *
 * The shortcut only checks that the channel is mapped to a Project and opens a prefilled modal,
 * because the modal must open within three seconds of the trigger. The submission maps the Slack
 * user to a Mukuroji member by email, checks the mapping again, and records the decision with
 * the member's own access.
 *
 * @param request - Raw request.
 * @param ports - Settings, channel rows, Slack client, Workspace check, and the decision log.
 * @returns The answer to Slack.
 */
export async function receiveSlackInteraction(
  request: SlackInteractionRequest,
  ports: SlackDecisionShortcutPorts,
): Promise<SlackInteractionResponse> {
  const config = await ports.config.read()
  if (!config) return { status: 404, body: { code: 'SlackIngestNotConfigured' } }
  if (new TextEncoder().encode(request.rawBody).byteLength > SLACK_EVENT_BODY_MAX_BYTES) {
    return { status: 413, body: { code: 'SlackInteractionTooLarge' } }
  }
  if (!verifySlackSignature(config.signingSecret, request, Math.floor(request.now.getTime() / 1000))) {
    return { status: 401, body: { code: 'SlackSignatureInvalid' } }
  }
  let interaction
  try {
    interaction = parseSlackInteraction(request.rawBody)
  } catch {
    return { status: 400, body: { code: 'SlackInteractionInvalid' } }
  }
  if (interaction.teamId !== config.teamId || (config.appId !== undefined && interaction.apiAppId !== undefined && interaction.apiAppId !== config.appId)) {
    return { status: 403, body: { code: 'SlackTeamNotAllowed' } }
  }
  if (interaction.kind === 'message-shortcut' && interaction.callbackId === SLACK_RECORD_DECISION_CALLBACK_ID) {
    await ports.assertWorkspaceActive(config.workspaceId)
    await openDecisionModal(interaction, config, ports)
    return { status: 200 }
  }
  if (interaction.kind === 'view-submission' && interaction.callbackId === SLACK_RECORD_DECISION_CALLBACK_ID) {
    await ports.assertWorkspaceActive(config.workspaceId)
    return { status: 200, body: await submitDecision(interaction, config, ports) }
  }
  return { status: 200 }
}

/**
 * Reads the Project a channel is mapped to while the bot is in the channel.
 *
 * @param channel - Channel row.
 * @returns The Team, Project, and mapping revision, or `undefined` when the channel is not mapped to a Project.
 */
function readProjectTarget(channel: SlackChannelRecord | undefined):
  { teamId: string, projectId: string, mappingRevision: number } | undefined {
  if (!channel || channel.membership !== 'joined' || channel.target?.kind !== 'project') return undefined
  return { teamId: channel.target.teamId, projectId: channel.target.projectId, mappingRevision: channel.mappingRevision }
}

/**
 * Opens the form for a message in a channel mapped to a Project, or a notice otherwise.
 *
 * @param shortcut - Shortcut invocation.
 * @param config - Slack app settings.
 * @param ports - Ports.
 */
async function openDecisionModal(
  shortcut: SlackMessageShortcut,
  config: SlackIngestConfig,
  ports: SlackDecisionShortcutPorts,
): Promise<void> {
  const target = readProjectTarget(await ports.store.getChannel(config.workspaceId, shortcut.channelId))
  const view = target
    ? buildSlackDecisionFormModal(
        { channelId: shortcut.channelId, messageTs: shortcut.messageTs, teamId: target.teamId, projectId: target.projectId },
        shortcut.text,
      )
    : buildSlackDecisionNoticeModal(NOTICES.channelNotMapped)
  await ports.createSlackWebApi(config.botToken).openView(shortcut.triggerId, view)
}

/**
 * Validates the submitted inputs the way the decision log will, so mistakes show under the input.
 *
 * @param values - Submitted text by block ID.
 * @returns The trimmed fields, or the errors to show.
 */
function readSubmittedFields(values: Record<string, string | undefined>):
  | { ok: true, title: string, content: string, rationale?: string }
  | { ok: false, errors: Record<string, string> } {
  const title = values[SLACK_DECISION_BLOCKS.title]?.trim() ?? ''
  const content = values[SLACK_DECISION_BLOCKS.content]?.trim() ?? ''
  const rationale = values[SLACK_DECISION_BLOCKS.rationale]?.trim() ?? ''
  const errors: Record<string, string> = {}
  if (title.length === 0 || title.length > PROJECT_DECISION_TITLE_MAX_LENGTH) {
    errors[SLACK_DECISION_BLOCKS.title] = `1〜${PROJECT_DECISION_TITLE_MAX_LENGTH} 文字で入力してください。`
  }
  if (content.length === 0 || content.length > PROJECT_DECISION_TEXT_MAX_LENGTH) {
    errors[SLACK_DECISION_BLOCKS.content] = `1〜${PROJECT_DECISION_TEXT_MAX_LENGTH} 文字で入力してください。`
  }
  if (rationale.length > PROJECT_DECISION_TEXT_MAX_LENGTH) {
    errors[SLACK_DECISION_BLOCKS.rationale] = `${PROJECT_DECISION_TEXT_MAX_LENGTH} 文字以内で入力してください。`
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, title, content, ...(rationale ? { rationale } : {}) }
}

/**
 * Maps a Slack user to the member key of a Mukuroji member: the user must belong to the
 * configured Slack team, be an active human user, and have a confirmed email.
 *
 * @param slack - Slack client.
 * @param userId - Slack user ID.
 * @param config - Slack app settings.
 * @returns The member key (lower-case email), or `undefined` when the user cannot be mapped.
 */
async function resolveMemberKey(slack: SlackWebApi, userId: string, config: SlackIngestConfig): Promise<string | undefined> {
  const identity = await slack.userIdentity(userId)
  // A Slack Connect user belongs to another organization, whose emails this Workspace does not vouch for.
  if (identity.teamId !== config.teamId || identity.deleted || identity.bot || !identity.emailConfirmed) return undefined
  const email = identity.email?.trim().toLowerCase()
  return email && email.includes('@') ? email : undefined
}

/**
 * Reads the permalink of the message the modal was opened on.
 *
 * @param slack - Slack Web API.
 * @param channelId - Channel of the message.
 * @param messageTs - Message timestamp.
 * @returns The permalink, or null when the message no longer exists.
 */
async function readPermalink(slack: SlackWebApi, channelId: string, messageTs: string): Promise<string | null> {
  try {
    return await slack.permalink(channelId, messageTs)
  } catch (error) {
    if (error instanceof SlackIngestError && error.code === 'SlackMessageNotFound') return null
    throw error
  }
}

/**
 * Records the submitted modal as a decision.
 *
 * @param submission - Submitted modal.
 * @param config - Slack app settings.
 * @param ports - Ports.
 * @returns The modal change to answer with.
 */
async function submitDecision(
  submission: SlackViewSubmission,
  config: SlackIngestConfig,
  ports: SlackDecisionShortcutPorts,
): Promise<SlackViewResponse> {
  const notice = (message: string): SlackViewResponse => ({ response_action: 'update', view: buildSlackDecisionNoticeModal(message) })
  const retryable: SlackViewResponse = { response_action: 'errors', errors: { [SLACK_DECISION_BLOCKS.title]: NOTICES.unavailable } }
  const metadata = decodeSlackDecisionModalMetadata(submission.privateMetadata)
  if (!metadata) return notice(NOTICES.invalid)
  const fields = readSubmittedFields(submission.values)
  if (!fields.ok) return { response_action: 'errors', errors: fields.errors }
  // Slack gives the submission 3 seconds, so the three reads run together rather than in turn.
  const slack = ports.createSlackWebApi(config.botToken)
  const [channel, member, message] = await Promise.allSettled([
    ports.store.getChannel(config.workspaceId, metadata.channelId),
    resolveMemberKey(slack, submission.userId, config),
    readPermalink(slack, metadata.channelId, metadata.messageTs),
  ])
  if (channel.status === 'rejected') throw channel.reason
  const target = readProjectTarget(channel.value)
  if (!target) return notice(NOTICES.channelNotMapped)
  if (target.teamId !== metadata.teamId || target.projectId !== metadata.projectId) return notice(NOTICES.mappingChanged)
  // A Slack read that failed for a while keeps the form open, as a failed record does.
  if (member.status === 'rejected' || message.status === 'rejected') return retryable
  const memberKey = member.value
  if (!memberKey) return notice(NOTICES.memberNotFound)
  const permalink = message.value
  if (permalink === null) return notice(NOTICES.messageNotFound)
  const { title, content, rationale } = fields
  const result = await ports.recordDecision({
    workspaceId: config.workspaceId,
    slackUserId: submission.userId,
    memberKey,
    teamId: target.teamId,
    projectId: target.projectId,
    channel: { channelId: metadata.channelId, mappingRevision: target.mappingRevision },
    body: {
      entry: {
        title,
        content,
        ...(rationale ? { rationale } : {}),
        decidedAt: slackTsToIsoTime(metadata.messageTs),
        status: 'active',
        sources: [{ url: permalink, label: 'Slack の発言' }],
      },
    },
    idempotencyKey: `slack-view:${submission.viewId}`,
  })
  if (result.status === 'recorded') return notice(NOTICES.recorded)
  // A temporary failure keeps the form open, so pressing 記録 again retries the same modal,
  // which records at most once because the idempotency key comes from the view.
  if (result.reason === 'unavailable') return retryable
  return notice(NOTICES[result.reason])
}
