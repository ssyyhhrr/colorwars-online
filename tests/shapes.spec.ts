import { expect, test } from "@playwright/test";
import { MAP_SHAPES, playableMask } from "../shared/mapShapes";
import { applyMove, createGame, gridSizeFor, placementBlocked } from "../shared/game";
import { at, cellAt } from "../shared/at";

/**
 * The guard behind the map shapes, and the reason there is no runtime fallback
 * for a player with nowhere to open.
 *
 * `advancePlacement` only ever runs after a *successful* placement, so a seat
 * that finds every square closed to it holds the turn until its clock flags —
 * or forever in an untimed room, with only the host's Abort to get out of. That
 * is unreachable on the square board, and each shape's size ladder is chosen so
 * it stays unreachable on the cut-out ones. This is what holds the ladder to it.
 *
 * If a new shape fails here, the answer is to change the shape or its ladder.
 * Not to lower the trial count, and not to accept a small non-zero rate: at
 * 0.02% that is a dead room every few thousand games.
 *
 * No browser and no server — it is the shared rules being exercised directly,
 * and it lives here because this is where the project's suite is run from.
 */

/** Chosen so a wedge as rare as one game in ten thousand would still show up. */
const TRIALS = 50_000;

/** Long enough for the slowest shape at that trial count on a slow machine. */
const BUDGET_MS = 180_000;

const DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;

const seatsFor = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: i }));

/**
 * Every board this shape can actually be dealt, as size → the largest table
 * that size has to seat. The biggest table is the hard case: it is the one
 * asked to fit the most openings into the fewest squares.
 */
function dealtBoards(shapeId: string): [number, number][] {
  const worst = new Map<number, number>();
  for (let n = 2; n <= 8; n++) {
    const size = gridSizeFor(n, shapeId);
    worst.set(size, Math.max(worst.get(size) ?? 0, n));
  }
  return [...worst.entries()];
}

/** Is the playable area one region, rather than two islands with a gap? */
function oneRegion(shapeId: string, size: number): boolean {
  const mask = playableMask(shapeId, size);
  let total = 0;
  let start: [number, number] | null = null;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!cellAt(mask, r, c)) continue;
      total++;
      start ??= [r, c];
    }
  }
  if (!start) return false;
  const seen = new Set<string>([`${start[0]},${start[1]}`]);
  const queue: [number, number][] = [start];
  for (let next = queue.pop(); next; next = queue.pop()) {
    const [r, c] = next;
    for (const [dr, dc] of DIRS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nc < 0 || nr >= size || nc >= size) continue;
      if (!cellAt(mask, nr, nc)) continue;
      const k = `${nr},${nc}`;
      if (seen.has(k)) continue;
      seen.add(k);
      queue.push([nr, nc]);
    }
  }
  return seen.size === total;
}

/**
 * One game's worth of openings, each dropped on a square picked uniformly from
 * the ones still legal. Returns the seat that ran out of squares, or -1.
 *
 * Random placement is a proxy for human placement rather than a proof — the
 * honest test available, since exhausting the worst case over 121 squares is
 * not. It runs against the shipped `createGame`, `placementBlocked` and
 * `applyMove` rather than a model of them, so what it clears is the real rule.
 */
function seatEveryone(shapeId: string, players: number): number {
  const game = createGame(seatsFor(players), { shapeId });
  while (game.phase === "placement") {
    const seat = game.currentTurn;
    const open: [number, number][] = [];
    for (let r = 0; r < game.size; r++) {
      for (let c = 0; c < game.size; c++) {
        // Takes in occupied squares as well as closed ones, so this is every
        // square the seat could legally open on.
        if (!placementBlocked(game, r, c)) open.push([r, c]);
      }
    }
    if (open.length === 0) return seat;
    const [r, c] = at(open, Math.floor(Math.random() * open.length));
    // A refusal here would mean the two rules disagree, which is a wedge of its
    // own: the seat would hold the turn with a square it was told it could take.
    if (!applyMove(game, seat, r, c).ok) return seat;
  }
  return -1;
}

for (const shape of MAP_SHAPES) {
  test(`${shape.label} seats a full table on every board it is dealt`, () => {
    test.setTimeout(BUDGET_MS);
    const boards = dealtBoards(shape.id);
    expect(boards.length).toBeGreaterThan(0);

    for (const [size, players] of boards) {
      // Below this the mask is asked for a size it was never drawn at, which
      // would be a ladder bug rather than a shape one.
      expect(size).toBeGreaterThanOrEqual(shape.minSize);
      // Two islands would let a chain be walled off from half the map, and
      // would let a seat open somewhere it could never be reached.
      expect(oneRegion(shape.id, size), `${shape.label} at ${size} is one region`).toBe(true);

      let stranded = 0;
      for (let i = 0; i < TRIALS; i++) {
        if (seatEveryone(shape.id, players) >= 0) stranded++;
      }
      expect(
        stranded,
        `${shape.label} at ${size} wide left a seat with nowhere to open, with ${players} players`,
      ).toBe(0);
    }
  });
}

test("the ladder never deals a board wider than the square one, or narrower than the shape", () => {
  for (const shape of MAP_SHAPES) {
    for (let n = 2; n <= 8; n++) {
      const size = gridSizeFor(n, shape.id);
      // A cell is (board - gaps) / size and the gap bottoms out at 3px, so
      // anything above eleven is squares too small to read or to tap.
      expect(size).toBeLessThanOrEqual(11);
      expect(size).toBeGreaterThanOrEqual(shape.minSize);
      // Odd, or there is no middle square for the middle rule to shut.
      expect(size % 2).toBe(1);
    }
  }
  // The square board is what every room played before there was a choice, and
  // nothing about it may have moved.
  expect([2, 3, 4, 5, 6, 7, 8].map((n) => gridSizeFor(n))).toEqual([5, 7, 7, 9, 9, 11, 11]);
});
