/**
 * Finds a line of play that ends in a multi-wave cascade knocking somebody out,
 * and writes it out as a fixture for the browser test.
 *
 * The point of the test it feeds is that nothing outside the board runs ahead of
 * the board: the chips' counts step once per wave rather than jumping to their
 * post-cascade values, and the losing chip greys on the wave that empties its
 * last circle rather than at the head of the chain. That needs a game which
 * actually reaches a knockout down a chain several waves long, and driving one
 * live is far too unreliable to gate a build on. So the search happens here,
 * once, against `shared/game.ts` itself, and the result is committed.
 *
 * The board's evolution depends only on the seat-indexed sequence and not on who
 * holds which seat, so replaying `[seat, r, c]` into a real room reproduces an
 * identical board — which is checked below rather than assumed. Seats are
 * shuffled when a room starts, which is why the test maps each browser to its
 * seat rather than assuming one.
 *
 * Deterministic: the same seed gives the same fixture, so re-running it after an
 * engine change produces a reviewable diff rather than a fresh random game.
 *
 *   npx tsx scripts/find-elimination-line.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyMove, createGame, gridCounts, isEnded, placementBlocked } from "../shared/game";
import type { Cell, CellUpdate, GameState } from "../shared/types";
import { cellAt } from "../shared/at";
import { at } from "../shared/at";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "tests", "elimination-line.json");

/** Two players, so two seats to count. */
const SEATS = 2;

/**
 * The least the deciding cascade has to run to. Three waves means the counts
 * are seen stepping twice before the one that empties the loser's last circle,
 * which is the whole of what the test is watching for — a single-wave knockout
 * would look the same whether the chips were held back or not.
 */
const MIN_WAVES = 3;

/** `[seat, row, column]` — everything a click needs, and nothing else. */
type Move = [number, number, number];

interface Fixture {
  moves: Move[];
  /** The last move, played out wave by wave. */
  decider: {
    /** 1-based index into `moves`. */
    afterMove: number;
    /** How many waves the deciding cascade runs to. */
    waves: number;
    /** Per-seat counts expected once each wave has landed, in wave order. */
    counts: number[][];
    /** The seat the cascade knocks out. */
    outSeat: number;
    /** The 1-based wave whose landing empties that seat's last circle. */
    outAfterWave: number;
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
 * One game of random legal moves, played to its end or to a sane ceiling, and
 * turned into the fixture if the move that ended it qualifies.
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
    // The board as it stood before this move, so a move that turns out to be
    // the deciding one can be played out again beat by beat.
    const before = cloneGrid(state.grid);
    const outcome = applyMove(state, seat, r, c);
    if (!outcome.ok || !outcome.tap) {
      throw new Error(`the search played an illegal move: ${outcome.error}`);
    }
    const steps = outcome.steps ?? [];
    moves.push([seat, r, c]);
    if (!isEnded(state)) continue;

    // Nobody was knocked out — the game ran out of board rather than ending in
    // a chain, which is not what this fixture is for.
    const outSeat = state.players.findIndex((p) => p.status === "eliminated");
    if (outSeat < 0) return null;

    // Wave by wave, exactly as `Board` draws it: the wave empties its circles
    // and then lands its projectiles, and the count is taken on the landing.
    let g = applyUpdates(before, [outcome.tap]);
    const counts: number[][] = [];
    for (const step of steps) {
      if (step.effect) {
        // Chaos is off in this search, so this cannot happen — but a beat that
        // changed the board without being counted would silently skew the
        // expectations if it ever did.
        return null;
      }
      g = applyUpdates(
        g,
        step.exploded.map((e) => ({ r: e.r, c: e.c, dots: 0, owner: null })),
      );
      g = applyUpdates(g, step.updates);
      counts.push(gridCounts(g, SEATS));
    }
    if (counts.length < MIN_WAVES) return null;

    // The property the whole fixture rests on: replaying the sequence lands on
    // the board the engine itself arrived at.
    if (!sameGrid(g, state.grid)) {
      throw new Error("replaying the deciding move did not reproduce the engine board");
    }

    const outAfterWave = counts.findIndex((c) => c[outSeat] === 0) + 1;
    // The knockout has to land on a wave with waves before it, or there is
    // nothing for the test to tell apart.
    if (outAfterWave < 2) return null;

    return {
      moves,
      decider: {
        afterMove: moves.length,
        waves: counts.length,
        counts,
        outSeat,
        outAfterWave,
      },
    };
  }
  return null;
}

const GAMES = 20000;
let found: Fixture | null = null;
let shortest = Infinity;

// The shortest qualifying line out of the lot, not the first. Every move in the
// fixture is a real click that the test then has to sit out the whole of the
// board's showing for, so the length of the line is very nearly the length of
// the test.
for (let seed = 1; seed <= GAMES; seed++) {
  const candidate = fixtureFrom(rng(seed));
  if (!candidate || candidate.moves.length >= shortest) continue;
  found = candidate;
  shortest = candidate.moves.length;
}

if (!found) {
  console.error(`No line found in ${GAMES} games. Has the chain or the elimination rule changed?`);
  process.exit(1);
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(found, null, 2)}\n`);
const { decider } = found;
console.log(`Wrote ${OUT}: ${shortest} moves.`);
console.log(
  `  move ${decider.afterMove}: ${decider.waves} waves, seat ${decider.outSeat} out on wave ${decider.outAfterWave}`,
);
for (const [i, c] of decider.counts.entries()) console.log(`    wave ${i + 1}: ${c.join(" / ")}`);
