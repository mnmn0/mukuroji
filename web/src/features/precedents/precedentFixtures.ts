import type { PrecedentSearchResponse, ProjectPrecedentResponse } from '@mukuroji/contracts'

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

/** How the billing redesign went, rebuilt from its records. */
export const projectPrecedentFixture = {
  schemaVersion: 1,
  teamId: 'core-team',
  projectId: 'billing-redesign',
  name: '請求画面のデザイン移行',
  tags: ['デザイン', '請求'],
  purpose: '請求画面を新しいデザインシステムに移す',
  closed: true,
  retrospective: 'confirmed',
  summary: '予定より 1 週間遅れたが、全画面を移し終えた。',
  lessons: [
    { kind: 'change', text: '画面を移す前にデザイントークンを固める' },
    { kind: 'keep', text: '毎週金曜に小さく出す' },
  ],
  steps: [
    {
      workItemId: 'wi-100',
      wbsNumber: '1.1',
      title: '画面の棚卸し',
      href: '/projects/billing-redesign/issues?teamId=core-team&issueId=wi-100',
      actualStartDate: '2026-04-01',
      actualEndDate: '2026-04-10',
      done: [
        {
          workItemId: 'wi-101',
          title: '請求画面の一覧を作る',
          href: '/projects/billing-redesign/issues?teamId=core-team&issueId=wi-101',
          statusCategory: 'completed',
          actualStartDate: '2026-04-01',
          actualEndDate: '2026-04-05',
        },
      ],
      stumbles: [],
      decisions: [
        {
          id: 'd-1',
          title: '古いブラウザは対象外にする',
          rationale: '利用者の 99% が新しいブラウザだった',
          decidedAt: '2026-04-08T01:00:00.000Z',
        },
      ],
      deliverables: [{ url: 'https://example.com/inventory', title: '画面の棚卸し表', workItemId: 'wi-101' }],
      updates: [],
    },
    {
      workItemId: 'wi-200',
      wbsNumber: '1.2',
      title: '画面を移す',
      href: '/projects/billing-redesign/issues?teamId=core-team&issueId=wi-200',
      actualStartDate: '2026-04-11',
      actualEndDate: '2026-05-20',
      done: [
        {
          workItemId: 'wi-201',
          title: '請求書の画面を移す',
          href: '/projects/billing-redesign/issues?teamId=core-team&issueId=wi-201',
          statusCategory: 'completed',
          actualEndDate: '2026-05-20',
        },
      ],
      stumbles: [
        { id: 'r-1', kind: 'issue', title: 'デザイントークンの変更が続いた', response: 'トークンを 2 週間凍結した', createdAt: '2026-04-20T00:00:00.000Z' },
      ],
      decisions: [],
      deliverables: [{ url: 'https://github.com/acme/billing/pull/42', title: 'PR #42 請求書の画面', workItemId: 'wi-201' }],
      updates: [{ id: 'u-1', createdAt: '2026-04-25T00:00:00.000Z', health: 'at-risk', summary: 'トークンの変更で 1 週間遅れ' }],
    },
  ],
  unplaced: {
    stumbles: [],
    decisions: [],
    updates: [{ id: 'u-0', createdAt: '2026-03-20T00:00:00.000Z', health: 'on-track', summary: '準備を始めた' }],
    deliverables: [{ url: 'https://example.com/plan', title: '全体の計画', workItemId: 'wi-100' }],
  },
  members: [
    { memberKey: 'sato@example.com', name: '佐藤', active: true, workItemCount: 4 },
    { memberKey: 'tanaka@example.com', name: '田中', active: false, workItemCount: 2 },
  ],
} as const satisfies ProjectPrecedentResponse
