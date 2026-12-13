/**
 * Finds a line of play that produces every callout, and writes it out as a
 * fixture for the browser test.
 *
 * The browser test needs a game that actually contains the things it is
 * asserting on, and driving one live is too unreliable to gate a build on — a
 * greedy driver converges on a three-wave BANG run in only about three quarters
 * of its runs, and takes forty-odd moves to do it. So the search happens here,
 * once, against `shared/game.ts` itself, and the result is committed.
 *
 * What it looks for is one game containing both: a qualifying comeback move,
 * and — later in the same game — a double explosion whose BANG run is long
 * enough to be shown. The line is cut off at that second move, since everything
 * after it is replay the test does not need.
 *
 * The board's evolution depends only on the seat-indexed sequence and not on
 * who holds which seat, so replaying `[seat, r, c]` into a real room reproduces
 * an identical board. Seats are shuffled when a room starts, which is why the
 * test maps each browser to its seat rather than assuming one.
 *
 * Deterministic: the same seed gives the same fixture, so re-running it after
 * an engine change produces a reviewable diff rather than a fresh random game.
 *
 *   npx tsx scripts/find-callout-line.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyMove, createGame, isEnded, placementBlocked } from "../shared/game";
import type { Callout, GameState } from "../shared/types";
import { at, cellAt } from "../shared/at";
import { must } from "../shared/at";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "tests", "callout-line.json");

/** `[seat, row, column]` — everything a click needs, and nothing else. */
type Move = [number, number, number];

interface Expectation {
  /** The 1-based position of the move in `moves`, placements included. */
  afterMove: number;
  seat: number;
  kind: Callout["kind"];
  /** How many of that kind the move throws — a BANG run is several. */
  count: number;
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

interface Playout {
  moves: Move[];
  /** Every callout the engine threw, tagged with the move that threw it. */
  thrown: { afterMove: number; callout: Callout }[];
}

/** One game of random legal moves, played to its end or to a sane ceiling. */
function playout(random: () => number): Playout {
  const state = createGame([
    { id: "a", name: "A", color: 0 },
    { id: "b", name: "B", color: 1 },
  ]);
  const moves: Move[] = [];
  const thrown: Playout["thrown"] = [];

  while (!isEnded(state) && moves.length < 400) {
    const seat = state.currentTurn;
    const options = legalMoves(state, seat);
    if (options.length === 0) break;
    const [r, c] = at(options, Math.floor(random() * options.length));
    const outcome = applyMove(state, seat, r, c);
    if (!outcome.ok) throw new Error(`the search played an illegal move: ${outcome.error}`);
    moves.push([seat, r, c]);
    for (const callout of outcome.callouts) {
      thrown.push({ afterMove: moves.length, callout });
    }
  }
  return { moves, thrown };
}

/**
 * Does this game contain everything the test is for — a comeback, a BANG run
 * after it, and a fizzled double explosion somewhere along the way? Returns the
 * fixture for it, or null.
 */
function fixtureFrom({ moves, thrown }: Playout) {
  const comeback = thrown.find((t) => t.callout.kind === "let-back-in");
  if (!comeback) return null;

  // Grouped by move, since a BANG run is several callouts on one move and the
  // count is what the test asserts.
  const bangRuns = new Map<number, Callout[]>();
  for (const t of thrown) {
    if (t.callout.kind !== "bang") continue;
    const run = bangRuns.get(t.afterMove) ?? [];
    run.push(t.callout);
    bangRuns.set(t.afterMove, run);
  }
  const bangAt = [...bangRuns.keys()].find((n) => n > comeback.afterMove);
  if (bangAt === undefined) return null;

  // Inside the line as cut, so the test is not asserting on a move it never
  // plays.
  const fizzle = thrown.find((t) => t.callout.kind === "not-enough" && t.afterMove <= bangAt);
  if (!fizzle) return null;

  const run = must(bangRuns.get(bangAt), `the BANG run ending at move ${bangAt}`);
  const expect: Expectation[] = [
    {
      afterMove: comeback.afterMove,
      seat: comeback.callout.seat,
      kind: "let-back-in",
      count: 1,
    },
    { afterMove: fizzle.afterMove, seat: fizzle.callout.seat, kind: "not-enough", count: 1 },
    { afterMove: bangAt, seat: at(run, 0).seat, kind: "bang", count: run.length },
  ];
  expect.sort((a, b) => a.afterMove - b.afterMove);

  // Everything past the last assertion is replay the test would sit through for
  // nothing.
  return { moves: moves.slice(0, bangAt), expect };
}

const GAMES = 20000;
let found: ReturnType<typeof fixtureFrom> = null;
let shortest = Infinity;

// The shortest qualifying line out of the lot, not the first. Every move in the
// fixture is a real click that the test then has to sit out the whole of the
// board's showing for, so the length of the line is very nearly the length of
// the test.
for (let seed = 1; seed <= GAMES; seed++) {
  const candidate = fixtureFrom(playout(rng(seed)));
  if (!candidate || candidate.moves.length >= shortest) continue;
  found = candidate;
  shortest = candidate.moves.length;
}

if (!found) {
  console.error(`No line found in ${GAMES} games. Has the callout rule changed?`);
  process.exit(1);
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(found, null, 2)}\n`);
console.log(`Wrote ${OUT}: ${shortest} moves, ${found.expect.length} assertions.`);
for (const e of found.expect) {
  console.log(`  move ${e.afterMove}: seat ${e.seat} ${e.kind} x${e.count}`);
}
