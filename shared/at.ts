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
