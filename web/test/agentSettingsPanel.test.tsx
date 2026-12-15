import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { agentSettingsConfigurationFixture, agentSettingsFixture, agentSettingsTeamsFixture } from '../src/features/agent-settings/fixtures'
import {
  createAgentSettingsDraft,
  listAgentAcceptanceCriteriaFieldOptions,
  listAgentReadyStatusOptions,
  listAgentResumableStatusOptions,
} from '../src/features/agent-settings/model/agentSettingsForm'
import { AgentSettingsPanel } from '../src/features/agent-settings/ui/AgentSettingsPanel'
import { createTranslator } from '../src/shared/i18n/i18n'

const t = createTranslator('en')

/** Ignores a panel action the test does not exercise. */
function ignore() {}

/**
 * Renders the panel with loaded settings that carry an AI cost limit.
 *
 * @param readOnly - Whether the operator may only review the settings.
 * @returns The rendered HTML.
 */
function renderPanel(readOnly: boolean): string {
  const settings = { ...agentSettingsFixture, workItemCostLimitMicroUsd: 12_500_000 }
  const draft = createAgentSettingsDraft(settings)
  return renderToStaticMarkup(
    <AgentSettingsPanel
      acceptanceCriteriaFieldOptions={listAgentAcceptanceCriteriaFieldOptions(agentSettingsConfigurationFixture, draft.acceptanceCriteriaFieldId)}
      configurationState="ready"
      draft={draft}
      hasLoadError={false}
      hasRevisionConflict={false}
      isDirty={false}
      isLoading={false}
      isSaving={false}
      locale="en"
      onConfigurationRetry={ignore}
      onDraftChange={ignore}
      onReload={ignore}
      onRetry={ignore}
      onSave={ignore}
      onTeamChange={ignore}
      projectBriefTargets={[]}
      readOnly={readOnly}
      readyStatusOptions={listAgentReadyStatusOptions(agentSettingsConfigurationFixture, draft.readyStatusIds)}
      resumableStatusOptions={listAgentResumableStatusOptions(agentSettingsConfigurationFixture, draft.resumableStatusIds)}
      selectedTeamId={settings.teamId}
      settings={settings}
      t={t}
      teamOptions={agentSettingsTeamsFixture}
    />,
  )
}

describe('Agent settings panel', () => {
  test('shows the AI cost limit only to an operator who can save the settings', () => {
    const editable = renderPanel(false)
    expect(editable).toContain(t('agentSettings.costLimit.title'))
    expect(editable).toContain('value="12.5"')
    expect(renderPanel(true)).not.toContain(t('agentSettings.costLimit.title'))
  })
})
