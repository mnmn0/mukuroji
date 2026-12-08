import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  projectAgentActivityRunsFixture,
  projectAgentPolicyDefaultFixture,
  projectAgentPolicyFixture,
} from '../fixtures'
import {
  createProjectAgentPolicyDraft,
  summarizeProjectAgentActivity,
} from '../model/projectAgentPolicyForm'
import { PROJECT_AGENT_ACTIVITY_DAYS } from '../queries/useProjectAgentActivity'
import { ProjectAgentPolicyPanel } from './ProjectAgentPolicyPanel'

const loadedDraft = createProjectAgentPolicyDraft(projectAgentPolicyFixture)

/** Storybook metadata for the Project agent runtime policy panel. */
const meta = {
  title: 'Application/Project Agent Policy/Panel',
  component: ProjectAgentPolicyPanel,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <main className="min-h-screen bg-[var(--workbench-canvas)] p-6 max-[480px]:p-3">
        <div className="mx-auto max-w-3xl">
          <Story />
        </div>
      </main>
    ),
  ],
  args: {
    activityDays: PROJECT_AGENT_ACTIVITY_DAYS,
    activityPartial: false,
    activityRows: summarizeProjectAgentActivity(projectAgentActivityRunsFixture),
    activityState: 'ready',
    draft: loadedDraft,
    hasLoadError: false,
    hasRevisionConflict: false,
    isDirty: false,
    isLoading: false,
    isSaving: false,
    locale: 'en',
    onDraftChange: fn(),
    onReload: fn(),
    onRetry: fn(),
    onRetryActivity: fn(),
    onSave: fn(),
    policy: projectAgentPolicyFixture,
    readOnly: false,
    t: createTranslator('en'),
  },
} satisfies Meta<typeof ProjectAgentPolicyPanel>

export default meta

/** Story type for the Project agent policy panel. */
type Story = StoryObj<typeof meta>

/** A Project manager reviews a Project that allows Claude Code and Codex. */
export const ManagerReviewing: Story = {}

/** The manager ticked another runtime, so the save is enabled. */
export const ManagerEditing: Story = {
  args: {
    draft: { allowedRuntimes: ['claude-code', 'codex', 'kiro'] },
    isDirty: true,
  },
}

/** No runtime is ticked, which allows every runtime. */
export const EveryRuntimeAllowed: Story = {
  args: {
    draft: { allowedRuntimes: [] },
    isDirty: true,
    policy: projectAgentPolicyDefaultFixture,
  },
}

/** The policy was saved. */
export const Saved: Story = {
  args: { feedback: { kind: 'saved' } },
}

/** Someone else saved the policy first; the save is blocked until the manager reloads. */
export const Conflict: Story = {
  args: {
    draft: { allowedRuntimes: ['codex'] },
    feedback: { kind: 'conflict' },
    isDirty: true,
  },
}

/** A member who is not a Project manager reviews the policy without a save action. */
export const ReadOnly: Story = {
  args: {
    policy: { ...projectAgentPolicyFixture, canEdit: false },
    readOnly: true,
  },
}

/** No Agent Run finished on the Project in the period. */
export const WithoutRecentRuns: Story = {
  args: { activityRows: [] },
}

/** The recent Agent Runs could not be read; the policy stays usable. */
export const ActivityError: Story = {
  args: { activityState: 'error' },
}

/** The policy is being read for the first time. */
export const Loading: Story = {
  args: { draft: undefined, isLoading: true, policy: undefined },
}

/** Reading the policy failed; the error stays visible with a retry action. */
export const LoadError: Story = {
  args: { draft: undefined, hasLoadError: true, policy: undefined },
}
