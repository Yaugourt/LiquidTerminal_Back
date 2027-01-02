/** `PROJECTS_ENABLED=false` switches the section's routes off (503 before anything is read). On by default. */
export const projectsEnabled = (): boolean => process.env.PROJECTS_ENABLED !== 'false';

/** `PROJECTS_MOVES_ENABLED=false` stops the daily reading of the TVL histories. On by default, off with the section. */
export const projectsMovesEnabled = (): boolean => projectsEnabled() && process.env.PROJECTS_MOVES_ENABLED !== 'false';

/** `PROJECTS_TVL_DAILY_ENABLED=false` keeps that reading and stops storing its daily points. */
export const projectsTvlDailyEnabled = (): boolean => projectsMovesEnabled() && process.env.PROJECTS_TVL_DAILY_ENABLED !== 'false';
