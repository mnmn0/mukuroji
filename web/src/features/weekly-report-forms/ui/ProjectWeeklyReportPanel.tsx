import type { ProjectWeeklyReportFormResponse, WeeklyReportTemplate } from '@mukuroji/contracts'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  sameWeeklyReportFormItems,
  toProjectWeeklyReportFormDraft,
  type WeeklyReportFormDraft,
} from '../model/weeklyReportFormDraft'
import type { WeeklyReportFormSaveState } from '../model/weeklyReportFormSaveState'
import { ProjectWeeklyReportFormEditor } from './ProjectWeeklyReportFormEditor'
import { WeeklyReportFormItems } from './WeeklyReportFormItems'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/** Inputs of the Project weekly report items panel. */
export type ProjectWeeklyReportPanelProps = {
  /** Items in force and waiting, or `undefined` while they load or after a failure. */
  response?: ProjectWeeklyReportFormResponse
  /**
   * The read the manager's draft starts from, which a background read does not move; the shown
   * items are used when it is absent.
   */
  editorBase?: ProjectWeeklyReportFormResponse
  /** Changes whenever the draft must start again from {@link editorBase}. */
  editorGeneration?: number
  /** Whether the items failed to load. */
  hasLoadError: boolean
  /** Workspace templates a manager may copy, or `undefined` when they are not available. */
  templates?: readonly WeeklyReportTemplate[]
  /** Outcome of the last save. */
  saveState: WeeklyReportFormSaveState
  /** Display locale. */
  locale: Locale
  /** Localized message resolver. */
  t: WeeklyReportFormTranslator
  /** Saves the items as the next version. */
  onSave: (draft: WeeklyReportFormDraft) => void
  /** Reads the items again. */
  onReload: () => void
  /** Reads the Workspace templates again, for a cached list behind the reported version. */
  onRefreshTemplates: () => void
}

/**
 * Renders the weekly report items of one Project: the items asked this week, any change already
 * waiting for next week, and, for a manager, the editor that decides them.
 *
 * @param props - Items, templates, state, and the actions.
 * @returns The panel.
 */
export function ProjectWeeklyReportPanel({
  editorBase,
  editorGeneration = 0,
  hasLoadError,
  locale,
  onRefreshTemplates,
  onReload,
  onSave,
  response,
  saveState,
  t,
  templates,
}: ProjectWeeklyReportPanelProps) {
  const loadErrorNotice = hasLoadError
    ? (
      <section className="workbench-panel grid gap-2 p-4 sm:p-5" data-testid="weekly-report-load-error">
        <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.error.loading')}</p>
        <button
          className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
          onClick={onReload}
          type="button"
        >
          {t('weeklyReportForms.reload')}
        </button>
      </section>
    )
    : null
  // A failed read again after a successful one keeps the loaded items and the open editor, so a
  // manager's unsaved draft survives a transient failure; the notice offers the retry.
  if (!response && loadErrorNotice) return loadErrorNotice
  if (!response) {
    // The items have not arrived, which also covers a session that may not read them yet.
    return (
      <p className="workbench-panel px-4 py-4 text-sm text-[var(--workbench-muted)] sm:px-5" data-testid="weekly-report-loading" role="status">
        {t('weeklyReportForms.loading')}
      </p>
    )
  }
  const { current, upcoming } = response
  const showsUpcoming = upcoming !== null && !sameWeeklyReportFormItems(current, upcoming)
  return (
    <>
      {loadErrorNotice}
      {current === null && upcoming === null
        ? (
          <p className="workbench-panel px-4 py-4 text-sm text-[var(--workbench-muted)] sm:px-5" data-testid="weekly-report-empty" role="status">
            {t('weeklyReportForms.empty')}
          </p>
        )
        : null}
      {current
        ? (
          <section className="workbench-panel grid gap-3 p-4 sm:p-5">
            <h3 className="text-base font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.current.title')}</h3>
            <WeeklyReportFormItems
              content={current}
              t={t}
              testId="weekly-report-current"
              {...(current.template === undefined ? {} : { template: current.template })}
            />
          </section>
        )
        : null}
      {showsUpcoming && upcoming
        ? (
          <section className="workbench-panel grid gap-3 p-4 sm:p-5">
            <h3 className="text-base font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.upcoming.title')}</h3>
            <WeeklyReportFormItems
              content={upcoming}
              t={t}
              testId="weekly-report-upcoming"
              {...(upcoming.template === undefined ? {} : { template: upcoming.template })}
            />
          </section>
        )
        : null}
      {response.canEdit
        ? (
          <ProjectWeeklyReportFormEditor
            initialDraft={toProjectWeeklyReportFormDraft(editorBase ?? response)}
            // Only the manager's own save or an explicit reload starts the draft again, so a
            // background read, such as one after a reconnect, keeps unsaved changes.
            key={`g${editorGeneration}`}
            locale={locale}
            onRefreshTemplates={onRefreshTemplates}
            onReload={onReload}
            onSave={onSave}
            saveState={saveState}
            t={t}
            {...(response.latestTemplate === undefined ? {} : { latestTemplate: response.latestTemplate })}
            {...(templates === undefined ? {} : { templates })}
          />
        )
        : null}
    </>
  )
}
