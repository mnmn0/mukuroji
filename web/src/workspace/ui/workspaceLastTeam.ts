import { createContext, useContext } from 'react'

/**
 * Team the member last opened in the Workspace shell, through a Team screen or a Project of
 * that Team. Every Team or Project choice in the sidebar opens such a screen, so this is the
 * Team the sidebar shows as selected after the member moves to a screen without a Team.
 */
export const WorkspaceLastTeamContext = createContext<string | undefined>(undefined)

/**
 * Reads the Team the member last opened in the Workspace shell.
 *
 * @returns The Team ID, or undefined before the member opens a Team or Project screen.
 */
export function useWorkspaceLastTeamId(): string | undefined {
  return useContext(WorkspaceLastTeamContext)
}
