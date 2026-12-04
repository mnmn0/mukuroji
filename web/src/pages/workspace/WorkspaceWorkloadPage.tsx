import { useState } from 'react'
import type { CapacityPlanningGranularity } from '@mukuroji/contracts'
import { createTranslator } from '../../shared/i18n/i18n'
import { useWorkspaceWorkload } from '../../workload/queries/useWorkspaceWorkload'
import { WorkspaceWorkloadView } from '../../workload/ui/WorkspaceWorkloadView'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Hosts the workload across Teams. The member's own time across Teams lives on its own page.
 *
 * @returns The workload inside the shared Workspace shell.
 */
export function WorkspaceWorkloadPage() {
  const workspace = useWorkspaceRouteContext()
  const t = createTranslator(workspace.locale)
  const [granularity, setGranularity] = useState<CapacityPlanningGranularity>('week')
  const workload = useWorkspaceWorkload(workspace.accessToken, granularity, workspace.canLoadWorkspaceData)
  return (
    <WorkspaceRouteContent sessionErrors={[workload.error]}>
      <div className="grid gap-8 px-[clamp(16px,3vw,34px)] py-5">
        <WorkspaceWorkloadView
          failed={Boolean(workload.error)}
          granularity={granularity}
          isLoading={workload.isLoading}
          onGranularityChange={setGranularity}
          onRetry={() => { void workload.mutate() }}
          snapshot={workload.data}
          t={t}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
