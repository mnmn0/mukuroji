import type {
  ApprovalRequest,
  FileAnnotation,
  FileAttachment,
  ProjectDeliverable,
} from '@mukuroji/contracts'
import type { FileArtifactsController } from './mutations/useFileArtifacts'
import type { ProjectDeliverablesController } from './queries/useProjectDeliverables'

/**
 * Storybook と unit test で共有する image file fixture です。
 */
export const imageFileFixture = {
  id: 'file-launch-hero',
  name: 'launch-hero.png',
  targetType: 'work-item',
  targetId: 'onboarding-friction',
  versionCount: 2,
  versions: [
    {
      id: 'version-image-2',
      number: 2,
      fileName: 'launch-hero.png',
      contentType: 'image/png',
      sizeBytes: 2_480_000,
      scanStatus: 'available',
      previewKind: 'image',
      createdByMemberKey: 'demo@example.com',
      createdAt: '2026-07-12T02:00:00.000Z',
      verifiedAt: '2026-07-12T02:00:05.000Z',
    },
    {
      id: 'version-image-1',
      number: 1,
      fileName: 'launch-hero-draft.png',
      contentType: 'image/png',
      sizeBytes: 2_120_000,
      scanStatus: 'available',
      previewKind: 'image',
      createdByMemberKey: 'sato@example.com',
      createdAt: '2026-07-11T02:00:00.000Z',
      verifiedAt: '2026-07-11T02:00:05.000Z',
    },
  ],
  currentVersion: {
    id: 'version-image-2',
    number: 2,
    fileName: 'launch-hero.png',
    contentType: 'image/png',
    sizeBytes: 2_480_000,
    scanStatus: 'available',
    previewKind: 'image',
    createdByMemberKey: 'demo@example.com',
    createdAt: '2026-07-12T02:00:00.000Z',
    verifiedAt: '2026-07-12T02:00:05.000Z',
  },
  createdAt: '2026-07-11T02:00:00.000Z',
  updatedAt: '2026-07-12T02:00:00.000Z',
  capabilities: {
    canAnnotate: true,
    canDelete: true,
    canDownload: true,
    canRequestApproval: true,
    canUploadVersion: true,
  },
} satisfies FileAttachment

/**
 * Scan 中状態を確認する PDF fixture です。
 */
export const scanningPdfFileFixture = {
  ...imageFileFixture,
  id: 'file-launch-brief',
  name: 'launch-brief.pdf',
  versionCount: 1,
  versions: [
    {
      ...imageFileFixture.currentVersion,
      id: 'version-pdf-1',
      number: 1,
      fileName: 'launch-brief.pdf',
      contentType: 'application/pdf',
      previewKind: 'pdf',
      scanStatus: 'scanning',
    },
  ],
  currentVersion: {
    ...imageFileFixture.currentVersion,
    id: 'version-pdf-1',
    number: 1,
    fileName: 'launch-brief.pdf',
    contentType: 'application/pdf',
    previewKind: 'pdf',
    scanStatus: 'scanning',
  },
} satisfies FileAttachment

/**
 * Virus scan で block された video fixture です。
 */
export const blockedVideoFileFixture = {
  ...imageFileFixture,
  id: 'file-walkthrough',
  name: 'walkthrough.mp4',
  versionCount: 1,
  versions: [
    {
      ...imageFileFixture.currentVersion,
      id: 'version-video-1',
      number: 1,
      fileName: 'walkthrough.mp4',
      contentType: 'video/mp4',
      previewKind: 'video',
      scanStatus: 'blocked',
    },
  ],
  currentVersion: {
    ...imageFileFixture.currentVersion,
    id: 'version-video-1',
    number: 1,
    fileName: 'walkthrough.mp4',
    contentType: 'video/mp4',
    previewKind: 'video',
    scanStatus: 'blocked',
  },
  capabilities: {
    ...imageFileFixture.capabilities,
    canAnnotate: false,
    canDownload: false,
    canRequestApproval: false,
  },
} satisfies FileAttachment

/**
 * 画像 preview 上の位置 annotation fixture です。
 */
export const fileAnnotationFixtures = [
  {
    id: 'annotation-1',
    fileId: imageFileFixture.id,
    versionId: imageFileFixture.currentVersion.id,
    anchor: { kind: 'image', x: 0.42, y: 0.34 },
    bodyMarkdown: '**CTA** のコントラストを最終確認してください。',
    authorMemberKey: 'sato@example.com',
    createdAt: '2026-07-12T02:10:00.000Z',
    capabilities: { canResolve: true, canDelete: false },
  },
  {
    id: 'annotation-2',
    fileId: imageFileFixture.id,
    versionId: imageFileFixture.currentVersion.id,
    anchor: { kind: 'image', x: 0.7, y: 0.62 },
    bodyMarkdown: '余白を 8px 広げました。',
    authorMemberKey: 'demo@example.com',
    createdAt: '2026-07-12T02:12:00.000Z',
    resolvedAt: '2026-07-12T02:40:00.000Z',
    resolvedByMemberKey: 'sato@example.com',
    capabilities: { canResolve: true, canDelete: true },
  },
] satisfies FileAnnotation[]

/**
 * 判断待ち approval request fixture です。
 */
export const approvalRequestFixture = {
  id: 'approval-launch-hero',
  subjectType: 'file-version',
  revision: 1,
  fileId: imageFileFixture.id,
  versionId: imageFileFixture.currentVersion.id,
  status: 'pending',
  reviewers: [
    { memberKey: 'demo@example.com', status: 'pending' },
    { memberKey: 'sato@example.com', status: 'approved', decidedAt: '2026-07-12T02:20:00.000Z' },
  ],
  dueAt: '2026-07-15T14:59:59.000Z',
  requestedByMemberKey: 'sato@example.com',
  requestedByKind: 'member',
  createdAt: '2026-07-12T02:15:00.000Z',
  updatedAt: '2026-07-12T02:20:00.000Z',
  unresolvedAnnotationCount: 1,
  capabilities: { canCancel: false, canDecide: true },
} satisfies ApprovalRequest

/**
 * API に接続せず file UI を操作できる Storybook controller です。
 */
export const fileArtifactsControllerFixture = {
  scope: { kind: 'work-item', teamId: 'core-team', issueId: 'onboarding-friction' },
  files: [imageFileFixture, scanningPdfFileFixture, blockedVideoFileFixture],
  approvals: [approvalRequestFixture],
  capabilities: { canGrantGuestAccess: true, canRequestApproval: true, canUpload: true },
  reviewerCandidates: {
    status: 'ready',
    reviewers: [
      { memberKey: 'demo@example.com', email: 'demo@example.com', name: 'Demo User' },
      { memberKey: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子' },
    ],
  },
  isLoading: false,
  isMutating: false,
  hasLoadError: false,
  uploadFiles: async () => true,
  getVersionAccess: async () => ({
    expiresAt: '2026-07-12T03:00:00.000Z',
    url: '/assets/hero.png',
  }),
  getAnnotations: async () => fileAnnotationFixtures,
  createAnnotation: async (_file, version, input) => ({
    id: 'annotation-new',
    fileId: imageFileFixture.id,
    versionId: version.id,
    anchor: input.anchor,
    bodyMarkdown: input.bodyMarkdown,
    authorMemberKey: 'demo@example.com',
    createdAt: '2026-07-12T02:30:00.000Z',
    capabilities: { canResolve: true, canDelete: true },
  }),
  setAnnotationResolution: async (_file, _version, annotation, resolved) => resolved
    ? {
        ...annotation,
        resolvedAt: '2026-07-12T02:45:00.000Z',
        resolvedByMemberKey: 'demo@example.com',
      }
    : { ...annotation, resolvedAt: undefined, resolvedByMemberKey: undefined },
  deleteAnnotation: async () => true,
  requestApproval: async () => true,
  decideApproval: async () => true,
  cancelApproval: async () => true,
  deleteFile: async () => true,
  refresh: async () => undefined,
} satisfies FileArtifactsController

/**
 * Project 成果物一覧の Storybook と unit test で共有する行です。
 */
export const projectDeliverableFixtures = [
  {
    kind: 'file',
    file: { ...imageFileFixture, unresolvedAnnotationCount: 1 },
    owner: {
      kind: 'work-item',
      teamId: 'core-team',
      issueId: 'onboarding-friction',
      key: 'CORE-12',
      title: '初回オンボーディングの離脱要因を減らす',
    },
    updatedAt: imageFileFixture.updatedAt,
    milestoneId: 'launch-milestone',
    approvalState: 'pending',
    approvalId: approvalRequestFixture.id,
    unresolvedAnnotationCount: 1,
  },
  {
    kind: 'file',
    file: {
      ...scanningPdfFileFixture,
      id: 'file-project-plan',
      name: 'project-plan.pdf',
      targetType: 'project',
      targetId: 'refero',
      currentVersion: { ...scanningPdfFileFixture.currentVersion, scanStatus: 'available' },
      unresolvedAnnotationCount: 0,
    },
    owner: { kind: 'project', teamId: 'core-team', projectId: 'refero' },
    updatedAt: scanningPdfFileFixture.updatedAt,
    approvalState: 'approved',
    approvalId: 'approval-project-plan',
    unresolvedAnnotationCount: 0,
  },
  {
    kind: 'file',
    file: { ...blockedVideoFileFixture, unresolvedAnnotationCount: 0 },
    owner: {
      kind: 'work-item',
      teamId: 'core-team',
      issueId: 'walkthrough',
      title: 'Walkthrough video',
    },
    updatedAt: blockedVideoFileFixture.updatedAt,
    approvalState: 'none',
    unresolvedAnnotationCount: 0,
  },
  {
    kind: 'document-version',
    owner: { kind: 'project', teamId: 'core-team', projectId: 'refero' },
    updatedAt: '2026-07-11T09:00:00.000Z',
    milestoneId: 'launch-milestone',
    documentId: 'design-doc',
    title: '初回オンボーディング設計書',
    versionId: 'design-doc-version-12',
    revision: 12,
    name: 'v1.0 承認版',
    pinnedAt: '2026-07-11T09:00:00.000Z',
    approvalState: 'approved',
    approvalId: 'approval-design-doc',
  },
  {
    kind: 'pull-request',
    owner: {
      kind: 'work-item',
      teamId: 'core-team',
      issueId: 'onboarding-friction',
      key: 'CORE-12',
      title: '初回オンボーディングの離脱要因を減らす',
    },
    updatedAt: '2026-07-10T04:30:00.000Z',
    milestoneId: 'launch-milestone',
    title: 'Add the onboarding survey',
    reportedAt: '2026-07-09T23:00:00.000Z',
    status: {
      url: 'https://github.com/example/refero/pull/42',
      provider: 'github',
      repository: 'example/refero',
      number: 42,
      verification: 'verified',
      pullRequest: {
        state: 'merged',
        draft: false,
        headSha: '0f2b1c4d5e6f70819a2b3c4d5e6f708192a3b4c5',
        checks: 'success',
        review: 'approved',
        createdAt: '2026-07-09T01:00:00.000Z',
        mergedAt: '2026-07-10T04:30:00.000Z',
      },
      checkedAt: '2026-07-10T05:00:00.000Z',
    },
  },
] satisfies ProjectDeliverable[]

/**
 * API に接続せず Project 成果物一覧を表示できる controller です。
 */
export const projectDeliverablesControllerFixture = {
  deliverables: projectDeliverableFixtures,
  filters: { approval: 'all', kind: 'all', unresolvedOnly: false },
  setFilters: () => undefined,
  isScoped: true,
  isLoading: false,
  isLoadingMore: false,
  hasError: false,
  hasMore: true,
  hasTruncatedPinnedVersions: false,
  hasTruncatedPullRequests: false,
  hasTruncatedPinnedVersionApprovals: false,
  loadMore: () => undefined,
  refresh: async () => undefined,
  loadAll: async () => ({ deliverables: projectDeliverableFixtures, isIncomplete: false }),
} satisfies ProjectDeliverablesController
