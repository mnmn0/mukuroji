import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ProjectDecisionCandidate } from '@mukuroji/contracts'
import { expect, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { createDecisionDateTimeFormatter } from '../model/projectDecisionMessages'
import { ProjectDecisionCandidatesPanel } from './ProjectDecisionCandidatesSection'

/** Decision candidates found in Slack and GitHub. */
const candidates: ProjectDecisionCandidate[] = [
  {
    id: 'cand-slack-1',
    kind: 'slack-message',
    title: 'リリースは 12 月 15 日に決定しました',
    text: 'リリースは 12 月 15 日に決定しました\n理由は QA の空きです。',
    url: 'https://acme.slack.com/archives/C1/p1',
    place: '#refero',
    authorName: 'Aki',
    occurredAt: '2026-12-02T00:00:00.000Z',
  },
  {
    id: 'cand-github-1',
    kind: 'github-document',
    title: 'ADR 0012: 検索は OpenSearch を使わない',
    text: 'ADR 0012: 検索は OpenSearch を使わない',
    url: 'https://github.com/acme/refero/blob/main/docs/adr/0012-search.md',
    place: 'acme/refero',
    occurredAt: '2026-11-28T00:00:00.000Z',
  },
]

const meta = {
  title: 'Projects/ProjectDecisionCandidatesPanel',
  component: ProjectDecisionCandidatesPanel,
  decorators: [
    (Story) => (
      <div className="max-w-3xl bg-[var(--workbench-bg)] p-6 max-[680px]:p-3">
        <Story />
      </div>
    ),
  ],
  args: {
    project: { teamId: 'core-team', id: 'refero', name: 'Refero' },
    candidates,
    canEdit: true,
    hasLoadError: false,
    formatDateTime: createDecisionDateTimeFormatter('ja'),
    t: createTranslator('ja'),
    onReload: () => undefined,
    onDismiss: async () => undefined,
  },
} satisfies Meta<typeof ProjectDecisionCandidatesPanel>

/** Decision candidates panel Storybook metadata. */
export default meta

/** Story type for decision candidates panel examples. */
type Story = StoryObj<typeof meta>

/** A Project member can record or dismiss each candidate. */
export const Editable: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByTestId('project-decision-candidate')).toHaveLength(2)
    await expect(canvas.getAllByRole('button', { name: '見送る' })).toHaveLength(2)
  },
}

/** A viewer can only open each source. */
export const ReadOnly: Story = {
  args: { canEdit: false },
}

/** More candidates exist than are shown. */
export const Truncated: Story = {
  args: { truncated: true },
}

/** Nothing is shown when there are no candidates. */
export const Empty: Story = {
  args: { candidates: [] },
}

/** A failed load offers a retry. */
export const LoadError: Story = {
  args: { candidates: undefined, hasLoadError: true },
}

/** English labels. */
export const English: Story = {
  args: { t: createTranslator('en'), formatDateTime: createDecisionDateTimeFormatter('en') },
}
