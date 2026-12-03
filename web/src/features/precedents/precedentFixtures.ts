import type { PrecedentSearchResponse } from '@mukuroji/contracts'

/** Precedents found for a question about moving screens to a new design. */
export const precedentSearchFixture = {
  schemaVersion: 1,
  terms: ['デザイン', '移行'],
  precedents: [
    {
      teamId: 'core-team',
      projectId: 'billing-redesign',
      name: '請求画面のデザイン刷新',
      href: '/projects/billing-redesign/precedent?teamId=core-team',
      tags: ['デザイン', '請求'],
      plannedStartDate: '2024-04-01',
      plannedEndDate: '2024-09-30',
      closedAt: '2024-10-15T03:00:00.000Z',
      matches: [
        { field: 'name', term: 'デザイン', text: '請求画面のデザイン刷新' },
        { field: 'lesson', term: '移行', text: '画面の移行より先にデザイントークンを固める' },
      ],
      matchedWorkItems: [
        {
          workItemId: 'wi-201',
          title: '請求一覧を新しいデザインへ移行',
          href: '/projects/billing-redesign/issues?teamId=core-team&issueId=wi-201',
        },
      ],
      records: {
        retrospective: 'confirmed',
        lessonCount: 4,
        workItemCount: 38,
        completedWorkItemCount: 35,
        actualDatesCount: 30,
      },
    },
    {
      teamId: 'core-team',
      projectId: 'admin-console',
      name: '管理画面の作り直し',
      href: '/projects/admin-console/precedent?teamId=core-team',
      tags: [],
      closedAt: '2022-03-31T09:00:00.000Z',
      matches: [{ field: 'work-item', term: '移行', text: '旧管理画面のデータ移行' }],
      matchedWorkItems: [],
      records: {
        retrospective: 'unconfirmed',
        lessonCount: 0,
        workItemCount: 12,
        completedWorkItemCount: 12,
        actualDatesCount: 0,
      },
    },
  ],
} as const satisfies PrecedentSearchResponse

/** A search that found nothing. */
export const precedentSearchEmptyFixture = {
  schemaVersion: 1,
  terms: ['量子'],
  precedents: [],
} as const satisfies PrecedentSearchResponse
