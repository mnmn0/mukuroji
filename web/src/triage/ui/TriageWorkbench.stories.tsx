import { MemoryRouter } from 'react-router'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  DEFAULT_WORK_ITEM_TYPE,
  type WorkItemConfiguration,
} from '@mukuroji/contracts'
import type {
  AiAssistanceGeneration,
  CreateCustomerRequestFromTriageInput,
  CustomerRequest,
  GenerateAiAssistanceRequest,
} from '@mukuroji/contracts'
import { useState } from 'react'
import { expect, fn, userEvent, within } from 'storybook/test'
import type { AiAssistanceController } from '../../features/ai-assistance/mutations/useAiAssistanceController'
import { aiTriageGenerationFixture } from '../../features/ai-assistance/fixtures'
import { agentSettingsConfigurationFixture, agentSettingsFixture } from '../../features/agent-settings/fixtures'
import { createTranslator } from '../../shared/i18n/i18n'
import {
  triageConfigurationFixture,
  triageEntryFixtures,
} from '../fixtures'
import {
  createTriageEntryView,
} from '../model/triageView'
import { TriageWorkbench, type TriageWorkbenchProps } from './TriageWorkbench'

const entryViews = triageEntryFixtures.map((entry) =>
  createTriageEntryView(entry, new Date('2026-08-09T01:30:00.000Z'))
)
const eligibleAssigneeIdsByProject = new Map([
  ['launch-readiness', new Set(['member-ada'])],
  ['launch-support', new Set(['member-ada'])],
])
const onAction = fn(async () => triageEntryFixtures[0] ?? Promise.reject(new Error('Missing fixture')))
const onSaveConfiguration = fn(async () => triageConfigurationFixture)
const customerOptions = [
  { id: 'acme', name: 'Acme Corporation' },
  { id: 'globex', name: 'Globex Industries' },
]
const onCreateCustomerRequest = fn(async (
  _entryId: string,
  input: CreateCustomerRequestFromTriageInput,
): Promise<CustomerRequest> => ({
  createdAt: '2026-08-09T00:20:00.000Z',
  customerId: input.customerId,
  id: 'customer-request-1',
  importance: input.importance,
  originalMessage: 'Create a shared launch follow-up item.',
  projectLinks: [],
  receivedAt: '2026-08-08T23:40:00.000Z',
  revision: 1,
  schemaVersion: 1,
  source: { canNotify: false, kind: 'form' },
  status: 'requested',
  triageEntryId: 'triage-form-1',
  updatedAt: '2026-08-09T00:20:00.000Z',
  workItemLinks: [],
  workspaceId: 'workspace-demo',
}))
const onRetryCustomerOptions = fn()

const meta = {
  title: 'Application/Triage/Team Workbench',
  component: TriageWorkbench,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <MemoryRouter>
        <main className="min-h-screen bg-[var(--workbench-page)]">
          <Story />
        </main>
      </MemoryRouter>
    ),
  ],
  args: {
    canManageConfiguration: true,
    configuration: triageConfigurationFixture,
    entries: entryViews,
    filters: {},
    locale: 'en',
    onAction,
    onBackToQueue: fn(),
    onFiltersChange: fn(),
    onSaveConfiguration,
    onSelectEntry: fn(),
    onViewChange: fn(),
    routeView: 'queue',
    workItemConfiguration: agentSettingsConfigurationFixture,
    agentSettings: agentSettingsFixture,
    selectedEntry: entryViews[0],
    t: createTranslator('en'),
    teamId: 'core-team',
    visibleProjectIds: ['launch-readiness', 'launch-support'],
    eligibleAssigneeIdsByProject,
  },
} satisfies Meta<typeof TriageWorkbench>

/** Storybook metadata for the Team triage workbench. */
export default meta

/** Story type for the Team triage workbench. */
type Story = StoryObj<typeof meta>

/** Multi-source requests in promised-deadline order. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const firstEntry = canvas.getByTestId('triage-entry-triage-chat-1')
    const nextEntry = canvas.getByTestId('triage-entry-triage-email-1')
    firstEntry.focus()
    await userEvent.keyboard('{ArrowDown}')
    await expect(nextEntry).toHaveFocus()

    const createButton = canvas.getByRole('button', { name: /Create/ })
    createButton.focus()
    onAction.mockClear()
    await userEvent.keyboard('a')
    await expect(canvas.getByTestId('triage-action-create')).toBeVisible()
    await expect(canvas.getByTestId('triage-requester-outcome')).toBeVisible()
    await expect(onAction).not.toHaveBeenCalled()
  },
}

/**
 * 起票 starts with acceptance criteria drafted from the request and says whether an agent can take
 * the Work Item; the edited criteria go with the decision.
 */
export const CreateWithCriteriaDraft: Story = {
  args: {
    workItemConfiguration: {
      ...agentSettingsConfigurationFixture,
      workflow: {
        ...agentSettingsConfigurationFixture.workflow,
        transitions: [{ fromStatusId: 'backlog', toStatusId: 'ready' }],
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /Create/ }))
    const form = within(canvas.getByTestId('triage-action-create'))
    const criterion = form.getByRole('textbox', { name: /Criterion 1/ })
    await expect(criterion).toHaveValue(
      'What "Workspace provisioning blocks customer launch" asked for is done, and the requester can check it',
    )
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('move it to "Ready"')
    await userEvent.click(form.getByRole('button', { name: /Remove: Criterion 1/ }))
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('the draft has none')
    await userEvent.click(form.getByRole('button', { name: 'Add criterion' }))
    await userEvent.type(form.getByRole('textbox', { name: /Criterion 1/ }), 'Customers finish provisioning')
    onAction.mockClear()
    await userEvent.click(canvas.getByRole('button', { name: 'Run' }))
    await expect(onAction).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ acceptanceCriteria: [{ text: 'Customers finish provisioning', satisfied: false }] }),
    )
  },
}

/** Typing into the Team's criteria field counts as criteria for the agent check. */
export const CreateWithCriteriaField: Story = {
  args: {
    workItemConfiguration: {
      ...agentSettingsConfigurationFixture,
      workflow: {
        ...agentSettingsConfigurationFixture.workflow,
        transitions: [{ fromStatusId: 'backlog', toStatusId: 'ready' }],
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /Create/ }))
    const form = within(canvas.getByTestId('triage-action-create'))
    await userEvent.click(form.getByRole('button', { name: /Remove: Criterion 1/ }))
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('the draft has none')
    await userEvent.type(form.getByRole('textbox', { name: /Definition of done/ }), 'Customers finish provisioning')
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('move it to "Ready"')
    await userEvent.clear(form.getByRole('textbox', { name: /Definition of done/ }))
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('the draft has none')
  },
}

/** A criteria field that leaves with the Type comes back empty, and the agent check follows it. */
export const CreateWithCriteriaFieldTypeSwitch: Story = {
  args: {
    workItemConfiguration: {
      ...agentSettingsConfigurationFixture,
      workflow: {
        ...agentSettingsConfigurationFixture.workflow,
        transitions: [{ fromStatusId: 'backlog', toStatusId: 'ready' }],
      },
      workItemTypes: [
        {
          ...DEFAULT_WORK_ITEM_TYPE,
          customFieldIds: ['definition-of-done'],
          defaultWorkflowId: agentSettingsConfigurationFixture.workflow.id,
        },
        {
          ...DEFAULT_WORK_ITEM_TYPE,
          customFieldIds: [],
          defaultWorkflowId: agentSettingsConfigurationFixture.workflow.id,
          id: 'bug',
          name: 'Bug',
          sortOrder: 1,
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /Create/ }))
    const form = within(canvas.getByTestId('triage-action-create'))
    await userEvent.click(form.getByRole('button', { name: /Remove: Criterion 1/ }))
    await userEvent.type(form.getByRole('textbox', { name: /Definition of done/ }), 'Customers finish provisioning')
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('move it to "Ready"')
    const typeSelect = form.getByRole('combobox', { name: 'Work Item Type' })
    await userEvent.selectOptions(typeSelect, 'bug')
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('the draft has none')
    await userEvent.selectOptions(typeSelect, DEFAULT_WORK_ITEM_TYPE.id)
    await expect(form.getByRole('textbox', { name: /Definition of done/ })).toHaveValue('')
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('the draft has none')
  },
}

/** An agent cannot take the Work Item because the Team stopped new runs. */
export const CreateWhileRunsStopped: Story = {
  args: { agentSettings: { ...agentSettingsFixture, acceptNewRuns: false }, explicitEntryId: 'triage-chat-1' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /Create/ }))
    await expect(canvas.getByTestId('triage-agent-delegation')).toHaveTextContent('stopped new runs')
  },
}

/** Stable split-pane skeleton while the queue and detail load. */
export const Loading: Story = {
  args: {
    entries: [],
    isDetailLoading: true,
    isQueueLoading: true,
    selectedEntry: undefined,
  },
}

/** Queue empty state with no active filters. */
export const Empty: Story = {
  args: {
    entries: [],
    selectedEntry: undefined,
  },
}

/** Retryable queue and detail load failures. */
export const LoadError: Story = {
  args: {
    detailErrorMessage: 'The triage details could not be loaded.',
    entries: [],
    onRetryDetail: fn(),
    onRetryQueue: fn(),
    queueErrorMessage: 'The triage queue could not be loaded.',
    selectedEntry: undefined,
  },
}

/** Dedicated Team queue permission boundary. */
export const PermissionDenied: Story = {
  args: { isQueuePermissionDenied: true },
}

/** Source body, requester email, routing, and reply actions removed by metadata-only access. */
export const MetadataOnly: Story = {
  args: {
    explicitEntryId: 'triage-email-1',
    selectedEntry: entryViews[1],
  },
}

/** Editable routing, rotation, SLA, escalation, and retention configuration. */
export const Settings: Story = {
  args: { routeView: 'settings' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    onSaveConfiguration.mockClear()
    await userEvent.click(canvas.getByRole('button', { name: 'Save settings' }))
    await expect(onSaveConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: triageConfigurationFixture.revision,
    }))
  },
}

/** Mobile queue drill-in shows one surface at a time. */
export const MobileDetail: Story = {
  args: { explicitEntryId: 'triage-chat-1' },
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
}

/** Accepted Triage Entry can be retained as a Customer Request with an explicit Customer. */
export const CustomerRequestAssociation: Story = {
  args: {
    customerOptions,
    explicitEntryId: 'triage-form-1',
    onCreateCustomerRequest,
    selectedEntry: entryViews[2],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Customer organization' }),
      'acme',
    )
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Importance signal' }),
      'high',
    )
    await userEvent.click(canvas.getByRole('button', { name: 'Save as Customer Request' }))
    await expect(onCreateCustomerRequest).toHaveBeenCalledWith('triage-form-1', {
      customerId: 'acme',
      expectedRevision: 4,
      importance: 'high',
    })
  },
}

/** Accepted Triage Entry keeps an explicit retry state when Customer options fail to load.
 *
 * The play function verifies the safe alert and the explicit reload callback.
 */
export const CustomerRequestAssociationError: Story = {
  args: {
    customerOptionsErrorMessage: 'Customers could not be loaded.',
    explicitEntryId: 'triage-form-1',
    onCreateCustomerRequest,
    onRetryCustomerOptions,
    selectedEntry: entryViews[2],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    onRetryCustomerOptions.mockClear()
    await expect(canvas.getByRole('alert')).toHaveTextContent('Customers could not be loaded.')
    await userEvent.click(canvas.getByRole('button', { name: 'Reload' }))
    await expect(onRetryCustomerOptions).toHaveBeenCalledTimes(1)
  },
}

const onAiTriageAction = fn(async () => triageEntryFixtures[0] ?? Promise.reject(new Error('Missing fixture')))
const onTeamTriageAiGenerate = fn(async (input: GenerateAiAssistanceRequest): Promise<AiAssistanceGeneration> => {
  void input
  return aiTriageGenerationFixture
})

/** Full-visibility flow where AI adoption only prefills the existing Assign form. */
export const AiDraftAdoption: Story = {
  args: {
    accessToken: 'storybook-access-token',
    onAction: onAiTriageAction,
  },
  render: (args) => <AiTriageWorkbenchStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    onAiTriageAction.mockClear()
    onTeamTriageAiGenerate.mockClear()

    await userEvent.click(canvas.getByRole('button', { name: 'Generate draft' }))
    await expect(onTeamTriageAiGenerate).toHaveBeenCalledWith({
      locale: 'en',
      source: {
        expectedRevision: 3,
        teamId: 'core-team',
        triageEntryId: 'triage-chat-1',
        type: 'triage-entry',
      },
      task: 'triage',
    })
    await expect(canvas.getByText('Unblock customer Workspace provisioning')).toBeVisible()
    await expect(onAiTriageAction).not.toHaveBeenCalled()

    await userEvent.click(canvas.getByRole('button', { name: 'Use in Accept / Assign form' }))
    await expect(canvas.getByRole('textbox', { name: 'Owner user ID' })).toHaveValue('member-ada')
    await expect(canvas.getByRole('textbox', { name: 'Project ID' })).toHaveValue('launch-readiness')
    await expect(onAiTriageAction).not.toHaveBeenCalled()

    await userEvent.click(canvas.getByRole('button', { name: 'Review and apply' }))
    await expect(onAiTriageAction).toHaveBeenCalledWith(
      'triage-chat-1',
      expect.objectContaining({
        action: 'assign',
        expectedRevision: 3,
        ownerUserId: 'member-ada',
        projectId: 'launch-readiness',
      }),
    )
  },
}

/** Confirms a dirty routing field before recording the AI approval decision. */
export const AiDraftRoutingReplacementConfirmation: Story = {
  args: {
    accessToken: 'storybook-access-token',
    onAction: onAiTriageAction,
  },
  render: (args) => <AiTriageWorkbenchStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(canvas.getByRole('button', { name: 'Change routing' }))
    await userEvent.clear(canvas.getByRole('textbox', { name: 'Owner user ID' }))
    await userEvent.type(canvas.getByRole('textbox', { name: 'Owner user ID' }), 'member-manual')
    await userEvent.click(canvas.getByRole('button', { name: 'Generate draft' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Use in Accept / Assign form' }))

    await expect(canvas.getByRole('alert')).toHaveTextContent('Keep or replace your manual conversion edits?')
    await userEvent.click(canvas.getByRole('button', { name: 'Keep manual edits' }))
    await expect(canvas.getByRole('textbox', { name: 'Owner user ID' })).toHaveValue('member-manual')
    await expect(canvas.getByRole('button', { name: 'Use in Accept / Assign form' })).toBeVisible()

    await userEvent.click(canvas.getByRole('button', { name: 'Use in Accept / Assign form' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Replace with AI draft' }))
    await expect(canvas.getByRole('textbox', { name: 'Owner user ID' })).toHaveValue('member-ada')
  },
}

/** AI-suggested acceptance criteria replace the edited 起票 criteria only after the operator confirms. */
export const AiDraftCriteriaAdoption: Story = {
  args: {
    accessToken: 'storybook-access-token',
    onAction: onAiTriageAction,
  },
  render: (args) => <AiTriageWorkbenchStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    onAiTriageAction.mockClear()
    onTeamTriageAiGenerate.mockImplementationOnce(async () => ({
      ...aiTriageGenerationFixture,
      content: {
        ...aiTriageGenerationFixture.content,
        draft: {
          kind: 'triage',
          customFields: [],
          acceptanceCriteria: [{
            value: 'Customers can finish Workspace provisioning',
            reason: 'The source says provisioning blocks the launch.',
            confidence: 'high',
            citationIds: ['citation-triage-1'],
          }],
        },
      },
    }))

    await userEvent.click(canvas.getByRole('button', { name: /Create/ }))
    const form = within(canvas.getByTestId('triage-action-create'))
    await userEvent.clear(form.getByRole('textbox', { name: /Criterion 1/ }))
    await userEvent.type(form.getByRole('textbox', { name: /Criterion 1/ }), 'Typed by hand')
    await userEvent.click(canvas.getByRole('button', { name: 'Generate draft' }))
    await expect(canvas.getByText('Acceptance criterion · 1')).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: 'Use in Accept / Assign form' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Replace with AI draft' }))
    await expect(form.getByRole('textbox', { name: /Criterion 1/ }))
      .toHaveValue('Customers can finish Workspace provisioning')

    await userEvent.click(canvas.getByRole('button', { name: 'Run' }))
    await expect(onAiTriageAction).toHaveBeenCalledWith(
      'triage-chat-1',
      expect.objectContaining({
        action: 'accept',
        mode: 'create',
        acceptanceCriteria: [{ text: 'Customers can finish Workspace provisioning', satisfied: false }],
      }),
    )
  },
}

/** A draft with an owner opens Assign as before; its criteria wait for 起票. */
export const AiDraftCriteriaWithOwner: Story = {
  args: {
    accessToken: 'storybook-access-token',
    onAction: onAiTriageAction,
  },
  render: (args) => <AiTriageWorkbenchStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const content = aiTriageGenerationFixture.content
    onTeamTriageAiGenerate.mockImplementationOnce(async () => ({
      ...aiTriageGenerationFixture,
      content: {
        ...content,
        draft: {
          ...content.draft,
          acceptanceCriteria: [{
            value: 'Customers can finish Workspace provisioning',
            reason: 'The source says provisioning blocks the launch.',
            confidence: 'high',
            citationIds: ['citation-triage-1'],
          }],
        },
      },
    }))

    await userEvent.click(canvas.getByRole('button', { name: 'Generate draft' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Use in Accept / Assign form' }))
    await expect(canvas.getByRole('textbox', { name: 'Owner user ID' })).toHaveValue('member-ada')
    await expect(canvas.queryByTestId('triage-action-create')).toBeNull()

    await userEvent.click(canvas.getByRole('button', { name: /Create/ }))
    const form = within(canvas.getByTestId('triage-action-create'))
    await expect(form.getByRole('textbox', { name: /Criterion 1/ }))
      .toHaveValue('Customers can finish Workspace provisioning')
  },
}

/** Phone-width full-visibility detail with the flat AI evidence rail. */
export const AiDraftMobileDetail: Story = {
  args: {
    accessToken: 'storybook-access-token',
    explicitEntryId: 'triage-chat-1',
    onAction: onAiTriageAction,
  },
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
  },
  render: (args) => <AiTriageWorkbenchStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'Generate draft' }))
    await expect(canvas.getByText('Unblock customer Workspace provisioning')).toBeVisible()
  },
}

/**
 * Supplies a stateful deterministic AI controller for Storybook without issuing Bedrock requests.
 *
 * @param props - Triage workbench story props passed to the rendered surface.
 * @returns A triage workbench wired to the in-memory generation controller.
 */
function AiTriageWorkbenchStory(props: TriageWorkbenchProps) {
  const [generation, setGeneration] = useState<AiAssistanceGeneration>()
  const controller: AiAssistanceController = {
    cancelGeneration: () => undefined,
    decide: async (outcome) => {
      if (!generation) return undefined
      const decidedGeneration: AiAssistanceGeneration = {
        ...generation,
        decision: { decidedAt: '2026-08-25T01:16:00.000Z', outcome },
        revision: generation.revision + 1,
      }
      setGeneration(decidedGeneration)
      return decidedGeneration
    },
    generate: async (input) => {
      const generated = await onTeamTriageAiGenerate(input)
      setGeneration(generated)
      return generated
    },
    generation,
    isDecisionPending: false,
    isFeedbackPending: false,
    isGenerating: false,
    reset: () => setGeneration(undefined),
    revalidateGeneration: async () => generation,
    sendFeedback: async () => undefined,
  }

  return <TriageWorkbench {...props} aiAssistanceController={controller} />
}

/** Team configuration with two active Work Item types, so a late routed type could swap the form. */
const twoTypeWorkItemConfiguration = {
  ...agentSettingsConfigurationFixture,
  customFields: [
    { id: 'customer-impact', name: 'Customer impact', type: 'text', sortOrder: 0, required: false },
    {
      id: 'release-note',
      name: 'Release note',
      type: 'text',
      sortOrder: 1,
      required: false,
      projectIds: ['project-late'],
    },
  ],
  workItemTypes: [
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      customFieldIds: ['customer-impact', 'release-note'],
      defaultWorkflowId: agentSettingsConfigurationFixture.workflow.id,
    },
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      customFieldIds: ['customer-impact', 'release-note'],
      defaultWorkflowId: agentSettingsConfigurationFixture.workflow.id,
      id: 'bug',
      name: 'Bug',
      sortOrder: 1,
    },
  ],
} satisfies WorkItemConfiguration

/**
 * The form submission arrives after 起票 opened, and 起票 is chosen again; the type, the Project and
 * the text the operator typed, including a Project-only field, stay put.
 */
export const RoutedTypeArrivesLate: Story = {
  args: { workItemConfiguration: twoTypeWorkItemConfiguration },
  render: (args) => <LateRoutedTypeStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const createButton = canvas.getByRole('button', { name: /Create/ })
    createButton.focus()
    await userEvent.keyboard('a')
    const typeSelect = canvas.getByRole('combobox', { name: 'Work Item Type' })
    if (!(typeSelect instanceof HTMLSelectElement)) throw new Error('Missing type select.')
    const openedType = typeSelect.value
    const routedType = Array.from(typeSelect.options).find((option) => option.value !== openedType)?.value
    if (!routedType) throw new Error('The fixture needs two Work Item types.')
    const impact = canvas.getByRole('textbox', { name: /Customer impact/ })
    await userEvent.type(impact, 'Typed before the form arrived')
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: 'Routed type (story control)' }), routedType)
    await expect(typeSelect).toHaveValue(openedType)
    await expect(canvas.getByRole('textbox', { name: /Customer impact/ })).toHaveValue('Typed before the form arrived')
    const projectInput = canvas.getByRole('textbox', { name: 'Project ID' })
    await userEvent.clear(projectInput)
    await userEvent.type(projectInput, 'project-late')
    await userEvent.type(canvas.getByRole('textbox', { name: /Release note/ }), 'Project-only note')
    createButton.focus()
    await userEvent.keyboard('a')
    await expect(canvas.getByRole('combobox', { name: 'Work Item Type' })).toHaveValue(openedType)
    await expect(canvas.getByRole('textbox', { name: 'Project ID' })).toHaveValue('project-late')
    await expect(canvas.getByRole('textbox', { name: /Customer impact/ })).toHaveValue('Typed before the form arrived')
    await expect(canvas.getByRole('textbox', { name: /Release note/ })).toHaveValue('Project-only note')
  },
}

/** A field left blank stays blank when the form's mapped values arrive after 起票 opened. */
export const LateFormValueLeftBlank: Story = {
  args: { workItemConfiguration: twoTypeWorkItemConfiguration },
  render: (args) => <LateRoutedTypeStory {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const createButton = canvas.getByRole('button', { name: /Create/ })
    createButton.focus()
    await userEvent.keyboard('a')
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: 'Routed type (story control)' }), 'bug')
    await expect(canvas.getByRole('textbox', { name: /Customer impact/ })).toHaveValue('')
    onAction.mockClear()
    await userEvent.click(canvas.getByRole('button', { name: 'Run' }))
    await expect(onAction).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        customFieldValues: expect.objectContaining({ 'customer-impact': null }),
      }),
    )
  },
}

/**
 * Renders the workbench with a story control that delivers the form's routed type and mapped values late.
 *
 * @param props - Workbench props from the story args.
 * @returns The workbench and the story control.
 */
function LateRoutedTypeStory(props: TriageWorkbenchProps) {
  const [preferredWorkItemTypeId, setPreferredWorkItemTypeId] = useState<string>()
  return (
    <>
      <label className="sr-only">
        Routed type (story control)
        <select
          onChange={(event) => setPreferredWorkItemTypeId(event.target.value || undefined)}
          value={preferredWorkItemTypeId ?? ''}
        >
          <option value="">none</option>
          {twoTypeWorkItemConfiguration.workItemTypes?.map((type) => (
            <option key={type.id} value={type.id}>{type.name}</option>
          ))}
        </select>
      </label>
      <TriageWorkbench
        {...props}
        initialAcceptCustomFieldValues={preferredWorkItemTypeId ? { 'customer-impact': 'From the form' } : undefined}
        preferredWorkItemTypeId={preferredWorkItemTypeId}
      />
    </>
  )
}
