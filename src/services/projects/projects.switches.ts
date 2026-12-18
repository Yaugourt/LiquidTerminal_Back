/** `PROJECTS_ENABLED=false` switches the section's routes off (503 before anything is read). On by default. */
export const projectsEnabled = (): boolean => process.env.PROJECTS_ENABLED !== 'false';
