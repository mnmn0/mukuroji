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
 * @param typedCostLimitUsd - AI cost limit the operator typed over the saved one; absent leaves the draft as loaded.
 * @returns The rendered HTML.
 */
function renderPanel(readOnly: boolean, typedCostLimitUsd?: string): string {
  const settings = { ...agentSettingsFixture, workItemCostLimitMicroUsd: 12_500_000 }
  const loaded = createAgentSettingsDraft(settings)
  const draft = typedCostLimitUsd === undefined ? loaded : { ...loaded, workItemCostLimitUsd: typedCostLimitUsd }
  return renderToStaticMarkup(
    <AgentSettingsPanel
      acceptanceCriteriaFieldOptions={listAgentAcceptanceCriteriaFieldOptions(agentSettingsConfigurationFixture, draft.acceptanceCriteriaFieldId)}
      configurationState="ready"
      draft={draft}
      hasLoadError={false}
      hasRevisionConflict={false}
      isDirty={typedCostLimitUsd !== undefined}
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

  test('explains an AI cost limit that cannot be saved and keeps the save disabled', () => {
    const saveButton = /<button[^>]*data-testid="agent-settings-save"[^>]*>/
    expect(renderPanel(false, '12.75')).not.toContain(t('agentSettings.costLimit.invalid'))
    expect(renderPanel(false, '12.75').match(saveButton)?.[0]).not.toContain(' disabled=""')
    const invalid = renderPanel(false, '12.345')
    expect(invalid).toContain(t('agentSettings.costLimit.invalid'))
    expect(invalid).toContain('aria-invalid="true"')
    expect(invalid.match(saveButton)?.[0]).toContain(' disabled=""')
  })
})
