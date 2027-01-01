import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { triageEntryFixtures } from '../../triage/fixtures'
import { WorkItemTriageProvenance } from './WorkItemTriageProvenance'

/** Storybook metadata for the triage provenance panel of a Work Item page. */
const meta = {
  title: 'Application/Issues/Work Item Triage Provenance',
  component: WorkItemTriageProvenance,
  args: {
    hasMoreSources: false,
    isLoadingMoreSources: false,
    onLoadMoreSources: fn(),
    reverseSources: triageEntryFixtures.slice(0, 2),
    sourceTriageEntryId: 'triage-origin',
    sourcesFailed: false,
    t: createTranslator('ja'),
    teamId: 'core-team',
    triageContextSnapshots: [{
      attachmentMetadataCount: 2,
      availability: 'counts-only',
      commentMetadataCount: 3,
      events: [],
      lastActivityAt: '2026-06-02T09:00:00.000Z',
      mergedAt: '2026-06-03T09:00:00.000Z',
      receivedAt: '2026-06-01T09:00:00.000Z',
      sourceKind: 'email',
      sourceRetentionExpiresAt: '2027-06-01T09:00:00.000Z',
      triageEntryId: 'triage-merged',
      visibilityAtMerge: 'metadata-only',
      watcherMetadataCount: 1,
    }],
  },
} satisfies Meta<typeof WorkItemTriageProvenance>

export default meta

/** Story variants of the Work Item triage provenance panel. */
type Story = StoryObj<typeof meta>

/** The entry a Work Item was created from, entries linked later, and merged context. */
export const Default: Story = {}

/** More linked entries remain, and the next page is read on request. */
export const MoreSources: Story = {
  args: { hasMoreSources: true },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: '受付元を追加で読み込む' }))
    await expect(args.onLoadMoreSources).toHaveBeenCalled()
  },
}

/** The linked entries could not be read, and the read is tried again on request. */
export const SourcesFailed: Story = {
  args: { onRetrySources: fn(), reverseSources: [], sourcesFailed: true, triageContextSnapshots: [] },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: '受付元を再読み込み' }))
    await expect(args.onRetrySources).toHaveBeenCalled()
  },
}
