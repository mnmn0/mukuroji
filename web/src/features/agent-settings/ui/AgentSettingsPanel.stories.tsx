import {
  AGENT_SETTINGS_BRIEF_MAX_BYTES,
  AGENT_SETTINGS_SCHEMA_VERSION,
  type AgentSettings,
} from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  agentSettingsConfigurationFixture,
  agentSettingsFixture,
  agentSettingsTeamsFixture,
} from '../fixtures'
import {
  createAgentSettingsDraft,
  listAgentAcceptanceCriteriaFieldOptions,
  listAgentProjectBriefTargets,
  listAgentReadyStatusOptions,
  listAgentResumableStatusOptions,
} from '../model/agentSettingsForm'
import { AgentSettingsPanel } from './AgentSettingsPanel'

const loadedDraft = createAgentSettingsDraft(agentSettingsFixture)

/** Settings of a Team that never saved its own. */
const defaultSettings: AgentSettings = {
  schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
  teamId: 'team-growth',
  revision: 0,
  leaseMinutes: 30,
  allowTakeoverAfterLeaseExpiry: false,
  readyStatusIds: [],
  resumableStatusIds: [],
  requireAcceptanceCriteria: false,
  requireOriginReview: false,
  projectBriefs: {},
  fileFailedRunsToTriage: false,
  fileStalledRunsToTriage: false,
  notifyAssigneeOfRunEvents: false,
  acceptNewRuns: true,
  artifactRepositories: [],
}

/** Storybook metadata for the Team Agent settings panel. */
const meta = {
  title: 'Application/Agent Settings/Panel',
  component: AgentSettingsPanel,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <main className="min-h-screen bg-[var(--workbench-canvas)] p-6 max-[480px]:p-3">
        <div className="mx-auto max-w-5xl">
          <Story />
        </div>
      </main>
    ),
  ],
  args: {
    acceptanceCriteriaFieldOptions: listAgentAcceptanceCriteriaFieldOptions(
      agentSettingsConfigurationFixture,
      loadedDraft.acceptanceCriteriaFieldId,
    ),
    configurationState: 'ready',
    draft: loadedDraft,
    hasLoadError: false,
    hasRevisionConflict: false,
    isDirty: false,
    isLoading: false,
    isSaving: false,
    locale: 'en',
    onConfigurationRetry: fn(),
    onDraftChange: fn(),
    onReload: fn(),
    onRetry: fn(),
    onSave: fn(),
    onTeamChange: fn(),
    projectBriefTargets: listAgentProjectBriefTargets(
      agentSettingsTeamsFixture[0]?.projects ?? [],
      agentSettingsFixture.projectBriefs,
    ),
    readOnly: false,
    readyStatusOptions: listAgentReadyStatusOptions(agentSettingsConfigurationFixture, loadedDraft.readyStatusIds),
    resumableStatusOptions: listAgentResumableStatusOptions(agentSettingsConfigurationFixture, loadedDraft.resumableStatusIds),
    selectedTeamId: agentSettingsFixture.teamId,
    settings: agentSettingsFixture,
    t: createTranslator('en'),
    teamOptions: agentSettingsTeamsFixture,
  },
} satisfies Meta<typeof AgentSettingsPanel>

export default meta

/** Story type for the Agent settings panel. */
type Story = StoryObj<typeof meta>

/** A Team manager edits loaded settings; the save is enabled once a value changes. */
export const ManagerEditing: Story = {
  args: {
    draft: { ...loadedDraft, leaseMinutes: '60', readyStatusIds: ['ready', 'triage'] },
    isDirty: true,
  },
}

/** The settings were saved. */
export const Saved: Story = {
  args: { feedback: { kind: 'saved' } },
}

/** A member who is not a Team manager reviews the settings without a save action. */
export const ReadOnly: Story = {
  args: { readOnly: true },
}

/** The settings are being read for the first time. */
export const Loading: Story = {
  args: { draft: undefined, isLoading: true, settings: undefined },
}

/** Reading the settings failed; the error stays visible with a retry action. */
export const LoadError: Story = {
  args: { draft: undefined, hasLoadError: true, settings: undefined },
}

/** The Team's workflow and fields could not be loaded; the rest of the form stays usable. */
export const ConfigurationError: Story = {
  args: { configurationState: 'error' },
}

/** Someone else saved the settings first; the save is blocked until the operator reloads. */
export const Conflict: Story = {
  args: {
    draft: { ...loadedDraft, leaseMinutes: '90' },
    feedback: { kind: 'conflict' },
    isDirty: true,
  },
}

/** A brief over the size limit blocks the save and shows its counter as an error. */
export const OverLimit: Story = {
  args: {
    draft: { ...loadedDraft, brief: 'x'.repeat(AGENT_SETTINGS_BRIEF_MAX_BYTES + 120) },
    isDirty: true,
  },
}

/** Saved settings that limit the AI cost of each Work Item to 12.50 USD. */
const costLimitedSettings: AgentSettings = { ...agentSettingsFixture, workItemCostLimitMicroUsd: 12_500_000 }

/** A Team manager reads the saved AI cost limit per Work Item as a USD amount. */
export const CostLimitSaved: Story = {
  args: {
    draft: createAgentSettingsDraft(costLimitedSettings),
    settings: costLimitedSettings,
  },
}

/** An AI cost limit with more than two decimals is explained under the field and blocks the save. */
export const CostLimitInvalid: Story = {
  args: {
    draft: { ...createAgentSettingsDraft(costLimitedSettings), workItemCostLimitUsd: '12.345' },
    isDirty: true,
    settings: costLimitedSettings,
  },
}

/** A Team whose settings were never saved, without Projects or selected statuses. */
export const Defaults: Story = {
  args: {
    acceptanceCriteriaFieldOptions: listAgentAcceptanceCriteriaFieldOptions(agentSettingsConfigurationFixture, ''),
    draft: createAgentSettingsDraft(defaultSettings),
    projectBriefTargets: [],
    readyStatusOptions: listAgentReadyStatusOptions(agentSettingsConfigurationFixture, []),
    resumableStatusOptions: listAgentResumableStatusOptions(agentSettingsConfigurationFixture, []),
    selectedTeamId: defaultSettings.teamId,
    settings: defaultSettings,
  },
}

/** Japanese labels for the manager view. */
export const Japanese: Story = {
  args: { locale: 'ja', t: createTranslator('ja') },
}
