import { useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { useFileArtifacts, type FileArtifactScope } from '../../files/mutations/useFileArtifacts'
import { useProjectDeliverables } from '../../files/queries/useProjectDeliverables'
import { useProjectFileApprovalReviewers } from '../../files/queries/useProjectFileApprovalReviewers'
import { ProjectDeliverablesPanel } from '../../files/ui/ProjectDeliverablesPanel'
import type { ApprovalReviewerCandidatesState } from '../../files/ui/IssueArtifactsPanel'
import { ProjectFilesPanel } from '../../files/ui/ProjectFilesPanel'
import { resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { ProjectTabTargetMissing } from '../../projects/ui/ProjectTabTargetMissing'
import { createTranslator } from '../../shared/i18n/i18n'
import { triggerDeveloperExportDownload } from '../../shared/lib/files/fileDownload'
import type { WorkspaceMember } from '../../workspace/api'
import { useWorkspaceAccess } from '../../workspace/queries/useWorkspaceAccess'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/** Shared empty member list, so the file panel keeps a stable prop while members load. */
const emptyWorkspaceMembers: WorkspaceMember[] = []

/**
 * Renders the "成果物" tab of a Project: one list of its files, the pinned versions of its
 * Documents, and the pull requests its Agent Runs reported (ADR 0139), followed by the Project's
 * own files, where a file is added and approved.
 *
 * @returns The tab content, nothing while the Teams load, or a way to the Project list when the
 * link names no single Project.
 */
export function ProjectDeliverablesPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const [exportError, setExportError] = useState<unknown>()
  // A link without `teamId` still opens when only one Team lists the Project, as in the layout.
  const target = resolveProjectTabsTarget(workspace.teams, params.projectId ?? '', searchParams.get('teamId') ?? undefined)
  const team = target?.team
  const project = target?.project
  const enabled = workspace.canLoadWorkspaceData && Boolean(team && project)
  const accessToken = enabled ? workspace.accessToken : undefined
  const currentUser = useCurrentUser(accessToken)
  const { data: workspaceAccess } = useWorkspaceAccess(accessToken, Boolean(currentUser.data && !currentUser.error))
  const scope = useMemo<Extract<FileArtifactScope, { kind: 'project' }> | undefined>(
    () => (team && project ? { kind: 'project', teamId: team.id, projectId: project.id } : undefined),
    [project, team],
  )
  // The Workspace access snapshot needs `members.read`; a file-only Enterprise reviewer still has
  // their own member key, which is the normalized email of the signed-in user.
  const signedInEmail = currentUser.data?.attributes.email?.trim().toLowerCase()
  const currentMemberKey = workspaceAccess?.currentMember.memberKey ?? (signedInEmail || undefined)
  const deliverables = useProjectDeliverables(accessToken, scope)
  const projectFiles = useFileArtifacts({ accessToken, onRefreshed: deliverables.refresh, scope })
  // Picking a reviewer needs no `members.read`: the approval API lists the members who can read
  // and approve this Project's files. It is read only once the panel offers the request form.
  const reviewers = useProjectFileApprovalReviewers(
    accessToken,
    scope,
    projectFiles.capabilities.canRequestApproval,
  )
  // A failed read is shown with a retry in the picker instead of reading as an empty list. A failed
  // reload wins over the list SWR still holds, so stale candidates are not offered as current.
  const reviewerCandidates: ApprovalReviewerCandidatesState | undefined = !projectFiles.capabilities.canRequestApproval
    ? undefined
    : reviewers.error !== undefined
      ? { status: 'error', retry: () => void reviewers.mutate() }
      : reviewers.data
        ? { status: 'ready', reviewers: reviewers.data.reviewers }
        : { status: 'loading' }
  if (!team || !project) {
    // The Teams are still loading; once they are in, a link naming no single Team gets a way out.
    if (workspace.isLoading) return null
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-deliverables-tab">
        <ProjectTabTargetMissing t={t} />
      </div>
    )
  }
  return (
    // Failed reads, CSV exports, and file actions go to the shared session handling, so an idle or
    // expired Enterprise session leads to sign-in instead of a panel error.
    <WorkspaceRouteContent
      sessionErrors={[
        deliverables.loadError,
        exportError,
        reviewers.error,
        ...(projectFiles.sessionErrors ?? []),
      ]}
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-deliverables-tab">
        <ProjectDeliverablesPanel
          controller={deliverables}
          exportFileName={`${project.id}-deliverables`}
          locale={workspace.locale}
          onDownloadCsv={downloadCsv}
          onExportErrorChange={(error) => setExportError(() => error)}
        />
        <ProjectFilesPanel
          controller={projectFiles}
          currentMemberKey={currentMemberKey}
          locale={workspace.locale}
          members={workspaceAccess?.members ?? emptyWorkspaceMembers}
          reviewerCandidates={reviewerCandidates}
        />
      </div>
    </WorkspaceRouteContent>
  )
}

/**
 * Offers the deliverables CSV as a download, with a byte order mark so spreadsheet apps read it
 * as UTF-8.
 *
 * @param csv - CSV text.
 * @param fileName - Offered file name.
 */
function downloadCsv(csv: string, fileName: string) {
  triggerDeveloperExportDownload(new Blob(['﻿', csv], { type: 'text/csv;charset=utf-8' }), fileName)
}
