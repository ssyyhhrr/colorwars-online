// End-to-end smoke test. Start a server first, then run the test:
//   PORT=3101 npm start        (PowerShell: $env:PORT='3101'; npm start)
//   npm run e2e
import { createServer } from "node:http";
import { io as connect, type Socket as AnySocket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "../shared/protocol";
import { EFFECT_MS, REVEAL_TOTAL_MS, moveShowMs } from "../shared/timing";
import type { MoveDeps } from "../shared/game";
import {
  abandonPlayer,
  abandonTeam,
  applyMove,
  createGame,
  gridSizeFor,
  placementBlocked,
  restorePlayer,
  teamOf,
} from "../shared/game";
import { MAP_SHAPES, isPlayable } from "../shared/mapShapes";
import type { PowerUpKind } from "../shared/powerups";
import type { GameState } from "../shared/types";
import { listenWithFallback } from "../server/port";
import { at, cellAt } from "../shared/at";

// Point at a running server, or at the Vite dev server to exercise its proxy too.
const URL = process.env["E2E_URL"] ?? "http://localhost:3101";

type Socket = AnySocket<ServerToClientEvents, ClientToServerEvents>;
const io = (url: string): Socket => connect(url);

/** The client events that are answered, and what each answers with. */
type AckEvent = {
  [E in keyof ClientToServerEvents]: Parameters<ClientToServerEvents[E]> extends [
    ...unknown[],
    (res: never) => void,
  ]
    ? E
    : never;
}[keyof ClientToServerEvents];
type Reply<E extends AckEvent> =
  Parameters<ClientToServerEvents[E]> extends [...unknown[], (res: infer R) => void] ? R : never;

/**
 * Every field any variant of a reply has, each typed as that field is when it
 * is there. The checks read a reply's success fields straight after checking
 * `ok`, as a test reads anything it has just asserted on: one that was refused
 * has already failed a check, and reading on from it fails the run.
 */
type Flat<U> = {
  [K in U extends unknown ? keyof U : never]: Exclude<
    U extends unknown ? (K extends keyof U ? U[K] : never) : never,
    undefined
  >;
};

/**
 * Send an event and wait for its answer. The payload is deliberately untyped:
 * half of what these checks send is what a well-behaved client never would,
 * to see the server refuse it.
 */
function emitAck<E extends AckEvent>(sock: Socket, event: E, payload?: unknown): Promise<Flat<Reply<E>>> {
  const raw = sock as unknown as AnySocket;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`ack timeout: ${event}`)), 5000);
    const done = (res: Flat<Reply<E>>) => {
      clearTimeout(t);
      resolve(res);
    };
    if (payload === undefined) raw.emit(event, done);
    else raw.emit(event, payload, done);
  });
}

type Payload<E extends keyof ServerToClientEvents> = Parameters<ServerToClientEvents[E]>[0];

function waitFor<E extends keyof ServerToClientEvents>(
  sock: Socket,
  event: E,
  pred: (p: Payload<E>) => boolean = () => true,
): Promise<Payload<E>> {
  const raw = sock as unknown as AnySocket;
  const name: string = event;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`event timeout: ${event}`)), 6000);
    const handler = (payload: Payload<E>) => {
      if (!pred(payload)) return;
      clearTimeout(t);
      raw.off(name, handler);
      resolve(payload);
    };
    raw.on(name, handler);
  });
}

/**
 * Something the check has every reason to expect is there — the clock in a
 * timed game, the move on a move update. If it is not, the run stops here
 * with a name for what was missing.
 */
function must<T>(value: T | null | undefined, what = "a value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${String(value)}`);
  return value;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Nothing may be played over something the board is still showing — a move
 * crossing it, or the draw that opens a game. Every screen in the room refuses,
 * and so does the server, over exactly the same window; see `moveShowMs`.
 *
 * A script has no board to be stopped by, so it has to keep the same time
 * deliberately or every second move comes back "The board is still busy". The
 * margin covers the gap between the server starting to count and this hearing
 * about it — a real client is a whole round trip later again, and so is never
 * early.
 */
const SETTLE_MARGIN_MS = 150;
const boardFree = (u?: { move?: { steps: unknown[] } }) =>
  sleep(moveShowMs(u?.move?.steps.length ?? 0) + SETTLE_MARGIN_MS);
const drawOver = () => sleep(REVEAL_TOTAL_MS + SETTLE_MARGIN_MS);

/**
 * A move that keeps a game going, rather than one that plays it well: an
 * opening circle the rules will actually take, and after that the emptiest
 * circle its owner has. Openings have to sit three steps apart now, so keeping
 * away from everybody else's is no longer this helper's manners — it is the
 * rule, and a square inside somebody's diamond is refused rather than merely
 * unwise.
 */
function quietMove(game: GameState, seat: number): { r: number; c: number } {
  const options: { r: number; c: number; rank: number }[] = [];
  for (let r = 0; r < game.size; r++) {
    for (let c = 0; c < game.size; c++) {
      const cell = cellAt(game.grid, r, c);
      if (game.phase === "placement") {
        // Openings must be three steps apart and off the middle now, so an
        // unplayable square is not merely a poor choice — the server will not
        // take it. `placementBlocked` knows both rules, and between them they
        // still leave a legal square for every seat on every board size, so
        // nothing is lost by dropping the rest.
        if (cell.owner === null && !placementBlocked(game, r, c)) {
          options.push({ r, c, rank: 0 });
        }
      } else if (cell.owner === seat) {
        options.push({ r, c, rank: cell.dots });
      }
    }
  }
  options.sort((a, b) => a.rank - b.rank);
  if (!options.length) throw new Error(`no legal move for seat ${seat}`);
  return { r: at(options, 0).r, c: at(options, 0).c };
}

/**
 * Which socket is sitting in which seat. Seats are drawn at random when a game
 * starts, so this is the only honest way to address one — the array a test
 * built its sockets in says nothing about the order they will play in.
 *
 * `entries` is whatever the create/join acks handed back: each carries the
 * `playerId` naming the seat and the `token` that reclaims it.
 */
function seating(
  game: GameState,
  entries: { sock: Socket; playerId: string; token: string }[],
): { socks: Socket[]; tokens: string[] } {
  const byId = new Map(entries.map((e) => [e.playerId, e]));
  const seats = game.players.map((p) => {
    const seat = byId.get(p.id);
    if (!seat) throw new Error(`nobody was seated as ${p.id}`);
    return seat;
  });
  return { socks: seats.map((e) => e.sock), tokens: seats.map((e) => e.token) };
}

let failures = 0;
/**
 * `detail` is for the checks that measure something rather than simply assert
 * it — a clock, a count — and it is printed whether they pass or fail. Reading
 * what the number actually was is most of the value of having taken it.
 */
function check(label: string, cond: boolean, detail?: string) {
  const line = detail ? `${label} — ${detail}` : label;
  if (cond) console.log(`  ok  ${line}`);
  else {
    failures++;
    console.error(`FAIL  ${line}`);
  }
}

/**
 * Where an opening may go, worked out on a board rather than over a socket. No
 * server is involved and none is needed: every claim below is a property of
 * `shared/game.ts` alone, and it is worth proving over every square of every
 * board size rather than playing one game and hoping.
 */
function placementRuleChecks() {
  console.log("\n  ..  where an opening may go");
  const seatsFor = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: i }));
  // Four neighbours to throw dots at, which is the only way a burst loses
  // nothing off the edge of the board.
  const fullyNeighboured = (size: number, r: number, c: number) =>
    r > 0 && c > 0 && r < size - 1 && c < size - 1;

  // The middle is shut on every board, and it says so in its own words —
  // "too close to another player" would be a plain lie on an empty board.
  for (const n of [2, 4, 6, 8]) {
    const size = gridSizeFor(n);
    const mid = (size - 1) / 2;
    const game = createGame(seatsFor(n));
    const res = applyMove(game, 0, mid, mid);
    check(
      `${size}x${size}: the opener cannot take the middle`,
      !res.ok && res.error === "The middle square is closed",
      res.ok ? "it was accepted" : res.error,
    );
    check(
      `${size}x${size}: and the refusal leaves the board and the turn alone`,
      cellAt(game.grid, mid, mid).owner === null && game.currentTurn === 0,
    );
    // Same call the board builds its dimmed set from, so the square greys out
    // without the client knowing the rule.
    check(`${size}x${size}: the board dims it from the start`, placementBlocked(game, mid, mid));
  }

  // The point of the ban. On 5x5 an open middle leaves seat 1 no square on the
  // whole board with four neighbours; shut, there is always one left whatever
  // seat 0 did.
  let openings = 0;
  let stranded = "";
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const game = createGame(seatsFor(2));
      if (!applyMove(game, 0, r, c).ok) continue;
      openings++;
      let reply = false;
      for (let r2 = 0; r2 < 5 && !reply; r2++) {
        for (let c2 = 0; c2 < 5 && !reply; c2++) {
          if (!placementBlocked(game, r2, c2) && fullyNeighboured(5, r2, c2)) reply = true;
        }
      }
      if (!reply) stranded = stranded || `(${r},${c})`;
    }
  }
  check("the ban costs exactly one opening on 5x5", openings === 24, `${openings} of 25 legal`);
  check(
    "and seat 1 always keeps a four-neighbour square to reply with",
    stranded === "",
    stranded ? `nothing left after an opening on ${stranded}` : `over all ${openings} openings`,
  );

  // Capacity is the other half of it: a rule that seats seven players is no
  // rule at all. First-fit rather than anything clever, and the board still
  // takes all eight.
  const big = createGame(seatsFor(8));
  let seated = 0;
  while (big.phase === "placement") {
    const seat = big.currentTurn;
    let placed = false;
    for (let r = 0; r < big.size && !placed; r++) {
      for (let c = 0; c < big.size && !placed; c++) {
        if (placementBlocked(big, r, c)) continue;
        placed = applyMove(big, seat, r, c).ok;
      }
    }
    if (!placed) break;
    seated++;
  }
  check(`all eight seats still open on ${big.size}x${big.size}`, seated === 8, `${seated} seated`);
}

/**
 * Chaos mode's rules, worked out on boards rather than over a socket. The whole
 * of it is `shared/game.ts` and `shared/powerups.ts`, and the randomness is
 * handed in — so a stub names every answer, and every one of the six can be
 * seen resolving without replaying a two-window game until the table obliges.
 */
function chaosRuleChecks() {
  console.log("\n  ..  chaos mode");
  const seatsFor = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: i }));

  /** A `rand` that hands back the numbers it is given, then zeroes for ever. */
  const scripted = (values: number[]): MoveDeps["rand"] => {
    const queue = [...values];
    return (n) => Math.max(0, Math.min(queue.length ? queue.shift()! : 0, n - 1));
  };
  /** A `rand` that is the same sequence every run, for the scans over a shape. */
  const seeded = (seed: number): MoveDeps["rand"] => {
    let s = seed;
    return (n) => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s % n;
    };
  };

  /** Every drop on the board, row-major. */
  const markers = (game: GameState) => {
    const out: { r: number; c: number; kind: string }[] = [];
    game.grid.forEach((row, r) =>
      row.forEach((cell, c) => {
        if (cell.power) out.push({ r, c, kind: cell.power });
      }),
    );
    return out;
  };

  /** Deal a board and put every opening down on it, first fit. */
  function opened(players: number, shapeId: string, chaos: boolean, deps?: MoveDeps): GameState {
    const game = createGame(seatsFor(players), { shapeId, chaos });
    while (game.phase === "placement") {
      const seat = game.currentTurn;
      let placed = false;
      for (let r = 0; r < game.size && !placed; r++) {
        for (let c = 0; c < game.size && !placed; c++) {
          if (placementBlocked(game, r, c)) continue;
          placed = applyMove(game, seat, r, c, deps).ok;
        }
      }
      if (!placed) throw new Error(`nowhere left to open on ${shapeId}`);
    }
    return game;
  }

  /**
   * A chaos board in the playing phase with nothing on it, so a test can write
   * the position it wants. Everything below is a rule of the chain rather than
   * of the opening, and playing a game into the shape wanted would say less
   * about what is being tested.
   */
  function board(players = 2): GameState {
    const game = createGame(seatsFor(players), { chaos: true });
    game.phase = "playing";
    for (const p of game.players) {
      p.hasPlaced = true;
      p.hasMoved = true;
    }
    // Openings are counted by team now — one team per seat here — and a team
    // that has placed nothing cannot be knocked off the board.
    for (const t of game.teams) t.placed = 1;
    // Out of the way: these tests are about collection, not about scheduling.
    game.chaos!.nextDropIn = 99;
    return game;
  }
  const put = (game: GameState, r: number, c: number, owner: number, dots: number) => {
    at(game.grid, r)[c] = { owner, dots };
  };
  /** One move by whoever is on turn, with the deps handed in. */
  const play = (game: GameState, r: number, c: number, deps: MoveDeps) =>
    applyMove(game, game.currentTurn, r, c, deps);

  // --- the mode being off ---
  const plain = opened(2, "square", false, { rand: scripted([]) });
  check("a game dealt without chaos carries no chaos state", plain.chaos === null);
  for (let i = 0; i < 6 && plain.phase === "playing"; i++) {
    const seat = plain.currentTurn;
    const at = quietMove(plain, seat);
    applyMove(plain, seat, at.r, at.c, { rand: scripted([]) });
  }
  check("and no drop ever lands on it", markers(plain).length === 0);

  // --- the opening ---
  // A prize on the board while the openings are going down would turn the
  // opening into a race for it and hand seat 0 first pick, which is the very
  // thing `PLACEMENT_GAP` and the closed middle are there to stop. Run with the
  // override that drops one every single move, so anything leaking into the
  // placement phase would show up at once.
  const early = opened(2, "square", true, { rand: seeded(5), chaos: { every: 1, force: null } });
  check("nothing drops while the openings are still going down", markers(early).length === 0);
  // Two seats, so a lap is two moves, and the 1 drawn puts this lap's drop at
  // the second of them.
  const started = opened(2, "square", true, { rand: scripted([1]) });
  check(
    "the playing phase opens with a lap drawn",
    started.chaos?.nextDropIn === 2,
    `${started.chaos?.nextDropIn}`,
  );

  // --- the schedule ---
  // Circles far apart and one dot deep, so four moves can be played without a
  // burst: this is about when a drop lands, not about what a chain does to one.
  const lapped = board();
  put(lapped, 0, 0, 0, 1);
  put(lapped, 4, 4, 1, 1);
  lapped.chaos!.nextDropIn = 2;
  // Per drop: the square, then the kind, then the next lap.
  const lapDeps: MoveDeps = { rand: scripted([0, 0, 1, 0, 0, 1]) };
  const counts: number[] = [];
  const schedule: number[] = [];
  for (let i = 0; i < 4; i++) {
    const at = lapped.currentTurn === 0 ? { r: 0, c: 0 } : { r: 4, c: 4 };
    play(lapped, at.r, at.c, lapDeps);
    counts.push(markers(lapped).length);
    schedule.push(lapped.chaos!.nextDropIn);
  }
  check(
    "one drop lands per lap of the table, at the point in it that was drawn",
    counts.join() === "0,1,1,2",
    `markers after each move: ${counts.join(", ")}`,
  );
  check(
    "and the lap is redrawn every time, never left at zero",
    schedule.join() === "1,2,1,2",
    schedule.join(", "),
  );

  // --- a board with nowhere to put one ---
  const packed = opened(2, "square", true, { rand: scripted([]) });
  for (let r = 0; r < packed.size; r++) {
    for (let c = 0; c < packed.size; c++) put(packed, r, c, (r + c) % 2, 1);
  }
  packed.chaos!.nextDropIn = 1;
  const packedSeat = packed.currentTurn;
  const mine = must(
    packed.grid.flatMap((row, r) =>
      row.map((cell, c) => ({ r, c, cell })).filter((x) => x.cell.owner === packedSeat),
    )[0],
    "a circle of the mover's",
  );
  const packedOut = applyMove(packed, packedSeat, mine.r, mine.c, { rand: scripted([]) });
  check("a full board skips its drop rather than forcing one", markers(packed).length === 0);
  check("and nothing is announced as having landed", packedOut.drop === undefined);
  check("and the schedule is redrawn all the same", (packed.chaos?.nextDropIn ?? 0) >= 1);

  // --- one drop per seat still playing ---
  // The cap is tested at the spawn and nowhere else, so what it does is refuse
  // the next one; it never sweeps the board. Circles are a dot deep and far
  // apart throughout, so every move here is quiet and no drop is ever collected.
  const capped = board();
  put(capped, 0, 0, 0, 1);
  put(capped, 4, 4, 1, 1);
  cellAt(capped.grid, 0, 4).power = "quake";
  cellAt(capped.grid, 4, 0).power = "crater";
  capped.chaos!.nextDropIn = 1;
  const cappedOut = play(capped, 0, 0, { rand: scripted([]) });
  check(
    "a board already holding one drop per seat takes no more",
    markers(capped).length === 2,
    `${markers(capped).length} on the board`,
  );
  check("and nothing is announced as having landed", cappedOut.drop === undefined);
  check("and the schedule is redrawn all the same", (capped.chaos?.nextDropIn ?? 0) >= 1);

  // The override is timing only, exactly as `force` is kind only: it says when
  // to try, not that the try must succeed.
  const overridden = board();
  put(overridden, 0, 0, 0, 1);
  put(overridden, 4, 4, 1, 1);
  cellAt(overridden.grid, 0, 4).power = "quake";
  cellAt(overridden.grid, 4, 0).power = "crater";
  overridden.chaos!.nextDropIn = 1;
  const everyDeps: MoveDeps = { rand: seeded(23), chaos: { every: 1, force: null } };
  let overrideLanded = 0;
  for (let i = 0; i < 4; i++) {
    const at = overridden.currentTurn === 0 ? { r: 0, c: 0 } : { r: 4, c: 4 };
    if (play(overridden, at.r, at.c, everyDeps).drop) overrideLanded++;
  }
  check(
    "and the every-move dev override does not get past the cap either",
    overrideLanded === 0 && markers(overridden).length === 2,
    `${overrideLanded} landed, ${markers(overridden).length} on the board`,
  );

  // A seat going out tightens the cap, and the drops already down stay down: a
  // prize vanishing under a player steering for it would read as a bug.
  const shrunk = board(3);
  put(shrunk, 3, 3, 0, 3); // tapped to four, bursting into the four around it
  put(shrunk, 3, 4, 2, 1); // seat 2's only circle, taken by that burst
  put(shrunk, 6, 0, 1, 1);
  put(shrunk, 0, 6, 1, 1);
  cellAt(shrunk.grid, 0, 0).power = "quake";
  cellAt(shrunk.grid, 0, 1).power = "crater";
  cellAt(shrunk.grid, 0, 2).power = "mutiny";
  play(shrunk, 3, 3, { rand: scripted([]) });
  check(
    "a knockout leaves every drop already on the board exactly where it was",
    at(shrunk.players, 2).status === "eliminated" && markers(shrunk).length === 3,
    `${at(shrunk.players, 2).status}, ${markers(shrunk).length} on the board`,
  );

  // Three down, two seats left: over the cap, so the next lap is refused.
  shrunk.chaos!.nextDropIn = 1;
  const overCap = play(shrunk, 6, 0, { rand: scripted([]) });
  check(
    "and the tighter cap refuses the next drop",
    overCap.drop === undefined && markers(shrunk).length === 3,
    `${markers(shrunk).length} on the board`,
  );

  // Back to two live drops, which is the cap rather than under it: still no.
  delete cellAt(shrunk.grid, 0, 0).power;
  shrunk.chaos!.nextDropIn = 1;
  const atCap = play(shrunk, 2, 3, { rand: scripted([]) });
  check(
    "and still refuses it at the cap rather than only above it",
    atCap.drop === undefined && markers(shrunk).length === 2,
    `${markers(shrunk).length} on the board`,
  );

  // One live drop against a cap of two: a slot has come free, so one lands.
  delete cellAt(shrunk.grid, 0, 1).power;
  shrunk.chaos!.nextDropIn = 1;
  const underCap = play(shrunk, 0, 6, { rand: scripted([]) });
  check(
    "and takes one again as soon as the count falls back under the cap",
    underCap.drop !== undefined && markers(shrunk).length === 2,
    `${markers(shrunk).length} on the board`,
  );

  // --- the map mask ---
  // A hole is empty too, so an unguarded scan would happily drop a power-up
  // into one: invisible, since nothing draws a hole, and uncollectable, since
  // every move into it is refused. Read off what actually landed rather than
  // off what is still sitting there — a chain may well have eaten it since.
  let offMap = "";
  let landed = 0;
  for (const shape of MAP_SHAPES.filter((s) => s.id !== "square")) {
    const deps: MoveDeps = { rand: seeded(97), chaos: { every: 1, force: null } };
    const game = opened(4, shape.id, true, deps);
    for (let i = 0; i < 30 && game.phase === "playing"; i++) {
      const seat = game.currentTurn;
      const at = quietMove(game, seat);
      const out = applyMove(game, seat, at.r, at.c, deps);
      if (!out.drop) continue;
      landed++;
      if (!isPlayable(game.shapeId, game.size, out.drop.r, out.drop.c)) {
        offMap = `${shape.id} (${out.drop.r},${out.drop.c})`;
      }
    }
  }
  check(
    "no drop ever lands in a hole, on any shape",
    offMap === "" && landed > 0,
    offMap || `over ${landed} drops on every non-square map`,
  );

  // --- the six ---
  // The same opening throughout: a three-dot circle tapped to four, bursting
  // into the four squares around it, with the drop sitting on one of them and
  // two enemy circles far enough away to keep the game alive.
  const setUp = (kind: PowerUpKind, enemyDots = 2) => {
    const game = board();
    put(game, 2, 2, 0, 3);
    put(game, 4, 4, 1, enemyDots);
    put(game, 4, 0, 1, enemyDots);
    cellAt(game.grid, 2, 3).power = kind;
    return game;
  };
  const fired = (game: GameState) =>
    (applyMove(game, 0, 2, 2, { rand: scripted([]) }).steps ?? [])
      .filter((s) => s.effect)
      .map((s) => s.effect!.kind);

  const over = setUp("overload");
  const overSteps = applyMove(over, 0, 2, 2, { rand: scripted([]) }).steps!;
  check(
    "overload takes its square to four and bursts it",
    overSteps.length === 3 &&
      at(overSteps, 1).effect?.kind === "overload" &&
      cellAt(over.grid, 2, 3).owner === null &&
      cellAt(over.grid, 2, 4).owner === 0,
  );
  check(
    "and the effect is a beat of its own, not a wave",
    at(overSteps, 1).exploded.length === 0 && at(overSteps, 1).updates.length > 0,
  );

  const shock = setUp("shockwave");
  check("shockwave fires", fired(shock).join() === "shockwave");
  check(
    "and throws a dot into each diagonal, which nothing else on this board reaches",
    cellAt(shock.grid, 1, 4).owner === 0 &&
      cellAt(shock.grid, 3, 4).owner === 0 &&
      cellAt(shock.grid, 1, 4).dots === 1 &&
      cellAt(shock.grid, 3, 2).owner === 0,
  );

  const mutiny = setUp("mutiny");
  put(mutiny, 4, 4, 1, 3);
  check("mutiny fires", fired(mutiny).join() === "mutiny");
  check(
    "and the biggest enemy circle changes hands, dots intact",
    cellAt(mutiny.grid, 4, 4).owner === 0 &&
      cellAt(mutiny.grid, 4, 4).dots === 3 &&
      cellAt(mutiny.grid, 4, 0).owner === 1,
  );

  const wild = setUp("wildfire");
  check("wildfire fires", fired(wild).join() === "wildfire");
  check(
    "and every empty neighbour becomes a circle of the collector",
    cellAt(wild.grid, 1, 3).owner === 0 &&
      cellAt(wild.grid, 3, 3).owner === 0 &&
      cellAt(wild.grid, 2, 4).owner === 0 &&
      cellAt(wild.grid, 1, 3).dots === 1,
  );

  const crater = setUp("crater");
  check("crater fires", fired(crater).join() === "crater");
  check(
    "and wipes its square and the four around it, the collector included",
    [
      cellAt(crater.grid, 2, 3),
      cellAt(crater.grid, 1, 3),
      cellAt(crater.grid, 3, 3),
      cellAt(crater.grid, 2, 4),
      cellAt(crater.grid, 2, 2),
    ].every((cell) => cell.owner === null && cell.dots === 0),
  );

  const quake = setUp("quake", 3);
  check("quake fires", fired(quake).join() === "quake");
  check(
    "and takes a dot off every circle on the board, the collector included",
    cellAt(quake.grid, 4, 4).dots === 2 &&
      cellAt(quake.grid, 4, 0).dots === 2 &&
      cellAt(quake.grid, 1, 2).owner === null,
  );

  // --- effects reaching into the wave that is queued behind them ---
  const dropped = board();
  put(dropped, 2, 2, 0, 3);
  put(dropped, 1, 2, 0, 3); // carried to four by the wave, so it is queued
  put(dropped, 4, 4, 1, 3);
  put(dropped, 4, 0, 1, 3);
  cellAt(dropped.grid, 2, 3).power = "quake";
  const quakeSteps = applyMove(dropped, 0, 2, 2, { rand: scripted([]) }).steps!;
  check(
    "a quake that drops a queued circle below four calls that burst off",
    quakeSteps.length === 2 &&
      cellAt(dropped.grid, 1, 2).dots === 3 &&
      cellAt(dropped.grid, 1, 2).owner === 0,
    `${quakeSteps.length} step(s)`,
  );

  // Drop chaining, and a crater taking a queued burst out with the square.
  // Wildfire plants a circle onto a second drop, which fires; that one is an
  // overload, which queues its own square; and the crater behind it wipes that
  // very square — so the burst it queued must not go off.
  const chained = board();
  put(chained, 2, 2, 0, 3);
  put(chained, 4, 4, 1, 3);
  put(chained, 4, 0, 1, 3);
  cellAt(chained.grid, 1, 2).power = "wildfire";
  cellAt(chained.grid, 2, 3).power = "overload";
  cellAt(chained.grid, 1, 3).power = "crater";
  const chainOut = applyMove(chained, 0, 2, 2, { rand: scripted([]) });
  const chainSteps = chainOut.steps!;
  check(
    "a drop planted on by an effect is collected and fires too",
    chainSteps
      .filter((s) => s.effect)
      .map((s) => s.effect!.kind)
      .join() === "wildfire,overload,crater",
    chainSteps.map((s) => s.effect?.kind ?? "wave").join(", "),
  );
  check(
    "and a crater takes the burst queued on the square it wipes out with it",
    chainSteps.length === 4 && cellAt(chained.grid, 2, 3).owner === null,
    `${chainSteps.length} step(s)`,
  );
  check(
    "each firing gets its own callout on the mover, at its own beat",
    (chainOut.callouts ?? []).filter((co) => co.kind === "overload").length === 1 &&
      (chainOut.callouts ?? []).every((co) => co.seat === 0),
  );

  // --- a power-up ending the game, either way round ---
  const wipedOut = setUp("quake", 1);
  // One circle of the collector's deep enough to survive it, so what this
  // measures is the other player going out rather than everybody going at once.
  put(wipedOut, 0, 0, 0, 2);
  applyMove(wipedOut, 0, 2, 2, { rand: scripted([]) });
  check(
    "a quake that empties the last of a player knocks them out",
    at(wipedOut.players, 1).status === "eliminated" && wipedOut.phase === "ended",
  );
  check("and it stands even though nobody played into them", wipedOut.winner === 0);

  // Everything the collector holds is one dot deep — the four circles their own
  // burst just delivered — so their own quake takes the game off them.
  const ownGoal = setUp("quake", 3);
  applyMove(ownGoal, 0, 2, 2, { rand: scripted([]) });
  check(
    "and a quake can knock out the very player who collected it",
    at(ownGoal.players, 0).status === "eliminated" && ownGoal.winner === 1,
    `${ownGoal.players.map((p) => p.status).join("/")}, winner ${ownGoal.winner}`,
  );

  // --- what the board and the clock are held over ---
  check(
    "a firing power-up is charged to the hold as a beat of its own",
    moveShowMs(3, 2) === moveShowMs(3) + 2 * EFFECT_MS,
    `${moveShowMs(3, 2)}ms against ${moveShowMs(3)}ms of waves`,
  );
  check(
    "and a move with no effects is held for exactly as long as it always was",
    moveShowMs(4) === moveShowMs(4, 0),
  );
}

/**
 * Team mode's rules, worked out on boards rather than over a socket. Seats are
 * people and teams are sides: a circle belongs to a team, turns go team by
 * team, and each team's turn goes to its next member in rotation.
 */
function teamRuleChecks() {
  console.log("\n  ..  teams");
  const people = (names: string[], colors: number[]) =>
    names.map((name, i) => ({ id: `t${i}`, name, color: at(colors, i) }));
  const names = (game: GameState, seats: number[]) => seats.map((s) => at(game.players, s).name).join(",");

  /** First fit, recording who opened where and in what order. */
  function openAll(game: GameState): { order: number[]; at: Map<number, { r: number; c: number }> } {
    const order: number[] = [];
    const at = new Map<number, { r: number; c: number }>();
    while (game.phase === "placement") {
      const seat = game.currentTurn;
      let placed = false;
      for (let r = 0; r < game.size && !placed; r++) {
        for (let c = 0; c < game.size && !placed; c++) {
          if (placementBlocked(game, r, c)) continue;
          placed = applyMove(game, seat, r, c).ok;
          if (placed) {
            order.push(seat);
            at.set(seat, { r, c });
          }
        }
      }
      if (!placed) throw new Error("nowhere left to open");
    }
    return { order, at };
  }
  /** One quiet move by whoever is on turn, on one of their team's circles. */
  function playOn(game: GameState): number {
    const seat = game.currentTurn;
    const at = quietMove(game, teamOf(game, seat));
    const res = applyMove(game, seat, at.r, at.c);
    if (!res.ok) throw new Error(`move refused: ${res.error}`);
    return seat;
  }

  // --- free-for-all is one team per seat ---
  const ffa = createGame(people(["A", "B", "C"], [0, 1, 2]));
  check(
    "a free-for-all board has one team per seat, with the same index",
    ffa.teams.length === 3 &&
      ffa.players.every((p, i) => p.team === i && at(ffa.teams, i).members.join() === `${i}`) &&
      ffa.teamMode === false,
  );

  // --- 2v2: Coral is Ann and Cat, Sky is Bo and Dee ---
  const twoTwo = () =>
    createGame(people(["Ann", "Bo", "Cat", "Dee"], [0, 1, 0, 1]), {
      teams: [
        [0, 2],
        [1, 3],
      ],
      teamMode: true,
    });
  const g22 = twoTwo();
  check("a 2v2 board is sized for four openings", g22.size === gridSizeFor(4), `${g22.size}`);
  const opened22 = openAll(g22);
  check(
    "placement alternates team by team, members in rotation",
    names(g22, opened22.order) === "Ann,Bo,Cat,Dee",
    names(g22, opened22.order),
  );
  const played: number[] = [];
  for (let i = 0; i < 4; i++) played.push(playOn(g22));
  check(
    "and so does play: Coral-A, Sky-A, Coral-B, Sky-B",
    names(g22, played) === "Ann,Bo,Cat,Dee",
    names(g22, played),
  );

  // --- a teammate plays their partner's circle ---
  const shared = twoTwo();
  const sharedOpen = openAll(shared);
  const catsOpening = sharedOpen.at.get(2)!;
  const bosOpening = sharedOpen.at.get(1)!;
  check("the playing phase opens on Ann", shared.currentTurn === 0);
  check("an opponent's circle is still refused", !applyMove(shared, 0, bosOpening.r, bosOpening.c).ok);
  const partnerTap = applyMove(shared, 0, catsOpening.r, catsOpening.c);
  check(
    "Ann can tap the circle Cat placed",
    partnerTap.ok && partnerTap.tap?.owner === 0,
    partnerTap.ok ? "" : partnerTap.error,
  );
  check(
    "and the chain lands in the team colour, credited to the mover",
    (partnerTap.steps?.[0]?.updates ?? []).some((u) => u.owner === 0) &&
      (partnerTap.steps?.[0]?.updates ?? []).every((u) => u.owner === null || u.owner === 0) &&
      shared.lastMove?.seat === 0,
  );

  // --- the opening gap holds between teammates ---
  const gap = twoTwo();
  applyMove(gap, 0, 0, 0); // Ann
  applyMove(gap, 1, 6, 6); // Bo
  const tooClose = applyMove(gap, 2, 0, 2); // Cat, two steps from Ann
  check(
    "a teammate may not open inside their partner’s diamond",
    !tooClose.ok && tooClose.error === "Too close to another player",
    tooClose.ok ? "it was accepted" : tooClose.error,
  );
  check("but three steps away is fine", applyMove(gap, 2, 0, 3).ok);

  // --- 2v1: the solo player places twice ---
  const g21 = createGame(people(["Ann", "Bo", "Cat"], [0, 1, 0]), {
    teams: [[0, 2], [1]],
    teamMode: true,
  });
  check("a 2v1 board is sized for the four openings it takes", g21.size === gridSizeFor(4), `${g21.size}`);
  const opened21 = openAll(g21);
  check(
    "and the solo player places twice, team by team",
    names(g21, opened21.order) === "Ann,Bo,Cat,Bo",
    names(g21, opened21.order),
  );
  check(
    "both sides start with two circles",
    g21.teams.every((t) => t.placed === 2),
  );
  const g31 = createGame(people(["A", "B", "C", "D"], [0, 1, 0, 0]), {
    teams: [[0, 2, 3], [1]],
    teamMode: true,
  });
  check(
    "a 3v1 board is sized for six openings, not four players",
    g31.size === gridSizeFor(6) && g31.size !== gridSizeFor(4),
    `${g31.size}`,
  );

  // --- a dropout: only that player is out ---
  const drop = twoTwo();
  openAll(drop);
  const coralBefore = drop.grid.flat().filter((cell) => cell.owner === 0).length;
  abandonPlayer(drop, 0); // Ann, on turn
  check(
    "an abandoned member's turn goes to their partner",
    drop.currentTurn === 2 && at(drop.players, 0).status === "abandoned",
    `on turn: ${at(drop.players, drop.currentTurn).name}`,
  );
  check(
    "and the team stays in, its circles still its own",
    at(drop.teams, 0).status === "active" &&
      drop.knockouts.length === 0 &&
      drop.grid.flat().filter((cell) => cell.owner === 0).length === coralBefore,
  );
  const carried: number[] = [];
  for (let i = 0; i < 4; i++) carried.push(playOn(drop));
  check(
    "the partner takes every one of the team’s turns",
    names(drop, carried) === "Cat,Bo,Cat,Dee",
    names(drop, carried),
  );
  check(
    "a restored member rejoins the rotation",
    restorePlayer(drop, 0) && at(drop.players, 0).status === "active",
  );

  // --- every member gone: the team goes grey ---
  const six = () =>
    createGame(people(["A1", "B1", "C1", "A2", "B2", "C2"], [0, 1, 2, 0, 1, 2]), {
      teams: [
        [0, 3],
        [1, 4],
        [2, 5],
      ],
      teamMode: true,
    });
  const grey = six();
  openAll(grey);
  abandonPlayer(grey, 0);
  abandonPlayer(grey, 3);
  check(
    "with every member gone the team is out, its circles grey but on the board",
    at(grey.teams, 0).status === "abandoned" &&
      grey.knockouts.map((g) => g.join()).join("|") === "0" &&
      grey.grid.flat().some((cell) => cell.owner === 0) &&
      grey.phase === "playing",
  );
  check("and the turn has moved to another team", teamOf(grey, grey.currentTurn) !== 0);

  // --- a flag is a team loss ---
  const flag = six();
  openAll(flag);
  abandonTeam(flag, 1);
  check(
    "running out of time knocks out the whole team at once",
    at(flag.teams, 1).status === "abandoned" &&
      at(flag.players, 1).status === "abandoned" &&
      at(flag.players, 4).status === "abandoned" &&
      flag.knockouts.map((g) => g.join()).join("|") === "1",
  );

  // --- the winner is a team ---
  const won = twoTwo();
  openAll(won);
  abandonTeam(won, 1);
  check(
    "the game is won by a team, named by its team index",
    won.phase === "ended" && won.winner === 0,
    `${won.phase}, winner ${won.winner}`,
  );
}

async function main() {
  placementRuleChecks();
  chaosRuleChecks();
  teamRuleChecks();

  const alice = io(URL);
  const bob = io(URL);

  // create + join
  const created = await emitAck(alice, "room:create", { name: "Alice" });
  check("room created", created.ok && typeof created.code === "string" && created.code.length === 4);
  const code = created.code;

  const bobUpdate = waitFor(alice, "room:update", (v) => v.players.length === 2);
  const joined = await emitAck(bob, "room:join", { code, name: "Bob" });
  check("bob joined", joined.ok);
  const afterJoin = await bobUpdate;
  check("alice saw bob join", true);

  // colours — handed out in order on arrival, swappable while still in the lobby
  check(
    "joining takes the first free colour",
    at(afterJoin.players, 0).color === 0 && at(afterJoin.players, 1).color === 1,
  );
  check("a colour someone else holds is refused", !(await emitAck(bob, "room:color", { color: 0 })).ok);
  check(
    "a colour past the end of the palette is refused",
    !(await emitAck(bob, "room:color", { color: 99 })).ok,
  );
  check("a colour that is not a number is refused", !(await emitAck(bob, "room:color", { color: "red" })).ok);

  const colorUpdate = waitFor(alice, "room:update", (v) => at(v.players, 1).color === 4);
  check("bob takes a free colour", (await emitAck(bob, "room:color", { color: 4 })).ok);
  await colorUpdate;
  check("alice saw the change", true);
  // The one he gave up went back into the pool.
  check("alice takes the colour bob let go", (await emitAck(alice, "room:color", { color: 1 })).ok);

  // start
  const started = Promise.all([waitFor(alice, "game:started"), waitFor(bob, "game:started")]);
  const startRes = await emitAck(alice, "game:start");
  check("game started", startRes.ok);
  const [gsA] = await started;
  check("5x5 board", gsA.game.size === 5);
  check("placement phase", gsA.game.phase === "placement");
  check(
    "lobby colours carried into the game",
    [...gsA.game.players]
      .map((p: any) => p.color)
      .sort()
      .join() === "1,4",
  );
  check("colours are fixed once play starts", !(await emitAck(bob, "room:color", { color: 2 })).ok);
  // Nothing was set in the lobby, so nothing is timed — untimed stays the default.
  check("an untimed game carries no clock", gsA.game.clock === null);
  check("and nothing is marked before anyone has played", gsA.game.lastMove === null);

  // The whole turn order is drawn when the game starts, so the script follows
  // the board rather than assuming it is Alice. Everything below is written in
  // terms of the player on turn and the player waiting.
  const { socks: seatSock, tokens: seatToken } = seating(gsA.game, [
    { sock: alice, playerId: created.playerId, token: created.token },
    { sock: bob, playerId: joined.playerId, token: joined.token },
  ]);
  const openerSeat = 0;
  const waiterSeat = 1;
  const opener = at(seatSock, 0);
  const waiter = at(seatSock, 1);
  const waiterName = at(gsA.game.players, 1).name;
  // The key to a seat, which is handed only to the socket that took it — not
  // the player id, which everybody in the room is sent.
  const waiterToken = seatToken[1];
  console.log(`  ..  ${at(gsA.game.players, 0).name} opens`);

  // Nobody may play over the wheel, so this waits it out before anything else —
  // otherwise every check below would come back refused for that reason rather
  // than the one it is testing.
  check(
    "no move lands while the draw is still turning",
    !(await emitAck(opener, "game:move", { r: 2, c: 3 })).ok,
  );
  await drawOver();

  // wrong-turn move rejected
  const badMove = await emitAck(waiter, "game:move", { r: 0, c: 0 });
  check("out-of-turn move rejected", !badMove.ok, badMove.error);

  // Placements far apart, so the first explosion does not end the game. (2,3)
  // rather than the middle: the middle is shut to openings, and it has all four
  // neighbours just the same, which is what the burst below is here to show.
  let upd = waitFor(waiter, "game:update", (u) => u.reason === "move");
  check("opener placement ok", (await emitAck(opener, "game:move", { r: 2, c: 3 })).ok);
  let u = await upd;
  await boardFree(u);
  check("placement broadcast tap 3 dots", must(u.move).tap.dots === 3);
  check(
    "the square played on is marked",
    u.game.lastMove?.r === 2 && u.game.lastMove?.c === 3 && u.game.lastMove?.seat === openerSeat,
  );

  upd = waitFor(opener, "game:update", (u2) => u2.reason === "move");
  check("waiter placement ok", (await emitAck(waiter, "game:move", { r: 0, c: 0 })).ok);
  u = await upd;
  await boardFree(u);
  check("playing phase after placements", u.game.phase === "playing");
  check("opener to move again", u.game.currentTurn === openerSeat);

  // opener taps their 3-dot circle -> explosion. The far corner is out of
  // reach, so the other player keeps a circle and the game carries on.
  upd = waitFor(waiter, "game:update", (u2) => u2.reason === "move");
  check("opener tap ok", (await emitAck(opener, "game:move", { r: 2, c: 3 })).ok);
  u = await upd;
  await boardFree(u);
  check("explosion had steps", must(u.move).steps.length >= 1);
  check("game still playing", u.game.phase === "playing");
  check(
    "the burst square emptied, neighbours captured",
    cellAt(u.game.grid, 2, 3).owner === null && cellAt(u.game.grid, 1, 3).owner === openerSeat,
  );
  // The square is empty now — the mark is where they tapped, which is the thing
  // a cascade makes hard to see, not where the cascade ended up.
  check(
    "the mark stays on the square tapped, blown up or not",
    u.game.lastMove?.r === 2 && u.game.lastMove?.c === 3,
  );

  // disconnect the waiting player -> pause
  const pauseP = waitFor(opener, "game:update", (u2) => u2.reason === "pause");
  waiter.disconnect();
  const pu = await pauseP;
  check(
    "pause broadcast with the absent player listed",
    pu.pauses.length === 1 && at(pu.pauses, 0).playerName === waiterName,
  );
  // How long is left, not the moment it runs out. A moment would be read against
  // whatever the receiving machine thinks the time is, and a clock a quarter of
  // a minute out would show a quarter of the wait missing.
  check(
    "and the wait sent as a length of time, near enough the whole minute",
    at(pu.pauses, 0).remaining > 59_000 && at(pu.pauses, 0).remaining <= 60_000,
    `${at(pu.pauses, 0).remaining}ms`,
  );
  check("the mark survives the game being paused", pu.game.lastMove?.r === 2);

  // rejoin -> resume
  const back = io(URL);
  const resumeP = waitFor(opener, "game:update", (u2) => u2.reason === "resume");
  // The seat's own id will not open it, though every socket in the room has
  // been sent one — including this one, in the pause broadcast above.
  check(
    "a seat cannot be reclaimed with the player id everyone can see",
    !(await emitAck(back, "room:rejoin", { code, playerId: at(pu.pauses, 0).playerId })).ok,
  );
  const rejoin = await emitAck(back, "room:rejoin", { code, token: waiterToken });
  check("rejoin ok with game snapshot", rejoin.ok && rejoin.game?.phase === "playing");
  // They were away for none of it, but somebody arriving to watch would have
  // been — the snapshot has to say where play last was either way.
  check(
    "the snapshot says where play last was",
    rejoin.game?.lastMove?.r === 2 && rejoin.game?.lastMove?.seat === openerSeat,
  );
  const ru = await resumeP;
  check("resume clears pauses", ru.pauses.length === 0);

  // the rejoined socket can move
  upd = waitFor(opener, "game:update", (u2) => u2.reason === "move");
  check("tap ok after rejoin", (await emitAck(back, "game:move", { r: 0, c: 0 })).ok);
  u = await upd;
  check("corner explosion", must(u.move).steps.length >= 1 && cellAt(u.game.grid, 0, 1).owner === waiterSeat);

  // explicit leave -> immediate abandon -> the opener wins
  const abandonP = waitFor(opener, "game:update", (u2) => u2.reason === "abandon");
  back.emit("room:leave");
  const au = await abandonP;
  check("abandoned on leave", at(au.game.players, waiterSeat).status === "abandoned");
  check("opener wins", au.game.phase === "ended" && au.game.winner === openerSeat);
  // And there is no walking back in afterwards. The board has not moved on —
  // nothing can move on a finished game — so the only thing standing between a
  // player and their old seat is that they chose to give it up.
  check(
    "walking out is not something a rejoin can undo",
    !(await emitAck(back, "room:rejoin", { code, token: waiterToken })).ok,
  );

  opener.disconnect();
  back.disconnect();

  await chaosRoomChecks();
  await teamRoomChecks();
  await teamCupChecks();
  await lobbyHoldChecks();
  await clockChecks();
  await freePassChecks();
  await staleGraceChecks();
  await seatProbeChecks();
  await seatFreedMidProbeChecks();
  await abortChecks();
  await kickChecks();
  await cupReturnChecks();
  await singleGameReturnChecks();
  await portChecks();

  console.log(failures === 0 ? "\nE2E PASSED" : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

/**
 * Which of two connections a seat belongs to.
 *
 * A seat is held by a socket, and a socket can outlive the person on the far end
 * of it: a phone that drops off a network does not get to close anything on the
 * way out, so this side goes on holding a connection nobody is behind until its
 * ping times out — most of a minute, all of it spent turning away the one person
 * whose seat it is. So the seat is asked to answer for itself before anybody is
 * turned away from it.
 *
 * The rest of the harness opens plain sockets, which is fine everywhere else:
 * nothing is ever probed unless a second connection turns up holding a seated
 * player's token, and this is the only place that happens.
 */
async function seatProbeChecks() {
  console.log("\n  ..  a seat held by a connection nobody is behind");
  // What a real client does, and the whole of what it does: see `room:probe`.
  const answering = () => {
    const s = io(URL);
    s.on("room:probe", (ack: () => void) => ack());
    return s;
  };

  const host = answering();
  const made = await emitAck(host, "room:create", { name: "Held" });
  const code: string = made.code;

  // A second tab, with the first still very much there.
  const second = answering();
  const refused = await emitAck(second, "room:rejoin", { code, token: made.token });
  check("a seat that answers for itself is not handed over", !refused.ok);
  check("and the client is told it is alive rather than lost", refused.alreadyConnected === true);
  second.disconnect();

  // The same again against a connection that is still here as far as this side
  // is concerned and has nobody behind it. A plain socket and not `answering()`:
  // saying nothing is the whole of what is being modelled.
  const seated = waitFor(host, "room:update", (v) => v.players.length === 2);
  const quiet = io(URL);
  const quietJoin = await emitAck(quiet, "room:join", { code, name: "Gone" });
  await seated;

  const cameBack = answering();
  const took = await emitAck(cameBack, "room:rejoin", { code, token: quietJoin.token });
  check("a seat nobody answers for goes back to whoever holds its token", took.ok, took.error ?? "");
  check("and it is the same seat, not a second one", took.room.players.length === 2);

  // A claim that does not survive its own probe. The seat is held by a socket
  // that will not answer, so the request is going to wait out the full timeout
  // — and the connection that made it goes away while it does. Nothing may be
  // seated on its behalf: a seat stamped with a socket that has already
  // disconnected is one nothing can ever free, and the turn coming to rest
  // there would kill the board for everybody else in the room.
  const third = waitFor(host, "room:update", (v: any) => v.players.length === 3);
  const stillQuiet = io(URL);
  const stillQuietJoin = await emitAck(stillQuiet, "room:join", { code, name: "Quiet" });
  await third;

  const vanishing = io(URL);
  vanishing.emit("room:rejoin", { code, token: stillQuietJoin.token }, () => {});
  // Long enough to be waiting on the probe, nowhere near long enough for it to
  // have given up: the point is to disappear in the middle of it.
  await sleep(300);
  vanishing.disconnect();
  // Out the far side of the probe's own timeout, and then some.
  await sleep(3000);

  // The seat was left exactly as it was, so it still answers to the connection
  // that has it — and letting go now takes the seat with it. That is the whole
  // test: a seat stamped with a socket that has already gone could never do
  // this, because nothing would ever match it again.
  const freed = waitFor(
    host,
    "room:update",
    (v: any) => !v.players.some((p: any) => p.id === stillQuietJoin.playerId),
  );
  stillQuiet.disconnect();
  let released = true;
  try {
    await freed;
  } catch {
    released = false;
  }
  check(
    "a claim whose connection died mid-probe seats nobody",
    released,
    released ? "" : "the seat is held by something that can no longer let go of it",
  );

  for (const s of [host, quiet, cameBack]) s.disconnect();
}

/**
 * A seat that empties while somebody is asking after it. The probe takes real
 * time, and the ordinary way into this is the least exotic thing a person can
 * do: open the game in a second tab, then close the first one. The seat is then
 * sitting in its grace period with nobody in it — which is the one case the
 * token exists for — and being told it is taken is both untrue and expensive,
 * because the client does not argue with that answer and the seat is abandoned
 * a minute later with nothing trying to save it.
 */
async function seatFreedMidProbeChecks() {
  console.log("\n  ..  a seat that empties while it is being asked after");
  const answering = () => {
    const s = io(URL);
    s.on("room:probe", (ack: () => void) => ack());
    return s;
  };

  const host = answering();
  const made = await emitAck(host, "room:create", { name: "Host" });
  const code: string = made.code;

  // Plain, so it will not answer for itself: this is the tab that has been
  // left open and is about to be closed. It has to be a game rather than a
  // lobby, because a lobby seat is simply taken away when its connection goes
  // and there is then nothing left to come back to.
  const seated = waitFor(host, "room:update", (v: any) => v.players.length === 2);
  const firstTab = io(URL);
  const firstJoin = await emitAck(firstTab, "room:join", { code, name: "Two" });
  await seated;
  const dealt = waitFor(host, "game:started");
  check("a game is on", (await emitAck(host, "game:start")).ok);
  await dealt;

  // The second tab asks after the seat, and the first is closed while it waits.
  const secondTab = answering();
  const claim = emitAck(secondTab, "room:rejoin", { code, token: firstJoin.token });
  await sleep(300);
  firstTab.disconnect();
  const got = await claim;
  check(
    "a seat emptied mid-probe goes to whoever was asking with its token",
    got.ok === true,
    got.ok ? "" : got.alreadyConnected ? "told the seat was taken" : (got.error ?? ""),
  );

  for (const s of [host, secondTab]) s.disconnect();
}

/**
 * The chaos toggle as a room setting: whose it is to set, when it may be set,
 * and that a board dealt with it on actually sprouts drops once play begins.
 * The rules the drops then follow are covered on boards above, where the
 * randomness can be stubbed.
 */
async function chaosRoomChecks() {
  console.log("\n  ..  chaos mode as a room setting");
  const host = io(URL);
  const made = await emitAck(host, "room:create", { name: "Havoc" });
  const code: string = made.code;
  const guest = io(URL);
  const guestJoin = await emitAck(guest, "room:join", { code, name: "Calm" });
  check("a room starts with chaos off", made.room.chaos === false);

  const refused = await emitAck(guest, "room:chaos", { on: true });
  check("a player cannot turn chaos mode on", !refused.ok, refused.error ?? "");

  const seen = waitFor(guest, "room:update", (v) => v.chaos === true);
  check("the host turns it on", (await emitAck(host, "room:chaos", { on: true })).ok);
  await seen;
  check("and everybody in the lobby is told, not just the host", true);

  const startedP = Promise.all([waitFor(host, "game:started"), waitFor(guest, "game:started")]);
  check("a chaos game starts", (await emitAck(host, "game:start")).ok);
  const [gs] = await startedP;
  check("the board is dealt carrying the mode", gs.game.chaos !== null);
  const late = await emitAck(host, "room:chaos", { on: false });
  check("and it cannot be switched once the game is under way", !late.ok, late.error ?? "");

  const { socks } = seating(gs.game, [
    { sock: host, playerId: made.playerId, token: made.token },
    { sock: guest, playerId: guestJoin.playerId, token: guestJoin.token },
  ]);
  await drawOver();

  // Nothing may appear while the openings are going down, and a lap is at most
  // two moves with two seats — so the first is always down inside four.
  let game = gs.game;
  let announced = 0;
  let duringPlacement = 0;
  let mismatched = "";
  for (let i = 0; i < 6; i++) {
    const seat: number = game.currentTurn;
    const placing = game.phase === "placement";
    const upd = waitFor(host, "game:update", (u) => u.reason === "move");
    await emitAck(at(socks, seat), "game:move", quietMove(game, seat));
    const done = await upd;
    await boardFree(done);
    game = done.game;
    const drop = must(done.move).drop;
    if (drop) {
      announced++;
      // The square it names has to be the square the board it arrived with
      // actually carries a marker on, or the two would be telling different
      // stories about the same move.
      if (cellAt(game.grid, drop.r, drop.c).power !== drop.power) {
        mismatched = `(${drop.r},${drop.c})`;
      }
    }
    if (placing && game.grid.flat().some((cell: any) => cell.power)) duringPlacement++;
  }
  check("no drop lands while the openings are going down", duringPlacement === 0);
  check("and once play is under way they do", announced > 0, `${announced} over the run`);
  check(
    "each one riding out on the move that produced it, on the square it landed on",
    mismatched === "",
    mismatched ? `the board says otherwise at ${mismatched}` : "",
  );

  for (const s of [host, guest]) s.disconnect();
}

/**
 * Teams as a room setting: the toggle, colours shared only while it is on, the
 * reshuffle when it goes off, a start refused with one colour, and a single
 * game won by a pair — with both of them banking the win.
 */
async function teamRoomChecks() {
  console.log("\n  ..  teams as a room setting");
  const socks: [Socket, Socket, Socket, Socket] = [io(URL), io(URL), io(URL), io(URL)];
  const names = ["Ann", "Bo", "Cat", "Dee"];
  const made = await emitAck(at(socks, 0), "room:create", { name: at(names, 0) });
  const code: string = made.code;
  const entries = [{ sock: socks[0], playerId: made.playerId, token: made.token }];
  for (let i = 1; i < 4; i++) {
    const ack = await emitAck(at(socks, i), "room:join", { code, name: at(names, i) });
    entries.push({ sock: at(socks, i), playerId: ack.playerId, token: ack.token });
  }
  const [host, bo, cat, dee] = socks;
  check("a room starts in free-for-all", made.room.teamMode === false);
  check("and a held colour is refused there", !(await emitAck(cat, "room:color", { color: 0 })).ok);
  const refused = await emitAck(bo, "room:teams", { on: true });
  check("a player cannot turn teams on", !refused.ok, refused.error ?? "");

  let seen = waitFor(dee, "room:update", (v) => v.teamMode === true);
  check("the host turns teams on", (await emitAck(host, "room:teams", { on: true })).ok);
  let view = await seen;
  check(
    "and turning it on moves nobody",
    view.players.map((p: any) => p.color).join() === "0,1,2,3",
    view.players.map((p: any) => p.color).join(),
  );

  // Everybody on one colour is one team, with nobody to play.
  for (const s of [bo, cat, dee]) {
    check("with teams on a held colour can be shared", (await emitAck(s, "room:color", { color: 0 })).ok);
  }
  const oneTeam = await emitAck(host, "game:start");
  check(
    "a start with one colour is refused",
    !oneTeam.ok && oneTeam.error === "Pick at least two teams",
    oneTeam.error ?? "it started",
  );
  // Three on Coral and Dee alone on Sky: a 3v1, which does not start.
  await emitAck(dee, "room:color", { color: 1 });
  const uneven = await emitAck(host, "game:start");
  check(
    "a start with uneven teams is refused",
    !uneven.ok && uneven.error === "Teams must be the same size",
    uneven.error ?? "it started",
  );
  await emitAck(dee, "room:color", { color: 0 });

  // Off again: the earliest joiner keeps the shared colour, everyone else is
  // handed a free one.
  seen = waitFor(dee, "room:update", (v) => v.teamMode === false);
  check("the host turns teams off", (await emitAck(host, "room:teams", { on: false })).ok);
  view = await seen;
  const offColors: number[] = view.players.map((p: any) => p.color);
  check(
    "turning it off gives every duplicate but the earliest a free colour",
    offColors[0] === 0 && new Set(offColors).size === 4,
    offColors.join(),
  );
  check("and sharing is refused again", !(await emitAck(cat, "room:color", { color: 0 })).ok);

  // A 2v2 with a clock: Coral is Ann and Cat, Sky is Bo and Dee.
  await emitAck(host, "room:teams", { on: true });
  await emitAck(host, "room:timeControl", { id: "5+0" });
  await emitAck(bo, "room:color", { color: 1 });
  await emitAck(cat, "room:color", { color: 0 });
  seen = waitFor(host, "room:update", (v) => v.players.map((p: any) => p.color).join() === "0,1,0,1");
  await emitAck(dee, "room:color", { color: 1 });
  await seen;

  const startedP = waitFor(host, "game:started");
  const dealt = waitFor(host, "room:update", (r) => r.status === "ingame");
  check("a 2v2 starts", (await emitAck(host, "game:start")).ok);
  let game = (await startedP).game;
  await dealt;
  check(
    "dealt as two teams of two, each one colour",
    game.teamMode === true &&
      game.teams.length === 2 &&
      game.teams.every(
        (t: any) =>
          t.members.length === 2 && t.members.every((m: number) => at(game.players, m).color === t.color),
      ),
  );
  check("on a board sized for four openings", game.size === gridSizeFor(4), `${game.size}`);
  check(
    "with one clock per team, run by the member on turn",
    game.clock?.remaining.length === 2 && game.clock.running === at(game.players, game.currentTurn).team,
  );
  const { socks: seat } = seating(game, entries);
  await drawOver();

  const teamSeq: number[] = [];
  const openingAt = new Map<number, { r: number; c: number }>();
  const seatSeq: number[] = [];
  const move = async (to?: { r: number; c: number }) => {
    const s: number = game.currentTurn;
    const where = to ?? quietMove(game, at(game.players, s).team);
    const upd = waitFor(host, "game:update", (u) => u.reason === "move");
    const res = await emitAck(at(seat, s), "game:move", where);
    if (!res.ok) throw new Error(`team move refused: ${res.error}`);
    const done = await upd;
    await boardFree(done);
    if (game.phase === "placement") openingAt.set(s, where);
    seatSeq.push(s);
    teamSeq.push(at(game.players, s).team);
    game = done.game;
    return done;
  };
  for (let i = 0; i < 4; i++) await move();
  check("placement alternates between the teams", teamSeq.join() === "0,1,0,1", teamSeq.join());
  check(
    "and every member opens once, three steps from everybody, teammates included",
    new Set(seatSeq).size === 4 &&
      [...openingAt.values()].every((a, i, all) =>
        all.every((b, j) => i === j || Math.abs(a.r - b.r) + Math.abs(a.c - b.c) >= 3),
      ),
  );
  const firstMover: number = game.currentTurn;
  const partner = must(
    at(game.teams, at(game.players, firstMover).team).members.find((m) => m !== firstMover),
    "a partner",
  );
  const partnerOpening = must(openingAt.get(partner), "the partner's opening");
  const tapped = await move(partnerOpening);
  check(
    "a member can play the circle their partner placed",
    must(tapped.move).playerIndex === firstMover &&
      must(tapped.move).tap.owner === at(game.players, firstMover).team,
  );
  for (let i = 0; i < 3; i++) await move();
  check(
    "turns go Coral-A, Sky-A, Coral-B, Sky-B",
    seatSeq.slice(4).join() === seatSeq.slice(0, 4).join(),
    seatSeq
      .slice(4)
      .map((s) => at(game.players, s).name)
      .join(","),
  );

  // A walkout knocks out only that player: the partner carries on. The pair
  // walking out is the one the host is not on, since the host's socket is the
  // one listening.
  const hostSeat = game.players.findIndex((p: any) => p.id === made.playerId);
  const skyTeam = 1 - at(game.players, hostSeat).team;
  const skyMembers = at(game.teams, skyTeam).members;
  const skyA = at(skyMembers, 0);
  const skyB = at(skyMembers, 1);
  let gone = waitFor(host, "game:update", (u) => u.reason === "abandon");
  at(seat, skyA).emit("room:leave");
  game = (await gone).game;
  check(
    "a member walking out leaves their team in, circles and all",
    at(game.players, skyA).status === "abandoned" &&
      at(game.teams, skyTeam).status === "active" &&
      game.grid.flat().some((cell: any) => cell.owner === skyTeam),
  );

  // Both out: the other team takes it, and both of them bank it.
  gone = waitFor(host, "game:update", (u) => u.game.phase === "ended");
  const banked = waitFor(host, "room:update", (v) => v.players.filter((p: any) => p.wins === 1).length === 2);
  at(seat, skyB).emit("room:leave");
  game = (await gone).game;
  check("the game is won by a team", game.winner === 1 - skyTeam, `winner ${game.winner}`);
  const tally = await banked;
  const winners = at(game.teams, 1 - skyTeam).members.map((m: number) => at(game.players, m).id);
  check(
    "and every member of it banks the win and the streak",
    winners.every((id: string) => {
      const p = tally.players.find((q: any) => q.id === id);
      return p?.wins === 1 && p?.streak === 1;
    }),
  );

  for (const s of socks) s.disconnect();
}

/**
 * A three-round cup played in teams. Each round is ended by the Sky pair both
 * dropping twice — the second drop gets no grace, so the table steps past them
 * — and coming back before the next deal, so they stay in the cup. Coral wins
 * all three, and its two members finish level at the top: which in a free-for-
 * all cup is a decider, and in a team cup is simply one team winning.
 */
async function teamCupChecks() {
  console.log("\n  ..  a cup played in teams");
  const names = ["Ann", "Bo", "Cat", "Dee"];
  const colors = [0, 1, 0, 1];
  const host = io(URL);
  const made = await emitAck(host, "room:create", { name: names[0] });
  const code: string = made.code;
  const byId = new Map<string, { sock: Socket; token: string; name: string }>();
  byId.set(made.playerId, { sock: host, token: made.token, name: at(names, 0) });
  const all: Socket[] = [host];
  for (let i = 1; i < 4; i++) {
    const sock = io(URL);
    all.push(sock);
    const ack = await emitAck(sock, "room:join", { code, name: names[i] });
    byId.set(ack.playerId, { sock, token: ack.token, name: at(names, i) });
  }
  await emitAck(host, "room:teams", { on: true });
  for (const [, e] of byId) await emitAck(e.sock, "room:color", { color: colors[names.indexOf(e.name)] });
  await emitAck(host, "room:tournament", { rounds: 3 });

  const idOf = (name: string) => [...byId.entries()].find(([, e]) => e.name === name)![0];
  const coralIds = [idOf("Ann"), idOf("Cat")];

  let startedP = waitFor(host, "game:started");
  check("a team cup starts", (await emitAck(host, "game:start")).ok);
  let lastTable: any = null;
  for (let round = 1; round <= 3; round++) {
    let game = (await startedP).game;
    await drawOver();
    const socketOf = (s: number) => byId.get(at(game.players, s).id)!;
    const sky = must(
      game.players.find((p) => p.color === 1),
      "a player on Sky",
    ).team;

    // The room update the round's result rides in on: this round's figures in,
    // and either the countdown to the next or the cup over.
    const scored = waitFor(
      host,
      "room:update",
      (v) =>
        v.tournament?.round === round &&
        v.tournament.standings.some((r: any) => r.gained !== null) &&
        (v.tournament.nextIn !== null || v.tournament.finished),
    );
    while (game.phase !== "ended") {
      const s: number = game.currentTurn;
      if (at(game.players, s).team !== sky) {
        const upd = waitFor(host, "game:update", (u) => u.reason === "move");
        await emitAck(socketOf(s).sock, "game:move", quietMove(game, at(game.players, s).team));
        const done = await upd;
        await boardFree(done);
        game = done.game;
        continue;
      }
      // Drop once and come back, then drop again: no grace the second time.
      const e = socketOf(s);
      const pausedP = waitFor(host, "game:update", (u) => u.reason === "pause");
      e.sock.disconnect();
      await pausedP;
      const again = io(URL);
      all.push(again);
      const held = await emitAck(again, "room:rejoin", { code, token: e.token });
      if (!held.ok) throw new Error(`a first drop was not waited for: ${held.error}`);
      const goneP = waitFor(host, "game:update", (u) => u.reason === "abandon");
      again.disconnect();
      game = (await goneP).game;
    }
    const table = await scored;
    lastTable = table;
    // Back before the next deal, so the cup still has them.
    for (const [id, e] of byId) {
      if (e.sock.connected) continue;
      const back = io(URL);
      all.push(back);
      const ret = await emitAck(back, "room:rejoin", { code, token: e.token });
      if (!ret.ok) throw new Error(`could not come back to the cup: ${ret.error}`);
      byId.set(id, { ...e, sock: back });
    }
    const rows = must(table.tournament).standings;
    if (round === 1) {
      check(
        "the standings have one row per team, naming both members",
        rows.length === 2 && rows.every((r: any) => r.playerIds.length === 2 && r.names.length === 2),
        rows.map((r: any) => r.names.join(" & ")).join(" / "),
      );
      check(
        "and the round is paid per team: 5 to the winners, 3 to the pair behind",
        at(rows, 0).color === 0 &&
          at(rows, 0).points === 5 &&
          at(rows, 0).gained === 5 &&
          at(rows, 1).points === 3,
        rows.map((r: any) => `${r.points}`).join(" / "),
      );
    }
    if (round < 3) {
      startedP = waitFor(host, "game:started");
      const skipped = await emitAck(host, "game:nextRound");
      if (!skipped.ok) throw new Error(`could not deal round ${round + 1}: ${skipped.error}`);
    }
  }
  const t = lastTable.tournament;
  check(
    "two teammates level at the top call no decider",
    t.finished === true && t.decider === false,
    `finished ${t.finished}, decider ${t.decider}`,
  );
  check(
    "and the cup goes to every member of the winning team",
    t.championIds.length === 2 && coralIds.every((id) => t.championIds.includes(id)),
  );
  check(
    "with the same points banked for each of them",
    t.standings[0].points === 15 && t.standings[1].points === 9,
    t.standings.map((r: any) => r.points).join(" / "),
  );
  const winsFor = lastTable.players.filter((p: any) => coralIds.includes(p.id)).map((p: any) => p.wins);
  check("both of them take a trophy", winsFor.join() === "1,1", winsFor.join());

  for (const s of all) s.disconnect();
}

/**
 * A host whose connection drops is nearly always refreshing the page, and the
 * room would go with them — so their seat waits. Nobody else's does.
 */
async function lobbyHoldChecks() {
  console.log("\n  ..  lobby reconnects");
  const host = io(URL);
  const made = await emitAck(host, "room:create", { name: "Hosty" });
  const code: string = made.code;
  const hostId: string = made.playerId;
  const hostToken: string = made.token;

  // Alone in the room, so there is nobody else keeping it open: if the seat is
  // not held, the room is gone before the page has finished reloading.
  host.disconnect();
  await sleep(300);
  const back1 = io(URL);
  const r1 = await emitAck(back1, "room:rejoin", { code, token: hostToken });
  check("a solo host can refresh without losing the room", r1.ok);
  check(
    "and comes back to the same seat",
    r1.ok && r1.room.players.length === 1 && at(r1.room.players, 0).color === 0,
  );
  check("still holding the room", r1.ok && r1.room.hostId === hostId);

  const guest = io(URL);
  check("guest joined", (await emitAck(guest, "room:join", { code, name: "Guest" })).ok);

  const wentAway = waitFor(guest, "room:update", (v) => !at(v.players, 0).connected);
  back1.disconnect();
  const away = await wentAway;
  check("the others see the seat kept, not emptied", away.players.length === 2);
  check("and the host badge stays put", away.hostId === hostId);

  const cameBack = waitFor(guest, "room:update", (v) => at(v.players, 0).connected);
  const back2 = io(URL);
  check("host rejoins", (await emitAck(back2, "room:rejoin", { code, token: hostToken })).ok);
  const home = await cameBack;
  check("the room they left is the room they get back", home.hostId === hostId);

  // Nothing above should have made leaving any slower.
  const left = waitFor(back2, "room:update", (v) => v.players.length === 1);
  guest.emit("room:leave");
  await left;
  check("leaving on purpose still frees the seat at once", true);

  // Only the host's seat is worth keeping. Nothing of the room lives in
  // anyone else's, so theirs goes the moment they do.
  const two = io(URL);
  const twoJoin = await emitAck(two, "room:join", { code, name: "Two" });
  const seatGone = waitFor(back2, "room:update", (v) => v.players.length === 1);
  two.disconnect();
  await seatGone;
  check("a player who drops leaves no seat behind", true);
  const stale = io(URL);
  check(
    "and has nothing to come back to",
    !(await emitAck(stale, "room:rejoin", { code, token: twoJoin.token })).ok,
  );

  // The room the host held on to is still a room that plays.
  const three = io(URL);
  await emitAck(three, "room:join", { code, name: "Three" });
  const startedP = waitFor(back2, "game:started");
  check("the game starts", (await emitAck(back2, "game:start")).ok);
  const gs = await startedP;
  check("with both players dealt in", gs.game.players.length === 2);

  for (const s of [back2, two, three, stale]) s.disconnect();
}

/**
 * The clock. Handed to whoever is on turn, frozen the moment the turn ends, and
 * held off entirely while nobody can move — through the opening draw, and while
 * the game waits on somebody who dropped.
 */
async function clockChecks() {
  console.log("\n  ..  time controls");
  const host = io(URL);
  const made = await emitAck(host, "room:create", { name: "Tick" });
  const code: string = made.code;

  const guest = io(URL);
  const guestJoin = await emitAck(guest, "room:join", { code, name: "Tock" });

  // Only the host sets it, and only to something that exists.
  check("a player cannot set the clock", !(await emitAck(guest, "room:timeControl", { id: "3+0" })).ok);
  check("a made-up control is refused", !(await emitAck(host, "room:timeControl", { id: "9+9" })).ok);

  // 5 minutes with 5 seconds a move: an increment big enough to see a fast
  // move leave the mover better off than they started.
  const seen = waitFor(guest, "room:update", (v) => v.timeControlId === "5+5");
  check("the host sets the clock", (await emitAck(host, "room:timeControl", { id: "5+5" })).ok);
  await seen;
  check("everyone in the lobby is told which clock", true);
  check("and turning it off again works", (await emitAck(host, "room:timeControl", { id: null })).ok);
  await emitAck(host, "room:timeControl", { id: "5+5" });

  const startedP = Promise.all([waitFor(host, "game:started"), waitFor(guest, "game:started")]);
  check("a timed game starts", (await emitAck(host, "game:start")).ok);
  const [gs] = await startedP;
  const clock = must(gs.game.clock);
  check(
    "both clocks are set to the control",
    clock?.remaining.every((m: number) => m === 300_000),
  );
  check("the opener holds the clock", clock.running === gs.game.currentTurn);
  // Nobody can play through the wheel, so nobody pays for it either.
  check(
    "but it does not start until the draw is over",
    clock.startsIn > REVEAL_TOTAL_MS - 500 && clock.startsIn <= REVEAL_TOTAL_MS,
    `${clock.startsIn}ms`,
  );
  // The same window, said out loud to the board rather than only to the clock:
  // a board that arrives already spoken for has to be told, or it comes alive
  // under the wheel and swallows every tap until the wheel lands.
  check(
    "and the board is handed the same window it is being held for",
    gs.heldFor > REVEAL_TOTAL_MS - 500 && gs.heldFor <= REVEAL_TOTAL_MS,
    `${gs.heldFor}ms`,
  );

  const { socks: seatSock, tokens: seatToken } = seating(gs.game, [
    { sock: host, playerId: made.playerId, token: made.token },
    { sock: guest, playerId: guestJoin.playerId, token: guestJoin.token },
  ]);
  const opener = at(seatSock, 0);
  const waiter = at(seatSock, 1);
  const openerSeat = 0;
  const waiterSeat = 1;

  // Past the draw, and a second of thinking on top of it.
  await sleep(REVEAL_TOTAL_MS + 1000);

  let upd = waitFor(waiter, "game:update", (u) => u.reason === "move");
  check("the opener places", (await emitAck(opener, "game:move", { r: 2, c: 3 })).ok);
  let u = await upd;
  const afterMove = must(u.game.clock);
  check("their thinking time came off", at(afterMove.remaining, openerSeat) < 300_000 + 5_000);
  check(
    "and the move bought its increment back",
    at(afterMove.remaining, openerSeat) > 300_000 + 3_000,
    `${at(afterMove.remaining, openerSeat)}ms`,
  );
  check("the turn hands the clock straight on", afterMove.running === waiterSeat);
  // Even a move that explodes nothing takes the squaring-up beat, and the dots
  // are still swinging round into their new layout while it does.
  check(
    "and waits on the dots settling before it starts",
    Math.abs(afterMove.startsIn - moveShowMs(0)) <= 50,
    `${afterMove.startsIn}ms of ${moveShowMs(0)}ms`,
  );
  // Never their turn, so never a millisecond spent.
  check("and untouched time on it", at(afterMove.remaining, waiterSeat) >= 299_990);

  // A turn spent thinking is a turn paid for.
  await sleep(1500);
  upd = waitFor(opener, "game:update", (u2) => u2.reason === "move");
  check("the waiter places", (await emitAck(waiter, "game:move", { r: 0, c: 0 })).ok);
  u = await upd;
  await boardFree(u);
  check(
    "a turn spent thinking costs time",
    at(must(u.game.clock).remaining, waiterSeat) < 304_000,
    `${at(must(u.game.clock).remaining, waiterSeat)}ms`,
  );

  // A chain takes seconds to cross the board and the board refuses moves for
  // every one of them, so the seat being handed the turn is locked out of it.
  // Their clock has to wait exactly as long as their screen makes them. An
  // opening circle is placed on three, so one tap carries it past four.
  upd = waitFor(opener, "game:update", (u2) => u2.reason === "move");
  check("a tap on a full circle sets a chain off", (await emitAck(opener, "game:move", { r: 2, c: 3 })).ok);
  u = await upd;
  const waves: number = must(u.move).steps.length;
  check("which the board then has to play out", waves >= 1, `${waves} wave(s)`);
  check(
    "the clock is held for as long as showing it takes",
    Math.abs(must(u.game.clock).startsIn - moveShowMs(waves)) <= 50,
    `held ${must(u.game.clock).startsIn}ms for ${moveShowMs(waves)}ms of board`,
  );
  check(
    "and it is the player it was played against who is spared",
    must(u.game.clock).running === waiterSeat,
  );

  // Sit out the chain and then move at once. What comes off should be the
  // moment after the board came free, not the seconds spent watching it.
  const waiterBefore: number = at(must(u.game.clock).remaining, waiterSeat);
  const THINKING_MS = 300;
  await sleep(moveShowMs(waves) + THINKING_MS);
  upd = waitFor(opener, "game:update", (u2) => u2.reason === "move");
  await emitAck(waiter, "game:move", { r: 0, c: 0 });
  u = await upd;
  // The move buys its increment back, so that goes on before the comparison.
  const paid = waiterBefore + 5_000 - at(must(u.game.clock).remaining, waiterSeat);
  check(
    "so watching a chain costs the one watching it nothing",
    paid >= 0 && paid < THINKING_MS + 300,
    `${paid}ms off for ${moveShowMs(waves)}ms of chain and ${THINKING_MS}ms of thinking`,
  );

  // Nobody may move while the game waits on a player who dropped, so nobody's
  // clock may run either — least of all the one whose turn is being held up.
  const onTurn: number = u.game.currentTurn;
  const watcher = onTurn === openerSeat ? opener : waiter;
  const dropperSeat = 1 - onTurn;
  const dropper = must(onTurn === openerSeat ? waiter : opener);
  const pauseP = waitFor(watcher, "game:update", (u2) => u2.reason === "pause");
  dropper.disconnect();
  const pu = await pauseP;
  check("a drop stops the clock dead", must(pu.game.clock).running === null);
  const frozen: number = at(must(pu.game.clock).remaining, onTurn);

  // How long the game is held up for the player who dropped.
  const WAIT_MS = 1200;
  await sleep(WAIT_MS);
  const back = io(URL);
  const resumeP = waitFor(watcher, "game:update", (u2) => u2.reason === "resume");
  const rejoin = await emitAck(back, "room:rejoin", {
    code,
    token: seatToken[dropperSeat],
  });
  check("the dropped player comes back", rejoin.ok);
  // Nothing is being played out on the board they walked back onto, and the ack
  // says so — the same field that would have carried the rest of a cascade.
  check("onto a board nothing is holding", rejoin.heldFor === 0, `${rejoin.heldFor}ms`);
  const ru = await resumeP;
  check("the clock goes back to whoever is on turn", must(ru.game.clock).running === onTurn);
  // Not to the millisecond, which this used to ask for and so failed about one
  // run in three. What goes out on the wire is true as of the moment it is sent,
  // so handing the clock back to the seat on turn and then getting the update
  // out of the door is itself a millisecond or two of real time — and it is
  // right that it comes off. What must not have been charged is the wait, which
  // is a thousand times longer and is what the check is really about.
  const spent = frozen - at(must(ru.game.clock).remaining, onTurn);
  check(
    "and the wait was not charged to them",
    spent >= 0 && spent < 100,
    `${spent}ms of the ${WAIT_MS}ms wait`,
  );

  for (const s of [host, guest, back]) s.disconnect();
}

/**
 * A seat given up is given up. Leaving on your own turn hands it to the next
 * player, and so does dropping out once the room has stopped waiting for you —
 * so a seat that could be walked out of and straight back into would be a way
 * of passing a turn, free and as often as you liked. Coming back from a grace
 * period that simply ran out is a different thing, and still works.
 */
async function freePassChecks() {
  console.log("\n  ..  giving a seat up");
  const joins = [io(URL), io(URL), io(URL), io(URL)];
  const made = await emitAck(at(joins, 0), "room:create", { name: "One" });
  const code: string = made.code;
  const entries = [{ sock: at(joins, 0), playerId: made.playerId, token: made.token }];
  for (let i = 1; i < 4; i++) {
    const ack = await emitAck(at(joins, i), "room:join", { code, name: `P${i + 1}` });
    entries.push({ sock: at(joins, i), playerId: ack.playerId, token: ack.token });
  }

  /**
   * Dealing a board is a room change too, so `game:start` puts a room update out
   * right behind `game:started` — it is what carries the cup the room has just
   * built, and the room going `ingame`. It is already on the wire before any of
   * the waits below are registered, so unless it is taken off first every one of
   * them is handed the deal instead of the arrival it asked for.
   *
   * Waited for on all four sockets because which one drew seat 0 is not known
   * until the game is, and on `status` rather than simply the next update: the
   * room updates from the three joins went out on other sockets' acks, so one of
   * them can still be in flight here. Those all read `lobby` and are skipped,
   * and taking the `ingame` one off takes them off with it, the order they were
   * sent in being the order this socket sees them.
   */
  const dealt = joins.map((s) => waitFor(s, "room:update", (r) => r.status === "ingame"));
  const startedP = waitFor(at(joins, 0), "game:started");
  await emitAck(at(joins, 0), "game:start");
  let game = (await startedP).game;
  // Seats are drawn, so these are indexed by seat and `joins` is not used again
  // except to close the sockets at the end.
  const { socks, tokens } = seating(game, entries);
  await dealt[joins.indexOf(at(socks, 0))];

  /**
   * Everything below is read from this one socket, which is watching rather than
   * playing and so is still here whoever walks out.
   *
   * One socket and not whichever happens to be handy: the room's sockets all get
   * every update, but not at the same instant. A wait that listens on a socket
   * some earlier update has not reached yet is handed that older update instead
   * of the one it asked for — and then the state read back is a move behind, the
   * next seat is asked to play a turn it has already taken, the move is refused
   * as out of turn, and the count quietly comes up short. On one socket the
   * updates arrive in order, and each listener goes on before the move that
   * produces the next one.
   */
  const watch = io(URL);
  // The room tag says how many are watching without a seat, and everybody at
  // the table is told the same number. Nobody is watching yet.
  check("a room nobody is watching says so", made.room.spectators === 0);
  const firstWatcher = waitFor(at(socks, 0), "room:update");
  await emitAck(watch, "room:spectate", { code });
  check("a watcher arriving is announced to the table", (await firstWatcher).spectators === 1);

  const secondWatcher = waitFor(at(socks, 0), "room:update");
  const watch2 = io(URL);
  const seen = await emitAck(watch2, "room:spectate", { code });
  check("and so is the next", (await secondWatcher).spectators === 2);
  check("who is handed the count as it stands", seen.room.spectators === 2);
  // Walking in under the wheel: what is left of it comes with the board, so a
  // watcher's copy is as busy as everybody else's rather than starting free.
  check(
    "and what is left of the draw they walked in on",
    seen.heldFor > 0 && seen.heldFor <= REVEAL_TOTAL_MS,
    `${seen.heldFor}ms`,
  );

  const watcherGone = waitFor(at(socks, 0), "room:update");
  watch2.emit("room:leave");
  check("one leaving takes the count back down", (await watcherGone).spectators === 1);
  watch2.disconnect();

  await drawOver();
  for (let i = 0; i < 4; i++) {
    const seat: number = game.currentTurn;
    const upd = waitFor(watch, "game:update", (u) => u.reason === "move");
    await emitAck(at(socks, seat), "game:move", quietMove(game, seat));
    const done = await upd;
    await boardFree(done);
    game = done.game;
  }
  check(
    "four opening circles are down",
    game.phase === "playing",
    `phase ${game.phase}, seats ${game.players.map((p: any) => p.status).join("/")}, ` +
      `placed ${game.players.filter((p: any) => p.hasPlaced).length}`,
  );

  // --- walking out on your own turn ---
  const leaver: number = game.currentTurn;
  const leftP = waitFor(watch, "game:update", (u) => u.reason === "abandon");
  // A seat emptying is a room change too, so the count rides out beside it —
  // which is the moment to check the one thing it must not do.
  const roomAfterLeave = waitFor(watch, "room:update");
  at(socks, leaver).emit("room:leave");
  game = (await leftP).game;
  check("leaving on your turn hands it straight on", game.currentTurn !== leaver);
  check("and greys the seat", at(game.players, leaver).status === "abandoned");
  check("a greyed-out player is not counted as watching", (await roomAfterLeave).spectators === 1);
  const backA = io(URL);
  const refusedA = await emitAck(backA, "room:rejoin", { code, token: tokens[leaver] });
  check("there is no coming back from it, board unmoved or not", !refusedA.ok, refusedA.error);

  // --- dropping out when the room has already had its one wait for you ---
  let dropper: number = game.currentTurn;
  while (dropper === leaver) {
    const upd = waitFor(watch, "game:update", (u) => u.reason === "move");
    await emitAck(at(socks, game.currentTurn), "game:move", quietMove(game, game.currentTurn));
    const done = await upd;
    await boardFree(done);
    game = done.game;
    dropper = game.currentTurn;
  }

  const pauseP = waitFor(watch, "game:update", (u) => u.reason === "pause");
  at(socks, dropper).disconnect();
  await pauseP;
  const backB = io(URL);
  const first = await emitAck(backB, "room:rejoin", { code, token: tokens[dropper] });
  check(
    "a first drop is waited for, and the turn is still theirs",
    first.ok && must(first.game).currentTurn === dropper,
  );

  // Their one wait is spent, so this time nobody holds the turn for them.
  const goneP = waitFor(watch, "game:update", (u) => u.reason === "abandon");
  backB.disconnect();
  game = (await goneP).game;
  check("a second drop is not waited for", game.currentTurn !== dropper);
  const backC = io(URL);
  const reclaimed = await emitAck(backC, "room:rejoin", { code, token: tokens[dropper] });
  // A drop is an accident however many times it happens, so the chair is still
  // theirs to walk back into — grey, with the turn already handed past it. What
  // they do not get is the board put back the way they left it, which is what
  // would make dropping out a free way of skipping a turn.
  check(
    "a second drop can take the seat back, but stays out of this game",
    reclaimed.ok &&
      reclaimed.restored === false &&
      at(must(reclaimed.game).players, dropper).status === "abandoned" &&
      must(reclaimed.game).currentTurn !== dropper,
    reclaimed.ok
      ? `${at(must(reclaimed.game).players, dropper).status}, restored ${reclaimed.restored}`
      : reclaimed.error,
  );
  check("the game carried on without either of them", game.phase === "playing");

  for (const s of [...joins, watch, backA, backB, backC]) s.disconnect();
}

/**
 * A reconnect grace belongs to the game that opened it. Going back to the lobby
 * must take it with it — a timer left running would hold the next game up for
 * somebody who is not in it, refusing every move with nothing on screen to say
 * why.
 */
async function staleGraceChecks() {
  console.log("\n  ..  a grace period outliving its game");
  // The host has to still be sitting there when the game ends, which means
  // being knocked out of it rather than walking away. That needs somebody else
  // to open, and who opens is drawn — so this deals until the draw suits.
  for (let attempt = 1; ; attempt++) {
    if (attempt > 10) throw new Error("never drew a game the host did not open");
    const host = io(URL);
    const bea = io(URL);
    const cal = io(URL);
    const made = await emitAck(host, "room:create", { name: "Hostile" });
    const code: string = made.code;
    const beaJoin = await emitAck(bea, "room:join", { code, name: "Bea" });
    const calJoin = await emitAck(cal, "room:join", { code, name: "Cal" });
    const entries = [
      { sock: host, playerId: made.playerId, token: made.token },
      { sock: bea, playerId: beaJoin.playerId, token: beaJoin.token },
      { sock: cal, playerId: calJoin.playerId, token: calJoin.token },
    ];

    const startedP = waitFor(host, "game:started");
    await emitAck(host, "game:start");
    let game = (await startedP).game;
    const { socks } = seating(game, entries);
    // The host must be knocked out rather than walk away, so somebody else has
    // to open — which is now a question of where the shuffle put them.
    if (at(game.players, 0).id === made.playerId) {
      for (const s of entries.map((e) => e.sock)) s.disconnect();
      continue; // the host drew the opening seat; deal again
    }
    const hostSeat: number = game.players.findIndex((p: any) => p.id === made.playerId);
    const opener = 0;

    // Openings sit three steps apart, so nobody's circle can be taken on the
    // first tap of the game any more. The host opens in the corner and the
    // opener three steps off it, which is as close as the rules allow and puts
    // the opener's own first blast on (1,1) — the one square that is a step from
    // both circles the host's opening burst leaves behind. Three taps to carry
    // it to four, and that blast takes them both at once. The third player opens
    // in the far corner and is never involved.
    const third = [0, 1, 2].find((s) => s !== hostSeat && s !== opener)!;
    const spot: Record<number, { r: number; c: number }> = {
      [opener]: { r: 2, c: 1 },
      [hostSeat]: { r: 0, c: 0 },
      [third]: { r: 6, c: 6 },
    };
    // Read from the host throughout rather than from whichever socket is not
    // moving. Updates reach the room's sockets at slightly different moments, so
    // rotating the listener can hand a wait the previous move's update and leave
    // the state a move behind; the host is here for all of it and takes them in
    // order. It moves as well, which is no obstacle — a mover is sent the
    // broadcast the same as everybody else.
    // Only now, so that a deal the draw does not suit costs nothing to throw
    // away — the check above runs before anything has been waited for.
    await drawOver();
    for (let i = 0; i < 3; i++) {
      const seat: number = game.currentTurn;
      const upd = waitFor(host, "game:update", (u) => u.reason === "move");
      await emitAck(at(socks, seat), "game:move", must(spot[seat], `a square for seat ${seat}`));
      const done = await upd;
      await boardFree(done);
      game = done.game;
    }
    /**
     * Knocking the host out, now that it takes more than one tap. Every seat
     * plays a scripted line, opening with a tap on its own three-dot circle —
     * which bursts, and for the host leaves circles on (0,1) and (1,0). After
     * that the opener carries (1,1) up to four, the host keeps both of its
     * circles short of bursting again, and the third player pushes dots around
     * its own corner. Four turns each, and the opener's last one takes the
     * host's two remaining circles in a single blast.
     */
    const line: Record<number, { r: number; c: number }[]> = {
      [opener]: [
        { r: 2, c: 1 },
        { r: 1, c: 1 },
        { r: 1, c: 1 },
        { r: 1, c: 1 },
      ],
      [hostSeat]: [
        { r: 0, c: 0 },
        { r: 0, c: 1 },
        { r: 1, c: 0 },
        { r: 0, c: 1 },
      ],
      [third]: [
        { r: 6, c: 6 },
        { r: 5, c: 6 },
        { r: 6, c: 5 },
        { r: 5, c: 6 },
      ],
    };
    const taken: Record<number, number> = { [opener]: 0, [hostSeat]: 0, [third]: 0 };
    // A cap rather than a condition on its own: the line ends the moment the
    // host is out, and a game that has not got there in twelve turns has gone
    // wrong somewhere and should say so rather than run on.
    for (let turn = 0; at(game.players, hostSeat).status === "active" && turn < 12; turn++) {
      const seat: number = game.currentTurn;
      const step = taken[seat] ?? 0;
      taken[seat] = step + 1;
      const square = line[seat]?.[step];
      if (!square) throw new Error(`the scripted line ran out for seat ${seat}`);
      const upd = waitFor(host, "game:update", (u) => u.reason === "move");
      await emitAck(at(socks, seat), "game:move", square);
      const done = await upd;
      await boardFree(done);
      game = done.game;
    }
    if (at(game.players, hostSeat).status !== "eliminated") {
      for (const s of socks) s.disconnect();
      continue;
    }
    check("the host is knocked out but still sitting there", true);

    // The third player's phone sleeps: their 60s grace opens.
    const pauseP = waitFor(host, "game:update", (u) => u.reason === "pause");
    at(socks, third).disconnect();
    await pauseP;
    // The last player standing quits, which leaves the sleeping one the winner.
    const endP = waitFor(host, "game:update", (u) => u.game.phase === "ended");
    at(socks, opener).emit("room:leave");
    game = (await endP).game;
    check("the game ends on somebody still inside their grace period", game.winner === third);

    // The host takes everyone back to the lobby, and the grace goes with it.
    const lobbyP = waitFor(host, "room:update", (v) => v.status === "lobby");
    host.emit("game:playAgain");
    await lobbyP;

    const dee = io(URL);
    const deeJoin = await emitAck(dee, "room:join", { code, name: "Dee" });
    check("a newcomer takes the free seat", deeJoin.ok);
    const nextP = waitFor(dee, "game:started");
    check("and the host starts a fresh game", (await emitAck(host, "game:start")).ok);
    const next = (await nextP).game;
    check("which nobody is waiting on", next.players.length === 2 && next.phase === "placement");

    // A rematch is a fresh draw, so who opens it is a fresh question — asked of
    // the seating rather than assumed to be the host again.
    const { socks: nextSock } = seating(next, [
      { sock: host, playerId: made.playerId, token: made.token },
      { sock: dee, playerId: deeJoin.playerId, token: deeJoin.token },
    ]);
    const mover = at(nextSock, 0);
    // A fresh game opens on a fresh draw, which nothing may be played over.
    await drawOver();
    const played = await emitAck(mover, "game:move", { r: 2, c: 3 });
    check("and which can actually be played", played.ok, played.error ?? "");

    for (const s of [...socks, dee]) s.disconnect();
    return;
  }
}

/**
 * The host calling a game off. The window is exactly the placement phase: while
 * the openings are still going down nobody has played a real move, so there is
 * nothing to wipe — the moment the last one lands the board is a game in
 * progress and the door shuts. That boundary is the whole feature, so it is
 * tested from both sides.
 */
async function abortChecks() {
  console.log("\n  ..  the host calling a game off");

  // First room: who may abort, and until when.
  const host = io(URL);
  const bea = io(URL);
  const made = await emitAck(host, "room:create", { name: "Abel" });
  const code: string = made.code;
  const beaJoin = await emitAck(bea, "room:join", { code, name: "Bea" });

  const startedP = waitFor(host, "game:started");
  await emitAck(host, "game:start");
  let game = (await startedP).game;

  // It is the host's game to call off and nobody else's, and a refusal must
  // leave the game exactly where it was rather than half torn down.
  const notHost = await emitAck(bea, "game:abort");
  check("a player cannot abort the game", !notHost.ok, notHost.error ?? "");
  check(
    "and the game they could not stop is still running",
    (await emitAck(bea, "room:lookup", { code })).status === "ingame",
  );

  const { socks } = seating(game, [
    { sock: host, playerId: made.playerId, token: made.token },
    { sock: bea, playerId: beaJoin.playerId, token: beaJoin.token },
  ]);

  // Nothing may be played over the draw, so the openings wait it out.
  await drawOver();
  for (let i = 0; i < 2; i++) {
    const seat: number = game.currentTurn;
    const upd = waitFor(host, "game:update", (u) => u.reason === "move");
    await emitAck(at(socks, seat), "game:move", quietMove(game, seat));
    const done = await upd;
    await boardFree(done);
    game = done.game;
  }
  check("every seat has placed", game.phase === "playing");
  const late = await emitAck(host, "game:abort");
  check("the host cannot abort once the last opening is down", !late.ok, late.error ?? "");
  check("and the game goes on", (await emitAck(bea, "room:lookup", { code })).status === "ingame");

  host.disconnect();
  bea.disconnect();

  // Second room: the abort itself, with somebody away when it happens and
  // somebody watching. Away first, so the room is held up for them — which the
  // screen covers the button with, and the server does not.
  const boss = io(URL);
  const cid = io(URL);
  const dee = io(URL);
  const made2 = await emitAck(boss, "room:create", { name: "Boss" });
  const code2: string = made2.code;
  const cidJoin = await emitAck(cid, "room:join", { code: code2, name: "Cid" });
  const deeJoin = await emitAck(dee, "room:join", { code: code2, name: "Dee" });

  const started2 = waitFor(boss, "game:started");
  await emitAck(boss, "game:start");
  await started2;

  const watcher = io(URL);
  check("somebody is watching", (await emitAck(watcher, "room:spectate", { code: code2 })).ok);

  const pausedP = waitFor(boss, "game:update", (u) => u.reason === "pause");
  dee.disconnect();
  await pausedP;

  let bossToldOwnAbort = false;
  boss.on("room:aborted", () => {
    bossToldOwnAbort = true;
  });
  const cidTold = waitFor(cid, "room:aborted");
  const watcherTold = waitFor(watcher, "room:aborted");
  const cidLobby = waitFor(cid, "room:update", (v) => v.status === "lobby");
  const aborted = await emitAck(boss, "game:abort");
  check("the host aborts a game still being placed", aborted.ok, aborted.error ?? "");
  await cidTold;
  check("the other player is told why their board vanished", true);
  await watcherTold;
  check("and so is the watcher, whose board vanished for the same reason", true);
  const lobby = await cidLobby;
  check("everybody lands back in the lobby", lobby.status === "lobby");
  // A seat kept for somebody who is not there would be dealt into the next
  // game as a phantom, and a phantom in seat 0 is a board nothing can free.
  check(
    "and the seat nobody was sitting in is gone",
    lobby.players.length === 2 && !lobby.players.some((p: any) => p.id === deeJoin.playerId),
  );
  await sleep(100);
  check("the host is not told what they just did", !bossToldOwnAbort);

  // The grace period went with the game it belonged to, so the next one is not
  // born already held up for a player who is not even in it.
  const nextP = waitFor(cid, "game:started");
  const restart = await emitAck(boss, "game:start");
  check("a fresh game starts straight away", restart.ok, restart.error ?? "");
  const next = (await nextP).game;
  check("dealt only to the players still there", next.players.length === 2);
  const { socks: nextSocks } = seating(next, [
    { sock: boss, playerId: made2.playerId, token: made2.token },
    { sock: cid, playerId: cidJoin.playerId, token: cidJoin.token },
  ]);
  await drawOver();
  const played = await emitAck(at(nextSocks, 0), "game:move", quietMove(next, 0));
  check("and it is a game that can actually be played", played.ok, played.error ?? "");

  for (const s of [boss, cid, dee, watcher]) s.disconnect();
}

/**
 * The host removing somebody mid-game, and it staying done.
 *
 * The in-game kick only reaches a player already inside their reconnect grace
 * period, and it shares `resolveAbandon` with that grace simply running out —
 * but the two must not end the same way. A grace period that expires is nobody
 * deciding anything, so the seat is not forfeited; a kick is the host deciding,
 * and a seat that could be kicked out of and walked back into is not a kick at
 * all. It is also the only removal with no second chance behind it: resolving
 * the abandon takes the target out of `room.disconnects`, which is the very
 * thing the in-game branch tests, so a kick that does not stick cannot be
 * repeated either.
 */
async function kickChecks() {
  console.log("\n  ..  the host removing somebody");

  const host = io(URL);
  const bea = io(URL);
  const cal = io(URL);
  const made = await emitAck(host, "room:create", { name: "Boot" });
  const code: string = made.code;
  const beaJoin = await emitAck(bea, "room:join", { code, name: "Bea" });
  await emitAck(cal, "room:join", { code, name: "Cal" });

  const startedP = waitFor(host, "game:started");
  await emitAck(host, "game:start");
  const game = (await startedP).game;
  const beaSeat: number = game.players.findIndex((p: any) => p.id === beaJoin.playerId);
  await drawOver();

  // Bea drops. Her first of the game, so the room holds everything for her.
  const pausedP = waitFor(host, "game:update", (u) => u.reason === "pause");
  bea.disconnect();
  const paused = await pausedP;
  check("a player drops and the room waits for them", paused.pauses.length === 1);

  // The host does not want to wait out the minute.
  const kickedP = waitFor(host, "game:update", (u) => u.reason === "abandon");
  host.emit("room:kick", { playerId: beaJoin.playerId });
  const kicked = await kickedP;
  check(
    "the host kicks them out of the game",
    at(kicked.game.players, beaSeat).status === "abandoned",
    at(kicked.game.players, beaSeat).status,
  );
  check("and nobody is being waited for any more", kicked.pauses.length === 0);

  // Back well inside the minute she would have had. Nothing has moved, so the
  // board is exactly as she left it — the forfeit is the only thing standing
  // between her and her old chair.
  const bea2 = io(URL);
  const back = await emitAck(bea2, "room:rejoin", { code, token: beaJoin.token });
  check("a kicked player cannot take their seat back", !back.ok, back.error ?? "rejoin succeeded");

  const watcher = io(URL);
  const view = await emitAck(watcher, "room:spectate", { code });
  check(
    "and the table still shows them out of the game",
    at(view.game.players, beaSeat).status === "abandoned",
    at(view.game.players, beaSeat).status,
  );

  for (const s of [host, cal, bea2, watcher]) s.disconnect();
}

/**
 * Three players, one of whom drops the way a phone drops — once, then again
 * with no wait left — and comes back to a board that has moved on without them.
 *
 * Shared by the cup and the single game below, which differ only in what the
 * room does once the round is over. It asserts nothing itself: what the return
 * has to mean is the thing each caller is here to check, and a helper printing
 * the same lines twice would say it twice and prove it once.
 *
 * Everything is read from the host socket. It is in the room for all of it and
 * is never the one dropping, so the updates reach it in the order they were
 * sent; a wait rotated between sockets can be handed an earlier update and
 * leave the state a move behind.
 */
async function movedOnRound(rounds: number | null, names: [string, string, string]) {
  const host = io(URL);
  const out = io(URL);
  const rest = io(URL);
  const made = await emitAck(host, "room:create", { name: names[0] });
  const code: string = made.code;
  const outJoin = await emitAck(out, "room:join", { code, name: names[1] });
  const restJoin = await emitAck(rest, "room:join", { code, name: names[2] });
  const entries = [
    { sock: host, playerId: made.playerId, token: made.token },
    { sock: out, playerId: outJoin.playerId, token: outJoin.token },
    { sock: rest, playerId: restJoin.playerId, token: restJoin.token },
  ];
  if (rounds !== null) {
    const cup = await emitAck(host, "room:tournament", { rounds });
    if (!cup.ok) throw new Error(`could not set a ${rounds}-round cup: ${cup.error}`);
  }

  const startedP = waitFor(host, "game:started");
  await emitAck(host, "game:start");
  let game = (await startedP).game;
  const { socks, tokens } = seating(game, entries);
  const seatOf = (id: string) => game.players.findIndex((p: any) => p.id === id);
  const hostSeat = seatOf(made.playerId);
  const outSeat = seatOf(outJoin.playerId);
  const restSeat = seatOf(restJoin.playerId);
  await drawOver();

  const playOne = async () => {
    const seat: number = game.currentTurn;
    const upd = waitFor(host, "game:update", (u) => u.reason === "move");
    await emitAck(at(socks, seat), "game:move", quietMove(game, seat));
    const done = await upd;
    await boardFree(done);
    game = done.game;
  };

  // A drop only costs a seat once the turn has come round to it, so the game is
  // walked up to theirs first.
  while (game.currentTurn !== outSeat) await playOne();

  // The first drop is waited for by the whole room, and they come back to it.
  const pausedP = waitFor(host, "game:update", (u) => u.reason === "pause");
  at(socks, outSeat).disconnect();
  await pausedP;
  const briefly = io(URL);
  const held = await emitAck(briefly, "room:rejoin", { code, token: tokens[outSeat] });
  if (!held.ok) throw new Error(`a first drop was not waited for: ${held.error}`);

  // Their one wait is spent, so the second is not: the table steps past the
  // seat and greys it.
  const goneP = waitFor(host, "game:update", (u) => u.reason === "abandon");
  briefly.disconnect();
  game = (await goneP).game;
  if (at(game.players, outSeat).status !== "abandoned") {
    throw new Error(`a second drop left the seat ${at(game.players, outSeat).status}`);
  }
  // And the board moves on without them, which is the thing that used to make
  // the seat unreclaimable for the rest of the game.
  await playOne();

  const back = io(URL);
  const ret = await emitAck(back, "room:rejoin", { code, token: tokens[outSeat] });

  return {
    code,
    host,
    hostId: made.playerId,
    hostSeat,
    outId: outJoin.playerId,
    outSeat,
    restSeat,
    socks,
    back,
    ret,
    game,
    all: [host, out, rest, briefly, back],
  };
}

/**
 * Coming back mid-round to a cup, and being dealt into the next one.
 *
 * The seat is the whole point: `nextRound` strikes an entrant whose chair has
 * nobody on the end of it, so a player turned away from a round they were
 * already out of lost the rest of the cup for closing a tab. Letting them back
 * into the chair — grey, out of this round, and playing the next — is what
 * keeps a dropped connection a dropped connection rather than an exit.
 */
async function cupReturnChecks() {
  console.log("\n  ..  coming back to a cup round that moved on");
  const r = await movedOnRound(3, ["Hana", "Gus", "Ida"]);

  check("a player the round moved on without is let back into their seat", r.ret.ok, r.ret.error ?? "");
  check(
    "in their own chair, still out of the round",
    r.ret.ok && r.ret.restored === false && at(must(r.ret.game).players, r.outSeat).status !== "active",
    r.ret.ok ? `${at(must(r.ret.game).players, r.outSeat).status}, restored ${r.ret.restored}` : "",
  );
  check(
    "and the table is told they are connected again",
    r.ret.ok && r.ret.room.players.find((p: any) => p.id === r.outId)?.connected === true,
  );

  // The round ends: Ida walks out, leaving the host the last one standing.
  const endP = waitFor(r.host, "game:update", (u) => u.game.phase === "ended");
  at(r.socks, r.restSeat).emit("room:leave");
  const ended = (await endP).game;
  check("the round is decided without them", ended.winner === r.hostSeat, `winner ${ended.winner}`);

  // The host skips the leaderboard, which is the deadline this return had to
  // beat.
  const dealtP = waitFor(r.back, "game:started");
  const tableP = waitFor(r.host, "room:update", (v) => v.tournament?.round === 2);
  const skipped = await emitAck(r.host, "game:nextRound");
  check("the host deals the next round", skipped.ok, skipped.error ?? "");
  const next = (await dealtP).game;
  check(
    "and the player who came back is dealt into it",
    next.players.some((p: any) => p.id === r.outId),
    next.players.map((p: any) => p.name).join(", "),
  );
  const table = await tableP;
  const row = must(table.tournament).standings.find((s: any) => s.playerIds.includes(r.outId));
  check("the cup never struck them out", row !== undefined && row.gone === false);
  // The one who chose to go is a different matter, and still gone for good.
  const walker = must(table.tournament).standings.find((s: any) => !s.playerIds.includes(r.outId) && s.gone);
  check("unlike the one who walked out", walker !== undefined);

  for (const s of r.all) s.disconnect();
}

/**
 * The same return in a single game, which has no next round to be dealt into —
 * only the lobby everybody goes back to, and they go back to it with the room
 * rather than being dropped from it.
 */
async function singleGameReturnChecks() {
  console.log("\n  ..  the same return in a single game");
  const r = await movedOnRound(null, ["Jo", "Kit", "Lev"]);

  check("a single game lets them back in too", r.ret.ok, r.ret.error ?? "");
  check(
    "out of the game, in their own chair",
    r.ret.ok && r.ret.restored === false && at(must(r.ret.game).players, r.outSeat).status !== "active",
    r.ret.ok ? `${at(must(r.ret.game).players, r.outSeat).status}, restored ${r.ret.restored}` : "",
  );

  const endP = waitFor(r.host, "game:update", (u) => u.game.phase === "ended");
  at(r.socks, r.restSeat).emit("room:leave");
  await endP;

  const lobbyP = waitFor(r.back, "room:update", (v) => v.status === "lobby");
  r.host.emit("game:playAgain");
  const lobby = await lobbyP;
  check(
    "and they go back to the lobby with everybody else",
    lobby.players.some((p: any) => p.id === r.outId),
    lobby.players.map((p: any) => p.name).join(", "),
  );

  for (const s of r.all) s.disconnect();
}

/**
 * What the server says when the port it wants is taken.
 *
 * Not a socket check — it never gets as far as a socket. `listenWithFallback`
 * announces each busy port through `onFallback`, and `server/index.ts` turns
 * that into "trying the next one". Announcing a next attempt that is not going
 * to happen contradicts the error thrown a line later and sends whoever is
 * reading a failed deploy's logs looking for a server on a port nothing ever
 * bound to.
 */
async function portChecks() {
  console.log("\n  ..  the port a server asks for being taken");

  // Sit on a port, so every bind below has to fail on it.
  const squatter = createServer();
  const busy = 3987;
  await new Promise<void>((resolve) => squatter.listen(busy, resolve));

  // Asked for by name, as the Dockerfile asks: no next port to try, so nothing
  // to announce.
  const pinned: number[] = [];
  const explicit = createServer();
  let refused = "";
  try {
    await listenWithFallback(explicit, {
      preferred: busy,
      allowFallback: false,
      onFallback: (p) => pinned.push(p),
    });
  } catch (err) {
    refused = (err as Error).message;
  }
  check("a busy port that was asked for by name is a hard failure", refused.includes("no fallback"));
  check(
    "and nothing claims a next port is being tried",
    pinned.length === 0,
    pinned.length ? `announced ${pinned.join(", ")}` : "",
  );

  // The same machinery when it really will move on: the announcement is the
  // whole point there, and must survive. Counted separately, so this says
  // something on its own rather than about what the block above left behind.
  const walked: number[] = [];
  const walking = createServer();
  const bound = await listenWithFallback(walking, {
    preferred: busy,
    allowFallback: true,
    attempts: 3,
    onFallback: (p) => walked.push(p),
  });
  check("with fallback allowed it moves to the next port", bound === busy + 1, String(bound));
  check(
    "and says so, once, for the port it gave up on",
    walked.length === 1 && walked[0] === busy,
    walked.join(", "),
  );

  await new Promise((r) => walking.close(r));
  await new Promise((r) => squatter.close(r));
}

main().catch((err) => {
  console.error("E2E ERROR:", err.message);
  process.exit(1);
});
