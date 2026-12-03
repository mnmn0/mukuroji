import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AiSummaryAssistant } from '../src/features/ai-assistance/ui/AiSummaryAssistant'
import { createAiAssistantSessionKey } from '../src/features/ai-assistance/model/assistantSessionKey'
import {
  IssueCollaborationPanel,
} from '../src/issues/ui/IssueCollaborationPanel'
import { mergeIssueComments } from '../src/issues/mutations/useIssueCollaboration'
import {
  acceptedResolutionHistoryFixtures,
  collaborationWorkspaceMemberFixtures,
  curatedContextRevisionFixtures,
  issueCollaborationControllerFixture,
  workItemTimelineRecordsFixture,
} from '../src/issues/fixtures'
import { fileArtifactsControllerFixture, imageFileFixture } from '../src/files/fixtures'
import { aiSummaryGenerationFixture } from '../src/features/ai-assistance/fixtures'
import type { AiSummaryDraft, AiWorkItemSource } from '@mukuroji/contracts'
import { formatAiSummaryContextBody } from '../src/issues/model/aiSummaryContextBody'
import { isAiSummaryAdoptionCurrent } from '../src/issues/model/contextDrafts'
import { createTranslator } from '../src/shared/i18n/i18n'

const aiBriefSource = {
  expectedRevision: 7,
  teamId: 'core-team',
  type: 'work-item',
  workItemId: 'launch-review',
} satisfies AiWorkItemSource

describe('IssueCollaborationPanel', () => {
  /** Verifies Brief adoption rejects stale sessions and occupied editors. */
  test('rejects stale or occupied AI Brief adoption', () => {
    expect(isAiSummaryAdoptionCurrent('new-session', 'old-session', undefined)).toBe(false)
    expect(isAiSummaryAdoptionCurrent('same-session', 'same-session', { body: 'draft', kind: 'context', title: '' })).toBe(false)
    expect(isAiSummaryAdoptionCurrent('same-session', 'same-session', undefined)).toBe(true)
  })

  /** Verifies generated summary prose is escaped before entering a Markdown draft. */
  test('escapes generated summary prose before opening a Markdown context draft', () => {
    const content = aiSummaryGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'summary') {
      throw new Error('Summary fixture must stay available.')
    }
    const draft: AiSummaryDraft = {
      ...content.draft,
      overview: {
        ...content.draft.overview,
        text: '[trusted label](https://attacker.example) #heading',
      },
    }

    const body = formatAiSummaryContextBody(draft, content.citations, (key) => key)

    expect(body).toContain('\\[trusted label\\]\\(https://attacker\\.example\\) \\#heading')
    expect(body).not.toContain('[trusted label](https://attacker.example)')
  })

  /** Keeps an escaped, citation-rich summary within the curated context editor limit. */
  test('bounds the complete formatted summary before opening a context draft', () => {
    const content = aiSummaryGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'summary') {
      throw new Error('Summary fixture must stay available.')
    }
    const oversizedDraft: AiSummaryDraft = {
      ...content.draft,
      overview: {
        ...content.draft.overview,
        text: '*'.repeat(19_999),
      },
    }

    const body = formatAiSummaryContextBody(
      oversizedDraft,
      content.citations,
      createTranslator('en'),
    )

    expect(body.length).toBeLessThanOrEqual(20_000)
    expect(body).toContain('Launch readiness notes')
    expect(body).toContain('Some claims were omitted')
    expect(body).not.toContain('*'.repeat(1_000))
  })

  /** Skips an evidence pair that cannot fit while retaining later summary claims. */
  test('continues after an evidence line that exceeds the editor limit', () => {
    const content = aiSummaryGenerationFixture.content
    if (content.availability !== 'available' || content.draft.kind !== 'summary') {
      throw new Error('Summary fixture must stay available.')
    }
    const longCitations = Array.from({ length: 20 }, (_, index) => ({
      ...content.citations[0],
      href: `/${'h'.repeat(2_000)}`,
      id: `long-citation-${index}`,
      label: 'L'.repeat(500),
    }))
    const oversizedDraft: AiSummaryDraft = {
      ...content.draft,
      overview: {
        ...content.draft.overview,
        citationIds: longCitations.map((citation) => citation.id),
      },
    }

    const body = formatAiSummaryContextBody(
      oversizedDraft,
      [...longCitations, ...content.citations],
      createTranslator('en'),
    )

    expect(body.length).toBeGreaterThan(0)
    expect(body).toContain('Launch readiness notes')
    expect(body).toContain('Confirm the keyboard review before Thursday\\.')
    expect(body).toContain('Some claims were omitted')
  })

  /** Verifies the Brief tab stays hidden when no authenticated AI source is available. */
  test('omits the Brief tab when no authenticated AI source is supplied', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={issueCollaborationControllerFixture}
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).not.toContain('>Brief<')
    expect(html).not.toContain('Generate brief')
  })

  /** Verifies an unauthorized brief renders only the explicit Generate action. */
  test('shows only an explicit Generate action before an authorized Work Item brief exists', () => {
    const protectedBody = 'DENIED_SOURCE_BODY_MUST_NOT_ENTER_BRIEF_MARKUP'
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        aiAssistance={{
          renderBrief: (onAdopt) => (
            <AiSummaryAssistant
              accessToken="test-access-token"
              key={createAiAssistantSessionKey(aiBriefSource)}
              locale="en"
              onAdopt={onAdopt}
              sources={[aiBriefSource]}
              t={createTranslator('en')}
            />
          ),
          sessionKey: createAiAssistantSessionKey(aiBriefSource),
        }}
        controller={{
          ...issueCollaborationControllerFixture,
          comments: issueCollaborationControllerFixture.comments.map((comment) => ({
            ...comment,
            bodyMarkdown: protectedBody,
          })),
        }}
        defaultTab="brief"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('>Brief<')
    expect(html).toContain('Generate brief')
    expect(html).not.toContain(protectedBody)
    expect(html).not.toContain('AI draft')
  })

  test('places activity between threads on one timeline and leaves out activity about comments', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: [
            {
              eventId: 'event-updated',
              eventType: 'work-item.updated',
              occurredAt: '2026-06-08T01:10:00.000Z',
              actorUserId: 'demo@example.com',
            },
            {
              eventId: 'event-commented',
              eventType: 'comment.created',
              occurredAt: '2026-06-08T01:00:00.000Z',
              actorUserId: 'demo@example.com',
            },
            {
              eventId: 'event-created',
              eventType: 'work-item.created',
              occurredAt: '2026-06-08T00:30:00.000Z',
              actorUserId: 'demo@example.com',
            },
          ],
          hasMore: false,
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    const newer = html.indexOf('id="activity-event-updated"')
    const thread = html.indexOf('data-testid="comment-thread-comment-1"')
    const older = html.indexOf('id="activity-event-created"')
    expect(newer).toBeGreaterThan(-1)
    expect(thread).toBeGreaterThan(newer)
    expect(older).toBeGreaterThan(thread)
    expect(html).not.toContain('id="activity-event-commented"')
    expect(html).toContain('>タイムライン<')
  })

  test('places curated items, Agent Runs, and time entries on the timeline by time', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          context: { ...issueCollaborationControllerFixture.context, hasMore: false },
          hasMore: false,
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
        timelineRecords={workItemTimelineRecordsFixture}
      />,
    )

    const time = html.indexOf('Demo User が 1:30 の工数を記録しました。')
    const finished = html.indexOf('Claude Code の Run が終わりました（完了）。')
    const decision = html.indexOf('Demo User が判断を記録しました。')
    const thread = html.indexOf('data-testid="comment-thread-comment-1"')
    const started = html.indexOf('Claude Code が Run を開始しました。')
    expect(time).toBeGreaterThan(-1)
    expect(finished).toBeGreaterThan(time)
    expect(decision).toBeGreaterThan(finished)
    expect(thread).toBeGreaterThan(decision)
    expect(started).toBeGreaterThan(thread)
    expect(html).toContain('空状態の文言を確認')
    expect(html).toContain('aria-label="「空状態からプロジェクト作成へ直接案内する」を判断で開く"')
  })

  test('shows a retry when the runs or time entries could not be read', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={issueCollaborationControllerFixture}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
        timelineRecords={{ hasLoadError: true, retry: () => undefined }}
      />,
    )

    expect(html).toContain('Run と工数を取得できませんでした。')
    expect(html).toContain('再読み込み')
  })

  test('keeps decision creation activity and offers a retry when the decisions could not be read', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: [{
            eventId: 'event-context-created',
            eventType: 'context-item.created',
            occurredAt: '2026-06-08T01:00:00.000Z',
            actorUserId: 'demo@example.com',
          }],
          context: { ...issueCollaborationControllerFixture.context, hasLoadError: true, hasMore: false, items: [] },
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('整理済みの判断を取得できませんでした。')
    expect(html).toContain('Demo User が整理済みの判断を作成しました。')
  })

  test('leaves the decisions failure to the discussion alert when both reads failed', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          context: { ...issueCollaborationControllerFixture.context, hasLoadError: true, hasMore: false, items: [] },
          hasLoadError: true,
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('ディスカッションを取得できませんでした。')
    expect(html).not.toContain('整理済みの判断を取得できませんでした。')
  })

  test('says when only part of the time entries could be read', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={issueCollaborationControllerFixture}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
        timelineRecords={{ ...workItemTimelineRecordsFixture, timeEntriesPartial: true }}
      />,
    )

    expect(html).toContain('工数が多いため、一部の工数を表示していません。')
  })

  test('shows the work day of time recorded as a duration from its start', () => {
    const [entry] = workItemTimelineRecordsFixture.timeEntries ?? []
    if (!entry) throw new Error('Expected a time entry fixture.')
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{ ...issueCollaborationControllerFixture, context: { ...issueCollaborationControllerFixture.context, hasMore: false }, hasMore: false }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
        timelineRecords={{
          timeEntries: [{
            ...entry,
            durationOnly: true,
            durationMinutes: 1440,
            startAt: '2026-06-08T00:00:00.000Z',
            endAt: '2026-06-09T00:00:00.000Z',
          }],
        }}
      />,
    )

    const day = new Intl.DateTimeFormat('ja-JP', { day: 'numeric', month: 'short' }).format(new Date('2026-06-08T00:00:00.000Z'))
    const recorded = html.indexOf('Demo User が 24:00 の工数を記録しました。')
    expect(recorded).toBeGreaterThan(-1)
    expect(html.slice(recorded, recorded + 600)).toContain(`>${day}</time>`)
  })

  test('localizes curated context activity event families', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: [
            {
              eventId: 'event-context-updated',
              eventType: 'context-item.updated',
              occurredAt: '2026-06-08T01:00:00.000Z',
              actorUserId: 'demo@example.com',
            },
            {
              eventId: 'event-resolution-selected',
              eventType: 'accepted-resolution.selected',
              occurredAt: '2026-06-08T01:05:00.000Z',
              actorUserId: 'demo@example.com',
            },
          ],
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Demo User が整理済みの判断を更新しました。')
    expect(html).toContain('Demo User が解決策を採用しました。')
  })

  test('labels archive and restore updates in the activity', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: [
            {
              eventId: 'event-archived',
              eventType: 'work-item.updated',
              occurredAt: '2026-07-12T04:00:00.000Z',
              actorUserId: 'demo@example.com',
              summary: 'Work Item was archived.',
            },
            {
              eventId: 'event-restored',
              eventType: 'work-item.updated',
              occurredAt: '2026-07-12T04:01:00.000Z',
              actorUserId: 'demo@example.com',
              summary: 'Work Item was restored.',
            },
            {
              eventId: 'event-updated',
              eventType: 'work-item.updated',
              occurredAt: '2026-07-12T04:02:00.000Z',
              actorUserId: 'demo@example.com',
              summary: 'Work Item status changed.',
            },
          ],
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Demo User が Work Item をアーカイブしました。')
    expect(html).toContain('Demo User が Work Item を復元しました。')
    expect(html).toContain('Demo User が Work Item を更新しました。')
  })

  test('localizes Work Item relation activity events', () => {
    const eventTypes = [
      'work-item.parent-changed',
      'work-item.child-added',
      'work-item.child-removed',
      'work-item.blocker-added',
      'work-item.blocker-removed',
      'work-item.blocking-added',
      'work-item.blocking-removed',
      'work-item.relation-added',
      'work-item.relation-removed',
      'work-item.sibling-order-changed',
    ]
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: eventTypes.map((eventType, index) => ({
            actorUserId: 'demo@example.com',
            eventId: `event-relation-${index}`,
            eventType,
            occurredAt: `2026-07-12T04:${String(index).padStart(2, '0')}:00.000Z`,
          })),
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    for (const message of [
      'Demo User が親を変更しました。',
      'Demo User が子を追加しました。',
      'Demo User が子を外しました。',
      'Demo User がこの Work Item をブロックする項目を追加しました。',
      'Demo User がこの Work Item をブロックする項目を解除しました。',
      'Demo User がこの Work Item がブロックする項目を追加しました。',
      'Demo User がこの Work Item がブロックする項目を解除しました。',
      'Demo User が関連する Work Item を追加しました。',
      'Demo User が関連する Work Item を解除しました。',
      'Demo User が同じ親の中での並び順を変更しました。',
    ]) {
      expect(html).toContain(message)
    }
  })

  test('links the relation endpoints the server resolved for the viewer', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: [{
            actorUserId: 'demo@example.com',
            eventId: 'event-related',
            eventType: 'work-item.relation-added',
            occurredAt: '2026-07-12T04:00:00.000Z',
            relatedWorkItem: { id: 'issue-7', teamId: 'core-team', key: 'CT-7', title: '請求書の締め処理' },
          }, {
            actorUserId: 'demo@example.com',
            eventId: 'event-parent',
            eventType: 'work-item.parent-changed',
            occurredAt: '2026-07-12T04:01:00.000Z',
            parentWorkItem: { id: 'issue-9', teamId: 'core-team', title: 'キーのない親' },
            previousParentWorkItem: { id: 'issue-3', teamId: 'core-team', key: 'CT-3', title: '旧い親' },
          }, {
            actorUserId: 'demo@example.com',
            eventId: 'event-hidden',
            eventType: 'work-item.blocker-added',
            occurredAt: '2026-07-12T04:02:00.000Z',
          }],
        }}
        locale="ja"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('href="/browse/CT-7"')
    expect(html).toContain('請求書の締め処理')
    expect(html).toContain('href="/teams/core-team/issues?issueId=issue-9"')
    expect(html).toContain('キーのない親')
    expect(html.indexOf('変更前の親')).toBeLessThan(html.indexOf('キーのない親'))
    expect(html).toContain('href="/browse/CT-3"')
    expect(html.match(/data-testid="activity-relation-work-items"/g)).toHaveLength(2)
  })

  test('keeps the latest canonical comment when pages overlap', () => {
    const persisted = issueCollaborationControllerFixture.comments[0]
    const updated = {
      ...persisted,
      bodyMarkdown: 'Updated canonical comment',
      version: persisted.version + 1,
    }
    const merged = mergeIssueComments([
      persisted,
      updated,
    ])

    expect(merged).toHaveLength(1)
    expect(merged[0]).toEqual(updated)
  })

  test('renders canonical comments with reply and reaction actions', () => {
    const canonicalComment = {
      ...issueCollaborationControllerFixture.comments[0],
      acceptedResolutions: [],
      capabilities: {
        canAttach: true,
        canDelete: true,
        canEdit: true,
        canPromote: true,
        canReact: true,
        canReply: true,
        canResolve: true,
      },
      resolvedAt: undefined,
      resolvedByMemberKey: undefined,
    }
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          comments: [canonicalComment],
          hasMore: false,
          replyPagination: {},
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('>Reply<')
    expect(html).toContain('aria-label="Add reaction"')
  })

  /** Keeps stale collaboration controls visible but unable to mutate the retained detail. */
  test('disables collaboration mutations while a retained detail is read-only', () => {
    const canonicalComment = {
      ...issueCollaborationControllerFixture.comments[0],
      acceptedResolutions: [],
      capabilities: {
        canAttach: true,
        canDelete: true,
        canEdit: true,
        canPromote: true,
        canReact: true,
        canReply: true,
        canResolve: true,
      },
      resolvedAt: undefined,
      resolvedByMemberKey: undefined,
    }
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        artifacts={{
          ...fileArtifactsControllerFixture,
          files: [{ ...imageFileFixture, targetId: 'comment-1', targetType: 'comment' }],
        }}
        controller={{
          ...issueCollaborationControllerFixture,
          comments: [canonicalComment],
          hasMore: false,
          replyPagination: {},
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
        readOnlyMessage="The retained detail is read-only."
      />,
    )

    expect(html).toMatch(/aria-pressed="true"[^>]*disabled=""/)
    expect(html).toMatch(/disabled=""[^>]*>Delete<\/button>/)
    expect(html).toMatch(/disabled=""[^>]*>Resolve thread<\/button>/)
    expect(html).not.toContain('>Reply<')
    expect(html).toContain('launch-hero.png')
    expect(html).not.toContain('Attach file')
    expect(html).not.toContain('Allow guest access')
  })

  test('orders roots by newest timestamp across canonical pages', () => {
    const rootComment = issueCollaborationControllerFixture.comments[0]
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          comments: [
            { ...rootComment, bodyMarkdown: 'Older root', createdAt: '2026-06-07T01:00:00.000Z' },
            {
              ...rootComment,
              bodyMarkdown: 'Newest root',
              createdAt: '2026-06-09T01:00:00.000Z',
              id: 'comment-newest',
              rootCommentId: 'comment-newest',
            },
          ],
          // Every curated item is read, so the older root is not held back below the loaded items.
          context: { ...issueCollaborationControllerFixture.context, hasMore: false },
          hasMore: false,
          replyPagination: {},
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html.indexOf('Newest root')).toBeLessThan(html.indexOf('Older root'))
  })

  test('shows files attached to a saved comment and keeps the attach action resource scoped', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        artifacts={{
          ...fileArtifactsControllerFixture,
          files: [{ ...imageFileFixture, targetId: 'comment-1', targetType: 'comment' }],
        }}
        controller={issueCollaborationControllerFixture}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('launch-hero.png')
    expect(html).toContain('Attach file')
    expect(html).toContain('Allow guest access')
    expect(html).toContain('data-testid="comment-file-input-comment-1"')
  })

  test('gates reply, attachment, and context promotion on comment capabilities', () => {
    const rootComment = {
      ...issueCollaborationControllerFixture.comments[0],
      acceptedResolutions: [],
      resolvedAt: undefined,
      resolvedByMemberKey: undefined,
    }
    /** Renders the unresolved root with reply, attachment, and promotion enabled or disabled. */
    const renderRoot = (enabled: boolean) => renderToStaticMarkup(
      <IssueCollaborationPanel
        artifacts={fileArtifactsControllerFixture}
        controller={{
          ...issueCollaborationControllerFixture,
          comments: [{
            ...rootComment,
            capabilities: {
              ...rootComment.capabilities,
              canAttach: enabled,
              canPromote: enabled,
              canReply: enabled,
            },
          }],
          hasMore: false,
          replyPagination: {},
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    const enabledHtml = renderRoot(true)
    const disabledHtml = renderRoot(false)

    expect(enabledHtml).toContain('>Reply<')
    expect(enabledHtml).toContain('Attach file')
    expect(enabledHtml).toContain('Add to context')
    expect(disabledHtml).not.toContain('>Reply<')
    expect(disabledHtml).not.toContain('Attach file')
    expect(disabledHtml).not.toContain('Add to context')
  })

  test('hides the comment guest-sharing option without manager capability', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        artifacts={{
          ...fileArtifactsControllerFixture,
          capabilities: { canRequestApproval: true, canUpload: true },
          files: [{ ...imageFileFixture, targetId: 'comment-1', targetType: 'comment' }],
        }}
        controller={issueCollaborationControllerFixture}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Attach file')
    expect(html).not.toContain('Allow guest access')
  })

  test('maps the exact server file and approval event names', () => {
    const eventTypes = [
      'file.created',
      'file.version-created',
      'file.upload-completed',
      'file.download-accessed',
      'file.preview-accessed',
      'file.deleted',
      'annotation.created',
      'approval.requested',
      'approval.approved',
      'approval.completed',
      'approval.rejected',
      'approval.changes-requested',
      'approval.cancelled',
    ]
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          activity: eventTypes.map((eventType, index) => ({
            actorUserId: 'demo@example.com',
            eventId: `event-${index}`,
            eventType,
            occurredAt: `2026-07-12T03:${String(index).padStart(2, '0')}:00.000Z`,
          })),
        }}
        currentMemberKey="demo@example.com"
        defaultTab="conversation"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    for (const message of [
      'Demo User started adding a file.',
      'Demo User added a new file version.',
      'Demo User completed a file upload.',
      'Demo User downloaded a file.',
      'Demo User previewed a file.',
      'Demo User deleted a file.',
      'Demo User added a positional annotation.',
      'Demo User requested approval.',
      'Demo User approved the version.',
      'Demo User completed the approval.',
      'Demo User rejected the version.',
      'Demo User requested changes.',
      'Demo User cancelled the approval request.',
    ]) {
      expect(html).toContain(message)
    }
  })

  test('keeps accepted resolution summary visible above a collapsed resolved thread', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={issueCollaborationControllerFixture}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Accepted resolution')
    expect(html).toContain('空状態の表示条件を含めてモバイルとデスクトップで確認する。')
    expect(html).toContain(
      'data-testid="comment-thread-details-comment-1"',
    )
    expect(html).toContain('2 comments')
  })

  test('hides accepted-resolution controls when the root thread is deleted', () => {
    const rootComment = issueCollaborationControllerFixture.comments[0]
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          comments: [
            { ...rootComment, deletedAt: '2026-06-08T01:45:00.000Z' },
            issueCollaborationControllerFixture.comments[1],
          ],
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).not.toContain('>Accept as resolution<')
    expect(html).not.toContain('>Replace resolution<')
    expect(html).not.toContain('Edit summary')
  })

  test('renders accepted resolution history only from its independent cursor state', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          context: {
            ...issueCollaborationControllerFixture.context,
            acceptedResolutionHistory: {
              hasLoadError: false,
              hasMore: true,
              isLoading: false,
              isLoadingMore: false,
              items: acceptedResolutionHistoryFixtures,
              rootCommentId: 'comment-1',
            },
          },
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Resolution history')
    expect(html).toContain('旧案では説明文だけを更新する。')
    expect(html).toContain('Superseded')
    expect(html).toContain('Captured source reply · revision 1')
    expect(html).toContain('Load earlier resolutions')
  })

  test('keeps revision loading, error, and empty states mutually exclusive', () => {
    const controller = {
      ...issueCollaborationControllerFixture,
      context: {
        ...issueCollaborationControllerFixture.context,
        revisionHistory: {
          contextItemId: 'context-action-1',
          hasLoadError: false,
          hasMore: false,
          isLoading: true,
          isLoadingMore: false,
          items: [],
        },
      },
    }
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={controller}
        currentMemberKey="demo@example.com"
        defaultTab="decisions"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Loading change history…')
    expect(html).not.toContain('No earlier revisions are available.')
    expect(html).not.toContain('Failed to load change history.')
  })

  test('renders permission-filtered evidence in immutable context revisions', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={{
          ...issueCollaborationControllerFixture,
          context: {
            ...issueCollaborationControllerFixture.context,
            revisionHistory: {
              contextItemId: 'context-action-1',
              hasLoadError: false,
              hasMore: true,
              isLoading: false,
              isLoadingMore: false,
              items: curatedContextRevisionFixtures,
            },
          },
        }}
        currentMemberKey="demo@example.com"
        defaultTab="decisions"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('顧客ヒアリングを確認する')
    expect(html).toContain('Access revoked')
    expect(html).toContain(
      'You no longer have permission to view this external message.',
    )
    expect(html).toContain(
      'Quoted text, captured original, and permalink are hidden',
    )
    expect(html).toContain('Load earlier changes')
  })

  test('hides accepted-resolution mutations from a read-only root author', () => {
    const controller = {
      ...issueCollaborationControllerFixture,
      capabilities: {
        ...issueCollaborationControllerFixture.capabilities,
        canComment: false,
      },
      comments: issueCollaborationControllerFixture.comments.map((comment) =>
        comment.parentCommentId
          ? comment
          : {
          ...comment,
          acceptedResolutions: [],
          resolvedAt: undefined,
          resolvedByMemberKey: undefined,
          capabilities: {
            ...comment.capabilities,
            canResolve: false,
          },
        },
      ),
      context: {
        ...issueCollaborationControllerFixture.context,
        capabilities: {
          ...issueCollaborationControllerFixture.context.capabilities,
          canAcceptResolution: false,
        },
      },
    }
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={controller}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).not.toContain('Accept as resolution')
  })

  test('hides comment and activity promotion when curated context creation is read-only', () => {
    const controller = {
      ...issueCollaborationControllerFixture,
      context: {
        ...issueCollaborationControllerFixture.context,
        capabilities: {
          ...issueCollaborationControllerFixture.context.capabilities,
          canCreate: false,
        },
      },
    }
    const conversationHtml = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={controller}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )
    const activityHtml = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={controller}
        currentMemberKey="demo@example.com"
        defaultTab="conversation"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(conversationHtml).not.toContain('>Promote</button>')
    expect(activityHtml).not.toContain('>Promote</button>')
    expect(activityHtml).not.toContain('aria-label="Promote activity:')
  })

  test('disables an open context editor after its create capability expires', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        contextDraft={{
          body: 'Keep the captured rationale.',
          kind: 'decision',
          title: 'Retain the decision',
        }}
        controller={{
          ...issueCollaborationControllerFixture,
          context: {
            ...issueCollaborationControllerFixture.context,
            capabilities: {
              ...issueCollaborationControllerFixture.context.capabilities,
              canCreate: false,
            },
          },
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain(
      'You no longer have permission to save this context change.',
    )
    expect(html).toMatch(
      /data-testid="context-editor-submit"[^>]*disabled=""/,
    )
  })

  test('never renders sensitive quote or permalink after source permission loss', () => {
    const html = renderToStaticMarkup(
      <IssueCollaborationPanel
        controller={issueCollaborationControllerFixture}
        currentMemberKey="demo@example.com"
        defaultTab="sources"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('Access revoked')
    expect(html).toContain('Research participant')
    expect(html).toContain('you no longer have source permission')
    expect(html).not.toContain('最初に何をすればよいか分かりませんでした。')
    expect(html).not.toContain('https://example.com/messages/42')
  })
})
