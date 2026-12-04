import { expect, test } from 'bun:test'
import type { AuditEventQuery } from '../../modules/audit'
import { listOwnWorkItemActions } from './time-tracking-routes'

test('reads status changes and comments on Team Work Items from the member\'s audit timeline', async () => {
  const queries: AuditEventQuery[] = []
  const result = await listOwnWorkItemActions(async (query) => {
    queries.push(query)
    if (!query.cursor) {
      return {
        nextCursor: 'page-2',
        events: [
          {
            entityType: 'work-item',
            entityId: 'team/team-1/issue/wi-1',
            eventType: 'work-item.updated',
            occurredAt: '2026-12-01T01:00:00.000Z',
            changes: [{ field: 'statusCategory', before: 'unstarted', after: 'started' }],
          },
          {
            entityType: 'work-item',
            entityId: 'team/team-1/issue/wi-1',
            eventType: 'work-item.updated',
            occurredAt: '2026-12-01T02:00:00.000Z',
            changes: [{ field: 'title', before: 'Old', after: 'New' }],
          },
        ],
      }
    }
    return {
      events: [
        {
          entityType: 'work-item',
          entityId: 'team/team-2/issue/wi-2',
          eventType: 'comment.created',
          occurredAt: '2026-12-01T03:00:00.000Z',
          changes: [],
        },
        {
          entityType: 'project',
          entityId: 'project-1',
          eventType: 'comment.created',
          occurredAt: '2026-12-01T04:00:00.000Z',
          changes: [],
        },
      ],
    }
  }, { workspaceId: 'workspace-1', actorId: 'actor-1', from: '2026-11-30T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z' })

  expect(result).toEqual({
    complete: true,
    actions: [
      { teamId: 'team-1', workItemId: 'wi-1', occurredAt: '2026-12-01T01:00:00.000Z', source: 'status' },
      { teamId: 'team-2', workItemId: 'wi-2', occurredAt: '2026-12-01T03:00:00.000Z', source: 'comment' },
    ],
  })
  expect(queries.map(({ actorId, cursor, eventTypes }) => ({ actorId, cursor, eventTypes }))).toEqual([
    { actorId: 'actor-1', cursor: undefined, eventTypes: ['work-item.updated', 'comment.created', 'comment.replied'] },
    { actorId: 'actor-1', cursor: 'page-2', eventTypes: ['work-item.updated', 'comment.created', 'comment.replied'] },
  ])
})

test('stops after ten pages and reports the read incomplete', async () => {
  let pages = 0
  const result = await listOwnWorkItemActions(async () => {
    pages += 1
    return { events: [], nextCursor: `page-${pages + 1}` }
  }, { workspaceId: 'workspace-1', actorId: 'actor-1', from: '2026-11-30T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z' })

  expect(pages).toBe(10)
  expect(result).toEqual({ actions: [], complete: false })
})
