import { useId, type ComponentType } from 'react'
import { createArchiveImpactLabels, type MessageKey } from '../../shared/i18n/i18n'
import {
  ArchiveImpactNotice,
  isArchiveImpactConfirmDisabled,
  type ArchiveImpactGateProps,
  type ArchiveImpactState,
} from '../../shared/ui/archive-impact'
import { useModalFocus } from '../../shared/ui/useModalFocus'

/** Project that the archive confirmation names. */
export type ProjectArchiveTarget = {
  /** Team that owns the Project. */
  teamId: string
  /** Team-local Project ID. */
  projectId: string
  /** Project name shown in the description. */
  projectName: string
}

/** Props for the Project archive confirmation dialog. */
export type ProjectArchiveDialogProps = {
  /** Whether the previous archive request failed. */
  error: boolean
  /** Reads the archive impact of the Project, when the viewer may read it. */
  ArchiveImpactGate?: ComponentType<ArchiveImpactGateProps> | undefined
  /** Whether the archive request is currently running. */
  isBusy: boolean
  /** Project that will be archived after confirmation. */
  project: ProjectArchiveTarget
  /** Translator used for dialog labels. */
  t: (key: MessageKey) => string
  /** Closes the dialog when no request is running. */
  onClose: () => void
  /** Confirms the archive request. */
  onConfirm: () => void
}

/**
 * Renders an accessible destructive confirmation with trapped focus.
 *
 * @param props - Archive target, state, translator, and actions.
 * @returns A modal confirmation dialog.
 */
export function ProjectArchiveDialog({
  ArchiveImpactGate,
  error,
  isBusy,
  project,
  t,
  onClose,
  onConfirm,
}: ProjectArchiveDialogProps) {
  const dialogRef = useModalFocus<HTMLElement>(onClose)
  const dialogId = useId()
  const titleId = `${dialogId}-title`
  const descriptionId = `${dialogId}-description`

  /**
   * Renders the counts, the archive error, and the actions for one impact state.
   *
   * @param impact - Impact loading state, or undefined when no impact is read.
   * @returns The dialog body below the description.
   */
  const renderBody = (impact?: ArchiveImpactState) => (
    <>
      {impact ? (
        <ArchiveImpactNotice labels={createArchiveImpactLabels(t)} state={impact} />
      ) : null}
      {error ? (
        <p className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-700" role="alert">
          {t('projects.directory.archive.error')}
        </p>
      ) : null}
      <div className="mt-6 flex justify-end gap-3">
        <button
          className="workbench-button-secondary min-h-10 px-4"
          data-modal-initial-focus
          disabled={isBusy}
          type="button"
          onClick={onClose}
        >
          {t('projects.directory.archive.cancel')}
        </button>
        <button
          className="min-h-10 rounded-lg bg-red-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-red-800 focus:outline-none focus:ring-2 focus:ring-red-700 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
          disabled={isBusy || isArchiveImpactConfirmDisabled(impact)}
          type="button"
          onClick={onConfirm}
        >
          {isBusy
            ? t('projects.directory.archive.saving')
            : t('projects.directory.archive.confirm')}
        </button>
      </div>
    </>
  )

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-slate-950/55 px-4 py-6 backdrop-blur-sm"
      onMouseDown={() => {
        if (!isBusy) {
          onClose()
        }
      }}
    >
      <section
        aria-busy={isBusy}
        aria-describedby={descriptionId}
        aria-labelledby={titleId}
        aria-modal="true"
        className="workbench-panel max-h-[calc(100svh-3rem)] w-full max-w-[440px] overflow-y-auto overscroll-contain shadow-[0_24px_72px_rgba(23,32,29,0.28)]"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="border-b border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] px-6 py-5">
          <h2 className="text-xl font-semibold text-[var(--workbench-text)]" id={titleId}>
            {t('projects.directory.archive.title')}
          </h2>
        </div>
        <div className="p-6">
          <p className="text-sm font-medium leading-6 text-[var(--workbench-muted)]" id={descriptionId}>
            {t('projects.directory.archive.description').replace('{name}', project.projectName)}
          </p>
          {ArchiveImpactGate ? (
            <ArchiveImpactGate
              target={{ kind: 'project', teamId: project.teamId, projectId: project.projectId }}
            >
              {renderBody}
            </ArchiveImpactGate>
          ) : renderBody()}
        </div>
      </section>
    </div>
  )
}
