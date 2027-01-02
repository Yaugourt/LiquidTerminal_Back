/**
 * One pass over the liquidation history at a time per process: the daily backfill and the
 * bounded re-read both read the provider's list page by page and write the same table, and two
 * of them at once would double the credits spent for the same rows. A pass takes the guard
 * before it starts and gives it back when it ends, whatever the way it ends.
 */
let activePass: string | null = null;

/**
 * Take the guard for a named pass.
 * @returns the function that gives it back, or null when another pass holds it
 */
export function enterLiquidationPass(name: string): (() => void) | null {
  if (activePass !== null) return null;
  activePass = name;
  return () => {
    if (activePass === name) activePass = null;
  };
}

/** The name of the pass that holds the guard, or null when none does. */
export function activeLiquidationPass(): string | null {
  return activePass;
}
