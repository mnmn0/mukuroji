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
  /** Query the chosen Team's link carries on, such as the Work Item a link asked for; `teamId` is set by the choice. */
  carriedSearch?: string
}

/**
 * Says why a Project tab shows nothing: its link names no Team while several Teams list the
 * Project, names a Team that does not list it, or no readable Team lists it. Each Team that
 * lists the Project is offered as a link.
 *
 * @param props - Project, tab, Teams, and translator.
 * @returns The notice.
 */
export function ProjectTeamChoice({ projectId, tab, options, t, carriedSearch }: ProjectTeamChoiceProps) {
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
                to={withCarriedSearch(createProjectTabPath(projectId, team.id, tab), carriedSearch)}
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

/**
 * Adds the carried query to a Team's tab link, keeping the Team the link names.
 *
 * @param path - Tab path with its `teamId` query.
 * @param carriedSearch - Query to carry on, with or without the leading `?`.
 * @returns The path with both queries.
 */
function withCarriedSearch(path: string, carriedSearch: string | undefined): string {
  if (!carriedSearch) return path
  const [pathname = path, query = ''] = path.split('?')
  const next = new URLSearchParams(query)
  for (const [name, value] of new URLSearchParams(carriedSearch)) {
    if (name !== 'teamId') next.append(name, value)
  }
  return `${pathname}?${next.toString()}`
}
