import type {
  ProjectWeeklyReportForm,
  ProjectWeeklyReportFormResponse,
  WeeklyReportTemplate,
} from '@mukuroji/contracts'

/** The version in force this week for the demo Project, copied from a template. */
export const weeklyReportCurrentFormFixture: ProjectWeeklyReportForm = {
  teamId: 'core-team',
  projectId: 'refero',
  version: 3,
  effectiveFromWeek: '2026-11-30',
  fields: [
    { fieldId: 'risk', label: '気になっていること', kind: 'long-text', required: true },
    { fieldId: 'mood', label: '進み具合', kind: 'select', required: false, options: ['順調', 'やや遅れ', '遅れ'] },
  ],
  autoItems: ['completed-work', 'started-work', 'overdue-work', 'recorded-time'],
  template: { templateId: 'tpl-standard', templateVersion: 2, name: '標準' },
  updatedAt: '2026-11-24T02:00:00.000Z',
  updatedBy: 'sato@example.com',
}

/** The version a manager already saved for next week, which adds the next-week items. */
export const weeklyReportUpcomingFormFixture: ProjectWeeklyReportForm = {
  ...weeklyReportCurrentFormFixture,
  version: 4,
  effectiveFromWeek: '2026-12-07',
  fields: [
    ...weeklyReportCurrentFormFixture.fields,
    { fieldId: 'handover', label: '引き継ぎ', kind: 'short-text', required: false },
  ],
  autoItems: ['completed-work', 'started-work', 'overdue-work', 'upcoming-work', 'recorded-time'],
  updatedAt: '2026-12-01T02:00:00.000Z',
}

/** The Workspace templates an administrator keeps. */
export const weeklyReportTemplateFixtures: WeeklyReportTemplate[] = [
  {
    templateId: 'tpl-standard',
    name: '標準',
    version: 3,
    fields: [
      { fieldId: 'risk', label: '気になっていること', kind: 'long-text', required: true },
      { fieldId: 'mood', label: '進み具合', kind: 'select', required: false, options: ['順調', 'やや遅れ', '遅れ'] },
      { fieldId: 'help', label: '助けが必要', kind: 'yes-no', required: false },
    ],
    autoItems: ['completed-work', 'started-work', 'overdue-work', 'upcoming-work', 'recorded-time'],
    publishedAt: '2026-11-28T02:00:00.000Z',
    publishedBy: 'admin@example.com',
  },
  {
    templateId: 'tpl-light',
    name: '軽量',
    version: 1,
    fields: [{ fieldId: 'note', label: '一言', kind: 'short-text', required: false }],
    autoItems: ['completed-work', 'recorded-time'],
    publishedAt: '2026-11-20T02:00:00.000Z',
    publishedBy: 'admin@example.com',
  },
]

/** A manager's read of the demo Project, with a newer version of its template available. */
export const weeklyReportFormResponseFixture: ProjectWeeklyReportFormResponse = {
  teamId: 'core-team',
  projectId: 'refero',
  weekStart: '2026-11-30',
  current: weeklyReportCurrentFormFixture,
  upcoming: weeklyReportUpcomingFormFixture,
  latestTemplate: { templateId: 'tpl-standard', version: 3 },
  canEdit: true,
}
