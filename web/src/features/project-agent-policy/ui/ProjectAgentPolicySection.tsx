import { useEffect, useMemo, useState } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import {
  createProjectAgentPolicyDraft,
  createUpdateProjectAgentPolicyRequest,
  isProjectAgentPolicyDraftChanged,
  summarizeProjectAgentActivity,
  type ProjectAgentPolicyDraft,
} from '../model/projectAgentPolicyForm'
import { useSaveProjectAgentPolicy } from '../mutations/useSaveProjectAgentPolicy'
import { PROJECT_AGENT_ACTIVITY_DAYS, useProjectAgentActivity } from '../queries/useProjectAgentActivity'
import { useProjectAgentPolicy } from '../queries/useProjectAgentPolicy'
import { ProjectAgentPolicyPanel, type ProjectAgentActivityState } from './ProjectAgentPolicyPanel'

/** Inputs of the Project agent policy section. */
export type ProjectAgentPolicySectionProps = {
  /** Session access token. */
  accessToken: string
  /** Team that owns the Project. */
  teamId: string
  /** Project whose policy is shown. */
  projectId: string
  /** Locale used by the panel. */
  locale: Locale
  /** Whether the deployment runs Software factory; false renders nothing. */
  enabled: boolean
  /** Reports session failures to the Workspace session guard. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /**
   * Hands failures of the policy and activity reads to the shared session handling, so an expired or
   * idle Enterprise session leads to sign-in instead of a load failure notice.
   */
  onAuthenticatedApiErrors?: (errors: readonly unknown[]) => void
}

/** Form values edited from one loaded revision of the policy. */
type ProjectAgentPolicyDraftState = {
  /** Revision the draft was started from, sent as `expectedRevision`. */
  baseRevision: number
  /** Form values. */
  value: ProjectAgentPolicyDraft
}

/**
 * Connects the Project agent policy panel to the Project's policy, its recent Agent Runs, and the save.
 *
 * @param props - Authentication, Project, locale, deployment switch, the session guard, and the
 *   session error handler.
 * @returns The policy panel, or nothing without Software factory.
 */
export function ProjectAgentPolicySection({
  accessToken,
  enabled,
  guardEnterpriseSession,
  locale,
  onAuthenticatedApiErrors,
  projectId,
  teamId,
}: ProjectAgentPolicySectionProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [draftState, setDraftState] = useState<ProjectAgentPolicyDraftState>()
  const policyQuery = useProjectAgentPolicy(accessToken, teamId, projectId, enabled)
  const activityQuery = useProjectAgentActivity(accessToken, teamId, projectId, enabled)
  const saving = useSaveProjectAgentPolicy({
    accessToken,
    guardEnterpriseSession,
    mutatePolicy: policyQuery.mutate,
    projectId,
    teamId,
  })
  const policyError: unknown = policyQuery.error
  const activityError: unknown = activityQuery.error
  useEffect(() => {
    if (!onAuthenticatedApiErrors || (!policyError && !activityError)) return
    onAuthenticatedApiErrors([policyError, activityError].filter(Boolean))
  }, [activityError, onAuthenticatedApiErrors, policyError])
  const policy = policyQuery.data
  const draft = policy ? draftState?.value ?? createProjectAgentPolicyDraft(policy) : undefined
  const baseRevision = draftState?.baseRevision ?? policy?.revision
  const activityState: ProjectAgentActivityState = activityQuery.data
    ? 'ready'
    : activityQuery.error ? 'error' : 'loading'

  if (!enabled) return null

  /**
   * Saves the draft against the revision it was started from.
   */
  const handleSave = () => {
    if (!draft || baseRevision === undefined) return
    void saving.save(createUpdateProjectAgentPolicyRequest(draft, baseRevision)).then((outcome) => {
      if (outcome?.kind === 'saved' || outcome?.kind === 'forbidden') setDraftState(undefined)
    })
  }

  return (
    <ProjectAgentPolicyPanel
      activityDays={PROJECT_AGENT_ACTIVITY_DAYS}
      activityPartial={activityQuery.data?.hasMore === true}
      activityRows={summarizeProjectAgentActivity(activityQuery.data?.runs ?? [])}
      activityState={activityState}
      draft={draft}
      feedback={saving.feedback}
      hasLoadError={Boolean(policyQuery.error)}
      hasRevisionConflict={Boolean(policy && draftState && draftState.baseRevision !== policy.revision)}
      isDirty={Boolean(policy && draft && isProjectAgentPolicyDraftChanged(policy, draft))}
      isLoading={policyQuery.isLoading}
      isSaving={saving.isSaving}
      locale={locale}
      policy={policy}
      readOnly={!policy?.canEdit}
      t={t}
      onDraftChange={(value) => {
        if (!policy) return
        saving.clearFeedback()
        setDraftState({ baseRevision: draftState?.baseRevision ?? policy.revision, value })
      }}
      onReload={() => {
        saving.clearFeedback()
        setDraftState(undefined)
        void policyQuery.mutate()
      }}
      onRetry={() => void policyQuery.mutate()}
      onRetryActivity={() => void activityQuery.mutate()}
      onSave={handleSave}
    />
  )
}
