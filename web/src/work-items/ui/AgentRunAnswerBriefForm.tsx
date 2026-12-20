import { useId, useState, type FormEvent } from 'react'
import type { AgentRunAnswerBriefTarget } from '../model/agentRunAnswerBrief'

/** Outcome of adding an answer to a brief. */
export type AgentRunAnswerBriefResult = 'saved' | 'conflict' | 'forbidden' | 'too-long' | 'failed'

/** Locale-aware text of the form that adds an answer to an agent brief. */
export type AgentRunAnswerBriefLabels = {
  /** Button that opens the form. */
  open: string
  /** Accessible name of the form. */
  label: string
  /** Explanation of what the form does, shown above the fields. */
  description: string
  /** Label of the brief choice. */
  target: string
  /** Option for the Team brief. */
  teamTarget: string
  /** Option for the Project brief. */
  projectTarget: string
  /** Label of the text field. */
  entry: string
  /** Button that saves the entry. */
  submit: string
  /** Button that closes the form without saving. */
  cancel: string
  /** Message shown once the entry is in the brief. */
  saved: string
  /** Error shown when the settings changed since they were read. */
  conflict: string
  /** Error shown when the member may no longer change the brief. */
  forbidden: string
  /** Error shown when the brief would exceed its size limit. */
  tooLong: string
  /** Error shown for any other failure. */
  failed: string
}

/** Props of the form that adds an answered question to an agent brief. */
export type AgentRunAnswerBriefFormProps = {
  /** Locale-aware text. */
  labels: AgentRunAnswerBriefLabels
  /** Text the member starts from: the question and the answer. */
  initialEntry: string
  /** Whether the Work Item has a Project, so its brief can be chosen. */
  hasProject: boolean
  /** Saves the entry to the chosen brief and tells how it ended. */
  onSave: (target: AgentRunAnswerBriefTarget, entry: string) => Promise<AgentRunAnswerBriefResult>
}

/**
 * Lets a member who may change the Team's Agent settings add a person's answer to a blocker or
 * hand-off to the Team or Project brief, so agents read it on later tasks instead of asking again.
 * The entry is editable and saved only on the member's action; agents never write briefs.
 *
 * @param props - Text, starting entry, and save action.
 * @returns Button, form, or the saved message.
 */
export function AgentRunAnswerBriefForm({ hasProject, initialEntry, labels, onSave }: AgentRunAnswerBriefFormProps) {
  const fieldId = useId()
  const targetId = useId()
  const descriptionId = useId()
  const errorId = useId()
  const [open, setOpen] = useState(false)
  const [entry, setEntry] = useState(initialEntry)
  const [target, setTarget] = useState<AgentRunAnswerBriefTarget>(hasProject ? 'project' : 'team')
  const [saving, setSaving] = useState(false)
  const [result, setResult] = useState<AgentRunAnswerBriefResult>()

  if (result === 'saved') {
    return <span className="workbench-badge-success" role="status">{labels.saved}</span>
  }
  if (!open) {
    return (
      <button className="workbench-button-secondary h-7 px-2 text-xs" onClick={() => setOpen(true)} type="button">
        {labels.open}
      </button>
    )
  }

  const trimmed = entry.trim()
  const errors: Record<Exclude<AgentRunAnswerBriefResult, 'saved'>, string> = {
    conflict: labels.conflict,
    forbidden: labels.forbidden,
    'too-long': labels.tooLong,
    failed: labels.failed,
  }
  const message = result === undefined ? undefined : errors[result]

  /**
   * Saves the entry once and shows a failure next to the field.
   *
   * @param event - Form submission.
   */
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || trimmed === '') return
    setSaving(true)
    setResult(undefined)
    const outcome = await onSave(target, trimmed).catch((): AgentRunAnswerBriefResult => 'failed')
    setSaving(false)
    setResult(outcome)
  }

  return (
    <form
      aria-describedby={descriptionId}
      aria-label={labels.label}
      className="mt-2 flex w-full flex-col gap-2"
      data-testid="agent-run-answer-brief-form"
      onSubmit={(event) => { void submit(event) }}
    >
      <p className="text-xs text-[var(--workbench-muted)]" id={descriptionId}>{labels.description}</p>
      {hasProject ? (
        <label className="flex items-center gap-2 text-sm" htmlFor={targetId}>
          <span>{labels.target}</span>
          <select
            className="workbench-input h-8 px-2 text-sm"
            disabled={saving}
            id={targetId}
            onChange={(event) => setTarget(event.target.value === 'team' ? 'team' : 'project')}
            value={target}
          >
            <option value="project">{labels.projectTarget}</option>
            <option value="team">{labels.teamTarget}</option>
          </select>
        </label>
      ) : null}
      <label className="text-sm" htmlFor={fieldId}>{labels.entry}</label>
      <textarea
        aria-describedby={message ? errorId : undefined}
        className="workbench-input min-h-24 w-full p-2 font-mono text-sm"
        disabled={saving}
        id={fieldId}
        onChange={(event) => {
          setEntry(event.target.value)
          setResult(undefined)
        }}
        value={entry}
      />
      {message ? <p className="text-sm text-[var(--workbench-danger)]" id={errorId} role="alert">{message}</p> : null}
      <div className="flex gap-2">
        <button className="workbench-button-primary h-8 px-3" disabled={saving || trimmed === ''} type="submit">
          {labels.submit}
        </button>
        <button
          className="workbench-button-secondary h-8 px-3"
          disabled={saving}
          onClick={() => {
            setOpen(false)
            setResult(undefined)
          }}
          type="button"
        >
          {labels.cancel}
        </button>
      </div>
    </form>
  )
}
