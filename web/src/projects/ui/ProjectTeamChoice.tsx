import { Link } from 'react-router'
import type { MessageKey } from '../../shared/i18n/i18n'
import { createProjectTabPath, type ProjectTabSlug } from '../../shared/routing/paths'
import type { ProjectDirectoryProject, ProjectDirectoryTeam } from '../api/directory'

/** Props of {@link ProjectTeamChoice}. */
export type ProjectTeamChoiceProps = {
  /** Project ID from the route. */
  projectId: string
  /** Tab to open in the chosen Team. */
  tab: ProjectTabSlug
  /** Readable Teams that list the Project. */
  options: readonly { team: ProjectDirectoryTeam; project: ProjectDirectoryProject }[]
  /** Translator. */
  t: (key: MessageKey) => string
}

/**
 * Says why a Project tab shows nothing: its link names no Team while several Teams list the
 * Project, names a Team that does not list it, or no readable Team lists it. Each Team that
 * lists the Project is offered as a link.
 *
 * @param props - Project, tab, Teams, and translator.
 * @returns The notice.
 */
export function ProjectTeamChoice({ projectId, tab, options, t }: ProjectTeamChoiceProps) {
  return (
    <section className="grid gap-2" data-testid="project-team-choice">
      <p className="text-sm font-semibold text-fg-1c1d1f" role="status">
        {t(options.length > 0 ? 'projects.tabs.chooseTeam' : 'projects.tabs.notFound')}
      </p>
      {options.length > 0 ? (
        <ul className="flex flex-wrap gap-2">
          {options.map(({ team, project }) => (
            <li key={team.id}>
              <Link
                className="workbench-button-secondary inline-flex min-h-11 max-w-full items-center px-4 text-left [overflow-wrap:anywhere]"
                to={createProjectTabPath(projectId, team.id, tab)}
              >
                {`${team.name} / ${project.name}`}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
