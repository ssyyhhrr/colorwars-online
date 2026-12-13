/**
 * Index access for when the caller already knows the item is there: a seat, a
 * team or a square the rules have established exists. `noUncheckedIndexedAccess`
 * types every index as possibly missing; these say it is not, and throw if that
 * is ever wrong, rather than let an `undefined` travel on and fail somewhere
 * further from the mistake. Where an index can legitimately miss, plain
 * indexing and a check is still the right tool.
 */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new RangeError(`Nothing at index ${index} of ${items.length}`);
  return item;
}

/** The square at row `r`, column `c` of a board the caller knows it is on. */
export function cellAt<T>(grid: readonly (readonly T[])[], r: number, c: number): T {
  return at(at(grid, r), c);
}

/**
 * A value the caller has every reason to expect is there: the clock in a timed
 * game, the browser sitting in a seat. If it is not, this stops with a name for
 * what was missing rather than letting `undefined` run on.
 */
export function must<T>(value: T | null | undefined, what = "a value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${String(value)}`);
  return value;
}
