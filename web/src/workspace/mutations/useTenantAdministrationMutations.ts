import { useRef, useState } from 'react'
import { useSWRConfig } from 'swr'
import type {
  TenantGovernancePolicy,
  TenantOperation,
  TenantProfile,
} from '@mukuroji/contracts'
import {
  pauseTenantOperation,
  requestTenantClosure,
  requestTenantExport,
  resumeTenantOperation,
  updateTenantGovernance,
  updateTenantProfile,
  verifyTenantClosure,
  WorkspaceAccessApiError,
} from '../api'
import {
  createMutationRequestRunner,
  type MutationRequestContext,
} from '../../shared/api/mutationHeaders'
import { isWorkCalendarKey } from '../queries/useWorkCalendar'
import { isWorkspaceCalendarSettingsKey } from '../queries/useWorkspaceCalendarSettings'
import { isWorkspaceTimeEntryCategoriesKey } from '../queries/useWorkspaceTimeEntryCategories'
import { isWorkspaceWorkPhasesKey } from '../queries/useWorkspaceWorkPhases'
import { isWorkspaceInvestmentCategoriesKey } from '../queries/useWorkspaceInvestmentCategories'

/** Stable error view returned by tenant administration mutations. */
export type TenantAdministrationMutationError = {
  /** Whether the API supplied a safe user-facing message. */
  kind: 'api' | 'unexpected'
  /** Safe API message when the error came from the authenticated API boundary. */
  message?: string
}

/** Dependencies used by tenant administration mutations. */
type TenantAdministrationMutationInput = {
  /** Bearer token used for authenticated tenant mutations. */
  accessToken: string
  /** Revalidates the tenant aggregate after a successful mutation. */
  refresh(): Promise<unknown>
}

/** Supported active-operation control actions. */
type TenantOperationAction = 'pause' | 'resume' | 'verify'

/**
 * Owns tenant administration mutation requests, deduplication, and cache refresh.
 *
 * @param input - Authentication and query-refresh dependencies.
 * @returns Mutation state and tenant administration commands.
 */
export function useTenantAdministrationMutations({
  accessToken,
  refresh,
}: TenantAdministrationMutationInput) {
  const mutationRunner = useRef(createMutationRequestRunner()).current
  const { mutate: mutateGlobal } = useSWRConfig()
  const [isSaving, setIsSaving] = useState(false)
  const [actionError, setActionError] =
    useState<TenantAdministrationMutationError>()

  /** Executes one deduplicated mutation and optionally refreshes the tenant aggregate. */
  async function runMutation<Result>(
    operationKey: string,
    fingerprint: string,
    request: (context: MutationRequestContext) => Promise<Result>,
    refreshAfterSuccess = true,
  ): Promise<boolean> {
    setIsSaving(true)
    setActionError(undefined)
    try {
      await mutationRunner.run(operationKey, fingerprint, request)
      if (refreshAfterSuccess) await refresh()
      return true
    } catch (error) {
      setActionError(error instanceof WorkspaceAccessApiError
        ? { kind: 'api', message: error.message }
        : { kind: 'unexpected' })
      return false
    } finally {
      setIsSaving(false)
    }
  }

  /** Saves the current tenant profile draft. */
  async function saveProfile(profile: TenantProfile): Promise<boolean> {
    const saved = await runMutation(
      'tenant-profile',
      JSON.stringify(profile),
      async (context) => {
        const updated = await updateTenantProfile(accessToken, {
          region: profile.region,
          locale: profile.locale,
          defaultPolicy: profile.defaultPolicy,
          ...(profile.calendar ? { calendar: profile.calendar } : {}),
          ...(profile.weeklyReportReminders ? { weeklyReportReminders: profile.weeklyReportReminders } : {}),
          ...(profile.planningUpdateTemplate ? { planningUpdateTemplate: profile.planningUpdateTemplate } : {}),
          ...(profile.timeEntryCategories ? { timeEntryCategories: profile.timeEntryCategories } : {}),
          ...(profile.workPhases ? { workPhases: profile.workPhases } : {}),
          ...(profile.investmentCategories ? { investmentCategories: profile.investmentCategories } : {}),
          ...(profile.fileTypes ? { fileTypes: profile.fileTypes } : {}),
          ...(profile.defaultCurrency ? { defaultCurrency: profile.defaultCurrency } : {}),
          ...(profile.agentCost ? { agentCost: profile.agentCost } : {}),
          expectedRevision: profile.revision,
        }, context)
        // The saved categories reach the timesheets as soon as the server accepts them, even if
        // reloading the profile afterwards fails.
        const savedCategories = updated.timeEntryCategories ?? profile.timeEntryCategories
        if (savedCategories) {
          await mutateGlobal(isWorkspaceTimeEntryCategoriesKey, savedCategories, { revalidate: false })
            .catch(() => undefined)
        }
        const savedInvestment = updated.investmentCategories ?? profile.investmentCategories
        if (savedInvestment) {
          await mutateGlobal(isWorkspaceInvestmentCategoriesKey, savedInvestment, { revalidate: false })
            .catch(() => undefined)
        }
        const savedPhases = updated.workPhases ?? profile.workPhases
        if (savedPhases) {
          await mutateGlobal(isWorkspaceWorkPhasesKey, savedPhases, { revalidate: false })
            .catch(() => undefined)
        }
        // Timesheets read the week start through their own query, which may not be mounted now,
        // so the saved value is written into every cached entry instead of only revalidating
        // mounted ones. It is written before the profile reload so calendar previews built on
        // the old Workspace rules are invalidated as soon as the server accepts the save.
        if (profile.calendar) {
          await mutateGlobal(isWorkspaceCalendarSettingsKey, profile.calendar, { revalidate: false })
            .catch(() => undefined)
          // Team and Project calendars that inherit Workspace weekdays stay on the same settings
          // page, so they are read again instead of keeping the weekdays from before the save.
          void mutateGlobal(isWorkCalendarKey).catch(() => undefined)
        }
        return updated
      },
    )
    return saved
  }

  /** Saves the current tenant governance draft. */
  async function saveGovernance(
    governance: TenantGovernancePolicy,
  ): Promise<boolean> {
    return await runMutation(
      'tenant-governance',
      JSON.stringify(governance),
      (context) => updateTenantGovernance(accessToken, {
        auditRetentionDays: governance.auditRetentionDays,
        legalHold: governance.legalHold,
        dataResidency: governance.dataResidency,
        encryptionKeyPolicy: governance.encryptionKeyPolicy,
        expectedRevision: governance.revision,
      }, context),
    )
  }

  /** Pauses, resumes, or verifies one tenant lifecycle operation. */
  async function runOperation(
    operation: TenantOperation,
    action: TenantOperationAction,
  ): Promise<boolean> {
    return await runMutation(
      `tenant-operation-${operation.operationId}`,
      `${operation.operationId}:${action}:${operation.revision}`,
      (context) => {
        const request = action === 'pause'
          ? pauseTenantOperation
          : action === 'resume'
            ? resumeTenantOperation
            : verifyTenantClosure
        return request(accessToken, operation.operationId, context)
      },
      action !== 'verify',
    )
  }

  /** Requests a tenant export in the selected format. */
  async function requestExport(format: 'jsonl' | 'csv'): Promise<boolean> {
    return await runMutation(
      'tenant-export',
      `export:${format}`,
      (context) => requestTenantExport(accessToken, { format }, context),
    )
  }

  /** Requests account closure after exact confirmation. */
  async function requestClosure(confirmation: string): Promise<boolean> {
    if (confirmation !== 'CLOSE') return false
    return await runMutation(
      'tenant-closure',
      'closure:CLOSE',
      (context) => requestTenantClosure(accessToken, { confirmation }, context),
    )
  }

  return {
    actionError,
    isSaving,
    requestClosure,
    requestExport,
    runOperation,
    saveGovernance,
    saveProfile,
  }
}
