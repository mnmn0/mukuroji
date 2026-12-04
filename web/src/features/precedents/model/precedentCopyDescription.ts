import { PROJECT_CHARTER_TEXT_MAX_LENGTH, type ProjectPrecedentResponse } from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'

/**
 * Writes the lessons of the precedent as the new Project's description, so they come first.
 *
 * @param procedure - The past Project's procedure.
 * @param t - Localized message resolver.
 * @returns The description, at most the charter's length.
 */
export function createPrecedentCopyDescription(
  procedure: ProjectPrecedentResponse,
  t: (key: MessageKey) => string,
): string {
  const lines = [t('precedent.copy.descriptionHeading').replace('{name}', () => procedure.name)]
  for (const lesson of procedure.lessons) {
    lines.push(`- ${t(lesson.kind === 'change' ? 'precedent.lesson.change' : 'precedent.lesson.keep')}: ${lesson.text}`)
  }
  return lines.join('\n').slice(0, PROJECT_CHARTER_TEXT_MAX_LENGTH)
}
