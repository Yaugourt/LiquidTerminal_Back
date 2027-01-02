/**
 * The batch of a journal in one fixed order of its unique key. Two writers that insert overlapping batches in different
 * orders wait for each other's uncommitted rows and Postgres kills one of them with a deadlock (seen on a real database
 * with the market journal); with one order for everybody, the second simply waits for the first and then finds the rows
 * there. `keyOf` gives the parts of the unique key in order; numbers compare as numbers, text as text.
 */
export function inKeyOrder<T>(rows: readonly T[], keyOf: (row: T) => ReadonlyArray<string | number>): T[] {
  return [...rows].sort((a, b) => {
    const left = keyOf(a);
    const right = keyOf(b);
    for (let i = 0; i < left.length; i++) {
      if (left[i] === right[i]) continue;
      return left[i] < right[i] ? -1 : 1;
    }
    return 0;
  });
}
