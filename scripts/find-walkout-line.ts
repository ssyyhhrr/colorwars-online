/**
 * Finds a line of play that ends in a long cascade which does not end the game,
 * and writes it out as a fixture for the browser test.
 *
 * The test it feeds has the other player walk out while that cascade is still
 * crossing the board. Their leaving is what ends the game, and the point is
 * that it waits for the board: every wave still lands, and the result only
 * goes up once the last one has. That needs a chain long enough to walk out of
 * halfway through — a click on Leave and a round trip to the server have to
 * fit inside it with waves to spare — and one that leaves both players
 * standing, or the game is over before anyone can leave it.
 *
 * The board's evolution depends only on the seat-indexed sequence and not on
 * who holds which seat, so replaying `[seat, r, c]` into a real room reproduces
 * an identical board — which is checked below rather than assumed. Seats are
 * shuffled when a room starts, which is why the test maps each browser to its
 * seat rather than assuming one.
 *
 * Deterministic: the same seed gives the same fixture, so re-running it after an
 * engine change produces a reviewable diff rather than a fresh random game.
 *
 *   npx tsx scripts/find-walkout-line.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyMove, createGame, gridCounts, isEnded, placementBlocked } from "../shared/game";
import type { Cell, CellUpdate, GameState } from "../shared/types";
import { cellAt } from "../shared/at";
import { at } from "../shared/at";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "tests", "walkout-line.json");

/** Two players, so two seats to count. */
const SEATS = 2;

/**
 * The least the cascade has to run to. A wave is 640ms; four of them leave the
 * leaver well over a second after the first has landed to get out, and still
 * waves behind that for the board to be seen finishing.
 */
const MIN_WAVES = 4;

/** `[seat, row, column]` — everything a click needs, and nothing else. */
type Move = [number, number, number];

interface Fixture {
  moves: Move[];
  /** The last move, which the other seat walks out of. */
  cascade: {
    /** 1-based index into `moves`. */
    afterMove: number;
    waves: number;
    /** Per-seat counts expected once each wave has landed, in wave order. */
    counts: number[][];
  };
}

/** mulberry32: small, seedable, and good enough to shuffle a board about. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every square this seat may play on right now. */
function legalMoves(state: GameState, seat: number): [number, number][] {
  const out: [number, number][] = [];
  for (let r = 0; r < state.size; r++) {
    for (let c = 0; c < state.size; c++) {
      const cell = cellAt(state.grid, r, c);
      if (state.phase === "placement") {
        if (cell.owner === null && !placementBlocked(state, r, c)) out.push([r, c]);
      } else if (cell.owner === seat) out.push([r, c]);
    }
  }
  return out;
}

function cloneGrid(grid: Cell[][]): Cell[][] {
  return grid.map((row) => row.map((cell) => ({ ...cell })));
}

/** The same rule the board draws by; see `applyUpdates` in `Board.tsx`. */
function applyUpdates(grid: Cell[][], updates: CellUpdate[]): Cell[][] {
  const next = cloneGrid(grid);
  for (const u of updates) {
    at(next, u.r)[u.c] = { owner: u.owner, dots: u.dots, ...(u.power ? { power: u.power } : null) };
  }
  return next;
}

function sameGrid(a: Cell[][], b: Cell[][]): boolean {
  return a.every((row, r) =>
    row.every((cell, c) => cell.owner === cellAt(b, r, c).owner && cell.dots === cellAt(b, r, c).dots),
  );
}

/**
 * One game of random legal moves, cut off at the first cascade long enough to
 * walk out of with the game still on, if there is one.
 */
function fixtureFrom(random: () => number): Fixture | null {
  const state = createGame([
    { id: "a", name: "A", color: 0 },
    { id: "b", name: "B", color: 1 },
  ]);
  const moves: Move[] = [];

  while (!isEnded(state) && moves.length < 400) {
    const seat = state.currentTurn;
    const options = legalMoves(state, seat);
    if (options.length === 0) return null;
    const [r, c] = at(options, Math.floor(random() * options.length));
    const before = cloneGrid(state.grid);
    const outcome = applyMove(state, seat, r, c);
    if (!outcome.ok || !outcome.tap) {
      throw new Error(`the search played an illegal move: ${outcome.error}`);
    }
    const steps = outcome.steps ?? [];
    moves.push([seat, r, c]);
    if (steps.length < MIN_WAVES || isEnded(state)) continue;

    // Wave by wave, exactly as `Board` draws it: the wave empties its circles
    // and then lands its projectiles, and the count is taken on the landing.
    let g = applyUpdates(before, [outcome.tap]);
    const counts: number[][] = [];
    for (const step of steps) {
      // Chaos is off in this search, so this cannot happen — but a beat that
      // changed the board without being counted would silently skew the
      // expectations if it ever did.
      if (step.effect) return null;
      g = applyUpdates(
        g,
        step.exploded.map((e) => ({ r: e.r, c: e.c, dots: 0, owner: null })),
      );
      g = applyUpdates(g, step.updates);
      counts.push(gridCounts(g, SEATS));
    }

    // The property the whole fixture rests on: replaying the sequence lands on
    // the board the engine itself arrived at.
    if (!sameGrid(g, state.grid)) {
      throw new Error("replaying the cascade did not reproduce the engine board");
    }
    return { moves, cascade: { afterMove: moves.length, waves: counts.length, counts } };
  }
  return null;
}

const GAMES = 20000;
let found: Fixture | null = null;
let shortest = Infinity;

// The shortest qualifying line out of the lot, not the first: every move in it
// is a real click the test has to sit out the board's showing of.
for (let seed = 1; seed <= GAMES; seed++) {
  const candidate = fixtureFrom(rng(seed));
  if (!candidate || candidate.moves.length >= shortest) continue;
  found = candidate;
  shortest = candidate.moves.length;
}

if (!found) {
  console.error(`No line found in ${GAMES} games. Has the chain rule changed?`);
  process.exit(1);
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(found, null, 2)}\n`);
const { cascade } = found;
console.log(`Wrote ${OUT}: ${shortest} moves.`);
console.log(`  move ${cascade.afterMove}: ${cascade.waves} waves`);
for (const [i, c] of cascade.counts.entries()) console.log(`    wave ${i + 1}: ${c.join(" / ")}`);
