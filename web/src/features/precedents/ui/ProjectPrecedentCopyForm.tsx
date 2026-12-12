import {
  PROJECT_CHARTER_TEXT_MAX_LENGTH,
  PROJECT_PRECEDENT_COPY_NAME_MAX_LENGTH,
  type CreateProjectFromPrecedentRequest,
  type ProjectPrecedentResponse,
} from '@mukuroji/contracts'
import { useId, useState, type FormEvent } from 'react'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { createPrecedentCopyDescription } from '../model/precedentCopyDescription'
import type { PrecedentCopyRefusal } from '../model/precedentCopyRefusal'

/** Props of the form that creates a Project with the same steps. */
export type ProjectPrecedentCopyFormProps = {
  /** The past Project's procedure. */
  procedure: ProjectPrecedentResponse
  /** Day the form starts the new Project on by default, in `YYYY-MM-DD`. */
  defaultStartDate: string
  /** Whether the request is running. */
  isSubmitting: boolean
  /** Whether the last request failed. */
  hasError: boolean
  /**
   * Why the server refused the last request, when sending it again cannot work: `invalid` for the
   * request itself, such as too many Work Items or steps that are gone, and `incomplete` for a
   * past Project too large to read whole.
   */
  refusal?: PrecedentCopyRefusal
  /** Sends the request. */
  onSubmit: (request: CreateProjectFromPrecedentRequest) => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Lets the member choose the steps, name, start, and description of a new proposed Project made
 * with the same steps as the past one. Estimates are what the steps took then.
 *
 * @param props - Procedure, defaults, request state, handler, and copy.
 * @returns The form.
 */
export function ProjectPrecedentCopyForm({
  defaultStartDate,
  hasError,
  isSubmitting,
  onSubmit,
  procedure,
  refusal,
  t,
}: ProjectPrecedentCopyFormProps) {
  const headingId = useId()
  const nameId = useId()
  const startId = useId()
  const descriptionId = useId()
  const [name, setName] = useState('')
  const [startDate, setStartDate] = useState(defaultStartDate)
  const [description, setDescription] = useState(() => createPrecedentCopyDescription(procedure, t))
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(procedure.steps.map((step) => step.workItemId)))
  const canSubmit = !isSubmitting && name.trim().length > 0 && startDate.length === 10 && chosen.size > 0

  /** Sends the chosen steps in the order they are shown. */
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit) return
    onSubmit({
      name: name.trim(),
      startDate,
      stepWorkItemIds: procedure.steps.filter((step) => chosen.has(step.workItemId)).map((step) => step.workItemId),
      ...(description.trim() ? { description: description.trim() } : {}),
    })
  }

  const fieldClassName = 'min-h-[44px] w-full rounded-md border border-[var(--workbench-border)] bg-surface px-3 text-app-body text-[var(--workbench-text)]'
  return (
    <section aria-labelledby={headingId} className="grid gap-3 rounded-lg border border-[var(--workbench-border)] bg-surface p-4">
      <div className="grid gap-0.5">
        <h3 className="text-app-body font-semibold text-[var(--workbench-text)]" id={headingId}>{t('precedent.copy.title')}</h3>
        <p className="text-app-caption text-[var(--workbench-muted)]">{t('precedent.copy.hint')}</p>
      </div>
      <form className="grid gap-3" onSubmit={submit}>
        <fieldset className="grid gap-1">
          <legend className="text-app-caption font-semibold text-[var(--workbench-text)]">{t('precedent.copy.steps')}</legend>
          {procedure.steps.map((step, index) => (
            <label className="flex min-h-[44px] items-center gap-2 text-app-caption text-[var(--workbench-text)]" key={step.workItemId}>
              <input
                checked={chosen.has(step.workItemId)}
                className="size-4"
                onChange={(event) => {
                  const next = new Set(chosen)
                  if (event.target.checked) next.add(step.workItemId)
                  else next.delete(step.workItemId)
                  setChosen(next)
                }}
                type="checkbox"
              />
              <span className="min-w-0 break-words">
                {t('precedent.step.label').replace('{number}', String(index + 1))}: {step.title}
              </span>
            </label>
          ))}
        </fieldset>
        <div className="grid gap-1">
          <label className="text-app-caption font-semibold text-[var(--workbench-text)]" htmlFor={nameId}>{t('precedent.copy.name')}</label>
          <input
            className={fieldClassName}
            id={nameId}
            maxLength={PROJECT_PRECEDENT_COPY_NAME_MAX_LENGTH}
            onChange={(event) => setName(event.target.value)}
            required
            value={name}
          />
        </div>
        <div className="grid gap-1">
          <label className="text-app-caption font-semibold text-[var(--workbench-text)]" htmlFor={startId}>{t('precedent.copy.startDate')}</label>
          <input
            className={fieldClassName}
            id={startId}
            onChange={(event) => setStartDate(event.target.value)}
            required
            type="date"
            value={startDate}
          />
        </div>
        <div className="grid gap-1">
          <label className="text-app-caption font-semibold text-[var(--workbench-text)]" htmlFor={descriptionId}>{t('precedent.copy.description')}</label>
          <textarea
            className={`${fieldClassName} min-h-28 py-2`}
            id={descriptionId}
            maxLength={PROJECT_CHARTER_TEXT_MAX_LENGTH}
            onChange={(event) => setDescription(event.target.value)}
            value={description}
          />
        </div>
        {hasError ? <p className="text-app-caption font-semibold text-[var(--workbench-danger)]" role="alert">{t(refusal === 'invalid' ? 'precedent.copy.invalid' : refusal === 'incomplete' ? 'precedent.copy.incomplete' : 'precedent.copy.error')}</p> : null}
        <button
          className="workbench-button-primary min-h-[44px] w-fit px-4 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!canSubmit}
          type="submit"
        >
          {isSubmitting ? t('precedent.copy.submitting') : t('precedent.copy.submit')}
        </button>
      </form>
    </section>
  )
}
