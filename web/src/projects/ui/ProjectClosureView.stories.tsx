import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, within } from 'storybook/test'
import type { RetrospectiveForm } from '../model/projectRetrospectiveForm'
import { createTranslator } from '../../shared/i18n/i18n'
import { ProjectClosureView } from './ProjectClosureView'

/** A retrospective drafted from the records, with one unfinished Work Item to move. */
const draftedForm: RetrospectiveForm = {
  summary: '問い合わせ窓口を 3 つから 1 つにまとめた。移行は 2 週間遅れたが、一次回答は半分になった。',
  lessons: [
    {
      key: 'l1',
      kind: 'change',
      text: '移行対象の窓口を最初の週に全部洗い出す',
      evidence: [{ kind: 'raid', id: 'r1', label: '旧窓口の洗い出し漏れ' }],
    },
    {
      key: 'l2',
      kind: 'keep',
      text: '毎週金曜に小さく出す',
      evidence: [{ kind: 'decision', id: 'd1', label: '毎週金曜にリリースする' }],
    },
  ],
  unfinished: [
    { workItemId: 'w1', title: '運用マニュアルを書く', disposition: 'moved', destinationProjectId: 'ops' },
    { workItemId: 'w2', title: '旧窓口の転送を止める', disposition: 'left-open', destinationProjectId: '' },
  ],
}

const meta = {
  title: 'Projects/ProjectClosureView',
  component: ProjectClosureView,
  decorators: [
    (Story) => (
      <MemoryRouter>
        <div className="bg-[var(--workbench-canvas)] p-6 max-[680px]:p-3">
          <Story />
        </div>
      </MemoryRouter>
    ),
  ],
  args: {
    projectName: 'Refero 移行',
    isClosed: false,
    canEdit: true,
    savedStatus: { kind: 'draft' },
    form: draftedForm,
    tags: '問い合わせ, 移行',
    isDirty: false,
    isBusy: false,
    hasMissingDestination: false,
    hasTooManyUnfinished: false,
    lockedUnfinishedIds: new Set<string>(),
    hasIncompleteLesson: false,
    evidenceOptions: [
      { kind: 'raid', id: 'r1', label: '旧窓口の洗い出し漏れ' },
      { kind: 'raid', id: 'r2', label: '移行を 2 週間延ばす' },
      { kind: 'decision', id: 'd1', label: '毎週金曜にリリースする' },
    ],
    destinationOptions: [{ id: 'ops', name: '運用改善' }],
    recordsLoaded: true,
    recordsUnavailable: false,
    unlistedUnfinishedCount: 0,
    workItemsUnavailable: false,
    workItemsStale: false,
    onReloadRecords: () => undefined,
    overviewHref: '/projects/refero/overview?teamId=core-team',
    t: createTranslator('ja'),
    onFormChange: () => undefined,
    onTagsChange: () => undefined,
    onDraftFromRecords: () => undefined,
    onAddLesson: () => undefined,
    onSave: () => undefined,
    onClose: () => undefined,
    onLoadLatest: () => undefined,
  },
} satisfies Meta<typeof ProjectClosureView>

/** Project closure screen Storybook metadata. */
export default meta

/** Story type for Project closure examples. */
type Story = StoryObj<typeof meta>

/** A manager checks a draft before closing; closing now would leave the precedent unreviewed. */
export const Draft: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('project-closure-unreviewed-note')).toBeVisible()
    await expect(canvas.getByTestId('project-closure-close')).toBeEnabled()
  },
}

/** The same screen at phone width. */
export const Mobile: Story = {
  globals: { viewport: { value: 'mobile1' } },
}

/** A confirmed retrospective of a closed Project, as a viewer reads it. */
export const ClosedReadOnly: Story = {
  args: {
    canEdit: false,
    isClosed: true,
    savedStatus: { kind: 'confirmed', by: '佐藤 花子', at: '2026/12/3 10:00' },
  },
}

/** English labels with unsaved edits. */
export const EnglishDirty: Story = {
  args: {
    isDirty: true,
    t: createTranslator('en'),
  },
}

/** The risk log failed to load and the viewer cannot read Work Items. */
export const RecordsUnavailable: Story = {
  args: {
    recordsLoaded: false,
    recordsUnavailable: true,
    unlistedUnfinishedCount: 3,
    workItemsUnavailable: true,
  },
}
