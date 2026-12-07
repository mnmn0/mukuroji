import type { MessageKey } from '../../shared/i18n/i18n'
import { WatchIcon } from '../../shared/ui/icons'
import type { IssueCollaborationController } from '../mutations/useIssueCollaboration'

/** Props for the Work Item watch button. */
type IssueWatchToggleProps = {
  /** Collaboration controller that owns the Work Item's watch state. */
  controller: IssueCollaborationController
  /** Whether the button is disabled regardless of the watch capability. */
  disabled?: boolean
  /** Translator for collaboration labels. */
  t: (key: MessageKey) => string
}

/**
 * Renders the button that starts or stops watching a Work Item, with its watcher count.
 *
 * @param props - Watch controller, extra disabled state, and translator.
 * @returns The watch button, or nothing while the watch state is not loaded.
 */
export function IssueWatchToggle({ controller, disabled = false, t }: IssueWatchToggleProps) {
  if (!controller.watch) return null
  return (
    <button
      aria-pressed={controller.watch.subscribed}
      data-testid="issue-watch-toggle"
      className={`inline-flex min-h-[44px] items-center gap-2 rounded-md border px-3 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-55 ${
        controller.watch.subscribed
          ? 'border-tone-72c9bf bg-tone-e5f7f4 text-fg-116b63'
          : 'border-[var(--workbench-border)] bg-surface text-[var(--workbench-muted)] hover:border-tone-99d7cf hover:text-[var(--workbench-text)]'
      }`}
      disabled={disabled || !controller.capabilities.canWatch}
      onClick={() => void controller.toggleWatch()}
      title={formatWatchTitle(
        controller.watch.subscribed ? controller.watch.reasons : [],
        t,
      )}
      type="button"
    >
      <WatchIcon
        className="h-4 w-4 stroke-current stroke-[1.8] [stroke-linecap:round] [stroke-linejoin:round]"
        filled={controller.watch.subscribed}
      />
      {t(
        controller.watch.subscribed
          ? 'collaboration.watch.watching'
          : 'collaboration.watch.watch',
      )}
      <span className="text-[0.68rem] opacity-75">
        {controller.watch.watcherCount}
      </span>
    </button>
  )
}

/**
 * Formats an accessible explanation for automatic watch reasons.
 *
 * @param reasons - Server-provided automatic watch reasons.
 * @param t - Collaboration translator.
 * @returns Visible tooltip content.
 */
function formatWatchTitle(
  reasons: string[],
  t: (key: MessageKey) => string,
): string {
  return reasons.length > 0
    ? `${t('collaboration.watch.automatic')}: ${reasons.join(', ')}`
    : t('collaboration.watch.watch')
}
