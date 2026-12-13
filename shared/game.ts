import type {
  Callout,
  Cell,
  CellUpdate,
  ExplodedCell,
  ExplosionStep,
  GamePlayer,
  GameState,
  GameTeam,
  Phase,
} from "./types";
import { DEFAULT_SHAPE_ID, isPlayable, mapShapeById, playableMask } from "./mapShapes";
import { POWER_UP_WEIGHT_TOTAL, type PowerUpKind, drawPowerUp } from "./powerups";
import { at, cellAt } from "./at";

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;

/**
 * The board widths, smallest first. Capped at eleven and never widened for a
 * shape: a cell is `(board - gaps) / size` and the gap bottoms out at 3px, so a
 * fifteen-wide board on a phone gives roughly twenty-pixel squares carrying up
 * to four dots each — well under what the dot layout and a fingertip need.
 */
const SIZE_LADDER = [5, 7, 9, 11];

/**
 * How wide a board this many players get on this shape.
 *
 * Player count picks the rung, exactly as it always has. The shape then adjusts
 * it, because a mask can take most of the board away: a diamond dealt on the
 * square board's nine would have 41 playable squares against 81 — a much
 * smaller, more cramped game — so it climbs a rung. Every shape is then held to
 * its own `minSize`, below which its silhouette stops reading as itself.
 *
 * The shape argument is optional and defaults to Square so that every call site
 * written before there were shapes still gets the answer it always got.
 */
export function gridSizeFor(playerCount: number, shapeId: string = DEFAULT_SHAPE_ID): number {
  let rung = 3;
  if (playerCount <= 2) rung = 0;
  else if (playerCount <= 4) rung = 1;
  else if (playerCount <= 6) rung = 2;
  // The diamond keeps only half the squares of the board it sits on, so it is
  // dealt the next board up throughout — clamped, since there is no board above
  // eleven.
  if (shapeId === "diamond") rung = Math.min(rung + 1, SIZE_LADDER.length - 1);
  const shape = mapShapeById(shapeId);
  return Math.max(at(SIZE_LADDER, rung), shape?.minSize ?? at(SIZE_LADDER, 0));
}

/**
 * Everything about a board beyond who is sitting at it. One options object with
 * every field optional rather than a growing tail of positional parameters, so
 * a caller only names the settings it has an opinion about.
 */
export interface CreateGameOptions {
  /** Which silhouette to cut the board into; see `shared/mapShapes`. */
  shapeId?: string;
  /** Whether power-up drops land on this board; see `shared/powerups`. */
  chaos?: boolean;
  /**
   * The sides, as groups of indices into `players`: the groups in turn order,
   * each group in the order its members take the team's turns. Absent is
   * free-for-all — one team per player, in seat order — which is what makes a
   * team index and a seat index the same number there.
   */
  teams?: number[][];
  /** Whether the room is playing in teams. Wording only; see `GameState.teamMode`. */
  teamMode?: boolean;
}

/**
 * Seats are taken in the order given, and seat 0 opens. Nothing is drawn here:
 * the order arrives already shuffled, so this stays a pure function of its
 * input and a test can build a game whose seating it knows.
 */
export function createGame(
  players: { id: string; name: string; color: number }[],
  opts: CreateGameOptions = {},
): GameState {
  // An id nobody recognises falls back to the square board rather than throwing:
  // the room has already agreed to start, and a board is a better answer than a
  // dead lobby.
  const shapeId = mapShapeById(opts.shapeId)?.id ?? DEFAULT_SHAPE_ID;
  const groups = opts.teams ?? players.map((_, i) => [i]);
  // Every team places as many openings as the biggest one has members, so the
  // board is sized for the openings actually going down. That is the player
  // count in free-for-all and with even teams; a 2v1 places four.
  const largest = Math.max(1, ...groups.map((g) => g.length));
  const size = gridSizeFor(groups.length * largest, shapeId);
  const teamOfSeat = new Array<number>(players.length).fill(0);
  groups.forEach((g, t) => g.forEach((seat) => (teamOfSeat[seat] = t)));
  // Seat 0 opens in free-for-all; in teams the first team's first member does.
  const opener = groups[0]?.[0] ?? 0;
  return {
    size,
    shapeId,
    grid: Array.from({ length: size }, () =>
      Array.from({ length: size }, (): Cell => ({ owner: null, dots: 0 })),
    ),
    // Colours come from the lobby and are fixed for the game: shuffling seats
    // must not shuffle who is which colour.
    players: players.map((p, i): GamePlayer => ({
      id: p.id,
      name: p.name,
      status: "active",
      hasPlaced: false,
      hasMoved: false,
      color: p.color,
      team: at(teamOfSeat, i),
    })),
    // A team's colour is its members' colour — they all picked it to be on it.
    // The first team has already taken its first turn, so its rotation starts
    // one member along.
    teams: groups.map((members, t): GameTeam => ({
      color: players[at(members, 0)]?.color ?? 0,
      members: [...members],
      next: t === 0 ? 1 % Math.max(1, members.length) : 0,
      placed: 0,
      status: "active",
    })),
    teamMode: opts.teamMode ?? false,
    // The first team's first member opens. The order itself is the draw, so the
    // chips row reads left to right as the order of play — first name first.
    currentTurn: opener,
    phase: "placement",
    winner: null,
    // Untimed unless the room hands it a clock: the game rules know nothing
    // about time, they only carry it from seat to seat.
    clock: null,
    // Off unless the room asked for it, and carrying no schedule yet: the first
    // lap is drawn when the openings are done and the playing phase begins.
    // Nothing drops during placement — a prize on the board then would turn the
    // opening into a race for it and hand seat 0 first pick.
    chaos: opts.chaos ? { nextDropIn: 0 } : null,
    lastMove: null,
    // Nobody has gone out yet, so there is no finishing order to speak of.
    knockouts: [],
  };
}

/** Mutation-safe phase check (TS can't see that helper calls may end the game). */
export function isEnded(state: GameState): boolean {
  return state.phase === "ended";
}

/**
 * The team a seat plays for, or -1 for no seat at all. In free-for-all this is
 * the seat itself.
 */
export function teamOf(state: GameState, seat: number): number {
  return state.players[seat]?.team ?? -1;
}

/**
 * How many openings every team places: the size of the biggest team. One in
 * free-for-all and with even teams; in a 2v1 the solo player places twice, so
 * neither side starts with more circles than the other.
 *
 * A room only ever starts even teams (see `game:start`). An uneven split still
 * reaches here from a cup, when somebody leaves between rounds — and that one
 * always fits, since it asks for no more openings than the board it came from.
 */
export function maxTeamSize(state: GameState): number {
  return Math.max(1, ...state.teams.map((t) => t.members.length));
}

/**
 * Hand the team its turn: the next member in its rotation who is still in,
 * skipping anybody who is not. False, and nothing changed, if nobody is.
 */
function takeTurn(state: GameState, t: number): boolean {
  const team = at(state.teams, t);
  const n = team.members.length;
  for (let i = 0; i < n; i++) {
    const slot = (team.next + i) % n;
    const seat = at(team.members, slot);
    if (state.players[seat]?.status === "active") {
      state.currentTurn = seat;
      team.next = (slot + 1) % n;
      return true;
    }
  }
  return false;
}

/**
 * The phase this seat's next turn falls in — the turn on now, if it is theirs.
 * The game's phase, except for somebody whose team has used up its openings
 * (or will have by the time their turn comes round) while others are still
 * opening: their next turn is the first of the game proper.
 */
export function nextTurnPhase(state: GameState, seat: number): Phase {
  if (state.phase !== "placement" || seat === state.currentTurn) return state.phase;
  const t = teamOf(state, seat);
  const team = state.teams[t];
  if (!team) return state.phase;
  // Openings this team still has to put down after whatever is on now.
  let left = maxTeamSize(state) - team.placed;
  if (teamOf(state, state.currentTurn) === t) left -= 1;
  // Walk the rotation from whoever plays the team's next turn, counting the
  // turns until this seat's.
  const n = team.members.length;
  let k = 0;
  for (let i = 0; i < n; i++) {
    const m = at(team.members, (team.next + i) % n);
    if (state.players[m]?.status !== "active") continue;
    if (m === seat) return k < left ? "placement" : "playing";
    k++;
  }
  return "playing";
}

/**
 * A move played, with everything the board needs to show it, or refused with
 * the reason. Each side spells out the other's fields as absent, so a caller
 * that only wants the steps can read them without narrowing first.
 */
export type MoveOutcome =
  | {
      ok: true;
      error?: undefined;
      tap: CellUpdate;
      steps: ExplosionStep[];
      callouts: Callout[];
      /** Chaos mode: the drop that landed at the end of this move, if one did. */
      drop?: CellUpdate;
    }
  | {
      ok: false;
      error: string;
      tap?: undefined;
      steps?: undefined;
      callouts?: undefined;
      drop?: undefined;
    };

/**
 * Everything a move needs that is not the board.
 *
 * Randomness is injected, never taken: `createGame` takes its seat order
 * already shuffled precisely so it stays a pure function of its input, and
 * chaos mode follows the same rule — a test stubs `rand` and knows the answer.
 */
export interface MoveDeps {
  /** Uniform integer in [0, n). Supplied by the room from node:crypto. */
  rand: (n: number) => number;
  /** Dev overrides, threaded in from the server's env. Absent in production. */
  chaos?: { every: number | null; force: PowerUpKind | null };
}

const DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;

/** Shockwave's geometry, and the only place the game reads a diagonal. */
const DIAGONALS = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
] as const;

/**
 * How far apart two opening circles must be, counted in steps along the grid.
 *
 * An opening is three dots, so its owner's next turn bursts it into the four
 * squares around it. Two openings one step apart therefore hand the board to
 * whoever taps first; two openings two steps apart do not reach each other, but
 * they share a neighbour, and the second of the two to burst simply takes it
 * from the first. Three steps is the first spacing where the two bursts have no
 * square in common — and once nothing can arrive early, every opening burst
 * lands on squares that are still empty, so no chain runs off an opening at all.
 */
export const PLACEMENT_GAP = 3;

/**
 * Floors under the comeback callout, so that "half the leader's circles" means
 * something. A ratio alone is satisfied by one circle against two, which is an
 * opening nibble rather than a comeback. Measured over 4000 random two-player
 * games these left reachability alone — 96% of games still contain a
 * qualifying move — while moving the earliest one from turn 9 to turn 11.
 */
const COMEBACK_LEADER_FLOOR = 6;
const COMEBACK_GAIN_FLOOR = 2;

/**
 * The dead centre of the board, which no opening may be placed on.
 *
 * The burst threshold is a flat four dots wherever a circle sits, but a circle
 * only throws a dot at each neighbour it actually has — so a corner circle
 * drops two of its four dots off the board every time it goes off, an edge
 * circle one, and only a circle with all four neighbours loses nothing.
 * Distance from the rim is a permanent tax, not an opening-round detail.
 *
 * On the 5x5 board two players get, the middle is the only square whose diamond
 * reaches every four-neighbour square there is: with it open, seat 0 takes it
 * and no square anywhere on the board is left that gives seat 1 four
 * neighbours. Shutting it drops the gap from one neighbour and five squares of
 * room to zero and one, and hands seat 1 a real reply.
 *
 * It does not keep the middle contested — twelve of seat 0's remaining openings
 * still seal it inside their own diamond. The point is only that seat 0 can no
 * longer hold the uniquely best square.
 *
 * Applied at every board size rather than gated to 5x5. Above 5x5 it costs
 * nothing — every seat already secures a four-neighbour square either way, and
 * maximum packing is untouched — and one rule that always holds is easier to
 * state on the how-to-play card than one that depends on how many people are in
 * the room.
 */
export function isMiddle(size: number, r: number, c: number): boolean {
  const mid = (size - 1) / 2;
  return r === mid && c === mid;
}

/**
 * Is this square closed to an opening? Either it is inside another circle's
 * diamond — everything within `PLACEMENT_GAP - 1` steps, which is a diamond
 * rather than a block: the corner of a square zone is two steps away and two
 * steps is already far enough — or it is the middle, which is shut outright;
 * see `isMiddle`.
 *
 * Beyond the middle it reads occupancy and nothing else. A greyed circle left
 * behind by somebody who walked out is still a square that can be taken off
 * them, so it closes its diamond exactly as a live one does.
 *
 * The scan takes in `(r, c)` itself, so an occupied square is blocked as well as
 * a closed empty one. Callers test emptiness first where the difference matters.
 *
 * The middle test rides on this same call so that the board dims the square for
 * free — `Board.tsx` builds its blocked set from here — and that is sound only
 * because this is consulted during placement and nowhere else. It must never
 * become the thing that reports on an occupied middle once the phase is over.
 */
export function placementBlocked(state: GameState, r: number, c: number): boolean {
  // Before the middle test, and before anything reads the grid: a hole is not a
  // square that happens to be closed, it is not a square at all. `Board.tsx`
  // builds its dimmed set from here, but it draws no cell for a hole, so this
  // is only ever about refusing a move.
  if (!isPlayable(state.shapeId, state.size, r, c)) return true;
  if (isMiddle(state.size, r, c)) return true;
  const reach = PLACEMENT_GAP - 1;
  for (let dr = -reach; dr <= reach; dr++) {
    const room = reach - Math.abs(dr);
    // Guarded a row at a time rather than read straight through with `?.`: off
    // the board gives `undefined`, which is not `null`, and a square that does
    // not exist would read as one that is taken — closing every corner of the
    // board to an opening.
    const row = state.grid[r + dr];
    if (!row) continue;
    for (let dc = -room; dc <= room; dc++) {
      const cell = row[c + dc];
      if (cell && cell.owner !== null) return true;
    }
  }
  return false;
}

// Safety net far above any realistic chain length; theory says chains always
// terminate (dots drain off the board edges) but a bug shouldn't hang the server.
const MAX_CHAIN = 20000;

/**
 * A ceiling on how many times over one circle may burst. Multiple bursts feed
 * each other, so the count compounds from wave to wave — a fuzz over four
 * thousand games peaked near 6e8. That is harmless in itself, but left
 * unbounded it would eventually pass the point where whole numbers stop being
 * exact. This is a guard rail rather than a rule: reaching it means the board
 * is long since saturated and the chain is about to end anyway.
 */
const MAX_TIMES = 2 ** 40;

const key = (r: number, c: number) => `${r},${c}`;

/** The first wave a circle goes off more than once in, or -1 for none. */
export function firstDoubleWave(steps: ExplosionStep[]): number {
  return steps.findIndex((s) => s.exploded.some((e) => e.times >= 2));
}

export function applyMove(
  state: GameState,
  playerIndex: number,
  r: number,
  c: number,
  deps?: MoveDeps,
): MoveOutcome {
  if (state.phase === "ended") return { ok: false, error: "The game is over" };
  if (playerIndex !== state.currentTurn) return { ok: false, error: "Not your turn" };
  const player = state.players[playerIndex];
  if (player?.status !== "active") return { ok: false, error: "You are not in the game" };
  if (r < 0 || c < 0 || r >= state.size || c >= state.size) {
    return { ok: false, error: "Out of bounds" };
  }
  // On the grid but off the map. Worded like the middle's own refusal rather
  // than the proximity one: a hole is not close to anything, it is simply not
  // part of this board.
  if (!isPlayable(state.shapeId, state.size, r, c)) {
    return { ok: false, error: "That square is not part of this map" };
  }
  const cell = cellAt(state.grid, r, c);

  if (state.phase === "placement") {
    if (cell.owner !== null) return { ok: false, error: "Pick an empty square" };
    // Split from the proximity refusal below: "too close to another player" is
    // untrue and confusing on an empty board, which is exactly where the middle
    // is most often reached for.
    if (isMiddle(state.size, r, c)) {
      return { ok: false, error: "The middle square is closed" };
    }
    if (placementBlocked(state, r, c)) {
      return { ok: false, error: "Too close to another player" };
    }
    cell.owner = player.team;
    cell.dots = 3;
    player.hasPlaced = true;
    at(state.teams, player.team).placed += 1;
    const tap: CellUpdate = { r, c, dots: 3, owner: player.team };
    state.lastMove = { r, c, seat: playerIndex };
    advancePlacement(state, deps);
    return { ok: true, tap, steps: [], callouts: [] };
  }

  // The team's, not the seat's: on your turn any circle of your colour is yours
  // to play, including one your partner put down or took.
  const team = player.team;
  if (cell.owner !== team) {
    return {
      ok: false,
      error: state.teamMode ? "Tap one of your team's circles" : "Tap one of your own circles",
    };
  }

  // Read before anything moves. The chain rewrites ownership across the board
  // and `updateEliminations` rewrites statuses, so every one of these is a
  // different answer a few lines down. All by team: it is sides that are ahead
  // or behind, not seats.
  const countsBefore = cellCounts(state);
  const activeBefore = state.teams.map((_, i) => i).filter((i) => at(state.teams, i).status === "active");
  const everyoneMoved = activeBefore.every((t) =>
    at(state.teams, t).members.some((m) => at(state.players, m).hasMoved),
  );

  cell.dots += 1;
  const tap: CellUpdate = { r, c, dots: cell.dots, owner: team };
  // Where they tapped, not what it did. A chain can travel right across the
  // board, and the square it started from is the one that gets lost.
  state.lastMove = { r, c, seat: playerIndex };
  player.hasMoved = true;
  const steps: ExplosionStep[] = [];
  if (cell.dots >= 4) explodeChain(state, r, c, team, playerIndex, steps, deps);
  updateEliminations(state);

  const callouts: Callout[] = [];
  const double = firstDoubleWave(steps);

  // Every wave from the one the doubled circle actually fires in to the end of
  // the chain — but only when that run is long enough to read as a run.
  //
  // Waves only, in both the measuring and the marking. A power-up firing is a
  // beat of its own and no part of the chain's rhythm, so counting effect beats
  // toward the run would lengthen it for free and dropping a BANG on one would
  // name something that never went off.
  const run = double < 0 ? 0 : steps.slice(double).filter((s) => !s.effect).length;
  if (double >= 0 && run >= 3) {
    for (let i = double; i < steps.length; i++) {
      if (!at(steps, i).effect) callouts.push({ seat: playerIndex, kind: "bang", step: i });
    }
  }

  // The power-up's name rises off the collector's chip at the beat it fires on.
  // The collector is always the mover, so this is the same seat every other
  // kind already belongs to — six new words and nothing new on the wire.
  steps.forEach((step, i) => {
    if (step.effect) callouts.push({ seat: playerIndex, kind: step.effect.kind, step: i });
  });

  // Was the mover's side properly behind, and did this actually take something
  // back?
  const mine = at(countsBefore, team);
  const activeCounts = activeBefore.map((i) => at(countsBefore, i));
  const leader = Math.max(...activeCounts);
  const countsAfter = cellCounts(state);
  const takenBack =
    countsBefore.reduce((sum, n, i) => (i === team ? sum : sum + n), 0) -
    countsAfter.reduce((sum, n, i) => (i === team ? sum : sum + n), 0);
  const letBackIn =
    everyoneMoved &&
    steps.length >= 1 &&
    mine === Math.min(...activeCounts) &&
    mine * 2 <= leader &&
    leader >= COMEBACK_LEADER_FLOOR &&
    takenBack >= COMEBACK_GAIN_FLOOR;

  if (letBackIn) {
    callouts.push({ seat: playerIndex, kind: "let-back-in", step: null });
  } else if (double >= 0 && !isEnded(state)) {
    // Second to the comeback, never alongside it: one says they failed and the
    // other says they are back, and both at once reads as neither.
    callouts.push({ seat: playerIndex, kind: "not-enough", step: null });
  }

  // The lap runs down at the end of a move, whatever the move did. Skipped once
  // the game is over: a board nobody will ever play on again wants no prizes on
  // it, and the result overlay is what is on screen.
  let drop: CellUpdate | null = null;
  if (state.chaos && !isEnded(state)) {
    state.chaos.nextDropIn -= 1;
    if (state.chaos.nextDropIn <= 0) {
      // Null when the board has no empty square left to put one on: that lap's
      // drop is simply skipped, and the schedule is redrawn either way.
      drop = dropPowerUp(state, deps);
      scheduleDrop(state, deps);
    }
  }

  if (!isEnded(state)) advanceTurn(state);
  return { ok: true, tap, steps, callouts, ...(drop ? { drop } : null) };
}

/**
 * Resolves the chain a wave at a time. Everything at four dots goes off
 * together, and only what those blasts land on can go off in the wave after —
 * so a circle is never set off by one bursting beside it at the very same
 * moment. Two adjacent circles firing together each empty and then each throw
 * a dot into the other, leaving both on one dot.
 *
 * A square is queued to go off once for every dot that lands on it while it is
 * already full enough to burst. A circle on three struck from two sides at the
 * same moment therefore bursts twice, throwing two dots at each neighbour
 * rather than one. Its count still stops at four on the board — the extra is
 * only ever visible in what comes back out of it.
 */
function explodeChain(
  state: GameState,
  startR: number,
  startC: number,
  /** The mover's team: the owner every square this chain lands on takes. */
  byPlayer: number,
  /** The mover's seat, which is who a power-up going off is credited to. */
  mover: number,
  steps: ExplosionStep[],
  deps?: MoveDeps,
): void {
  // Read once for the whole chain: it is the same board throughout, and this is
  // the hottest loop in the game.
  const playable = playableMask(state.shapeId, state.size);
  let firing: ExplodedCell[] = [{ r: startR, c: startC, times: 1 }];
  /**
   * Chaos mode: drops this chain has picked up and not yet set off, in the
   * order they were collected. Bounded by the number of drops on the board —
   * each is deleted from its square the instant it is collected and no effect
   * ever creates one — so draining this always terminates.
   */
  const pending: Collected[] = [];
  let guard = 0;
  while (firing.length > 0 && guard++ < MAX_CHAIN) {
    // Empty the whole wave before any of it delivers, so the order circles are
    // visited in cannot change the result.
    for (const { r, c } of firing) {
      const cell = cellAt(state.grid, r, c);
      cell.dots = 0;
      cell.owner = null;
    }

    // One entry per square, holding its state after everything has landed —
    // a square reached from two sides at once must not be reported twice.
    const touched = new Map<string, CellUpdate>();
    const note = noteInto(state, touched);
    for (const { r, c } of firing) note(r, c);

    // Total the wave's deliveries before applying any of them: how often a
    // square goes off depends on how many dots reach it altogether, so a
    // square struck from two sides has to count both before it can be decided.
    const incoming = new Map<string, { r: number; c: number; dots: number }>();
    for (const { r, c, times } of firing) {
      for (const [dr, dc] of DIRS) {
        const nr = r + dr;
        const nc = c + dc;
        // A hole eats a dot exactly as the board edge does — same line, same
        // rule. Distance from the rim is a permanent tax, and on a cut-out map
        // there is simply more rim.
        if (nr < 0 || nc < 0 || nr >= state.size || nc >= state.size) continue;
        if (!cellAt(playable, nr, nc)) continue;
        const at = incoming.get(key(nr, nc)) ?? { r: nr, c: nc, dots: 0 };
        at.dots += times;
        incoming.set(key(nr, nc), at);
      }
    }

    // Only a square this wave landed on can have reached four; everything else
    // is untouched and was already below it.
    //
    // A map rather than a list, because an effect has to be able to reach into
    // it: to add a burst, to bump one already queued, and — for a Crater or a
    // Quake — to take one out again. A blast queued on a square a Crater has
    // just wiped must not go off.
    const next = new Map<string, ExplodedCell>();
    for (const { r, c, dots } of incoming.values()) {
      const cell = cellAt(state.grid, r, c);
      const before = cell.dots;
      // Arrivals up to this one leave the square short of four; this one fills
      // it, and every arrival after finds it burstable already.
      const fills = Math.max(1, 4 - before);
      const times = Math.min(Math.max(0, dots - fills + 1), MAX_TIMES);
      cell.dots = Math.min(before + dots, 4);
      cell.owner = byPlayer;
      // Collection, and the only place it can happen on a wave: a drop only
      // ever sits on an empty square, and this loop is the one place an empty
      // square gains an owner. `note` a line later carries `power: undefined`,
      // which clears the marker on every client for free.
      if (cell.power) {
        pending.push({ r, c, kind: cell.power });
        delete cell.power;
      }
      note(r, c);
      if (times > 0) next.set(key(r, c), { r, c, times });
    }

    steps.push({ exploded: firing, updates: [...touched.values()] });
    if (!opponentCellsRemain(state, byPlayer)) break; // board conquered, stop the chain

    // Anything this wave picked up fires before the next wave does, each with a
    // held beat of its own — so wave 4 goes off from a board the power-up has
    // already changed. That is the whole point of resolving inside the chain:
    // a pickup bends the cascade that found it.
    while (pending.length > 0 && guard++ < MAX_CHAIN) {
      const hit = at(pending, 0);
      pending.shift();
      steps.push(applyEffect(state, hit, byPlayer, mover, next, pending, playable, deps));
      if (!opponentCellsRemain(state, byPlayer)) return; // conquered mid-effect
    }

    firing = [...next.values()];
  }
}

/** A drop picked up and waiting to go off, with the square it was sitting on. */
interface Collected {
  r: number;
  c: number;
  kind: PowerUpKind;
}

/**
 * One entry per square in a step's updates, holding its state after everything
 * that step does has landed — a square reached twice must not be reported twice.
 */
function noteInto(state: GameState, into: Map<string, CellUpdate>) {
  return (r: number, c: number) => {
    const cell = cellAt(state.grid, r, c);
    into.set(key(r, c), {
      r,
      c,
      dots: cell.dots,
      owner: cell.owner,
      ...(cell.power ? { power: cell.power } : null),
    });
  };
}

/**
 * One power-up going off, mid-chain, as its own step: `exploded` empty and
 * `effect` set, which is what tells the board this is a held beat rather than a
 * wave. Everything it touched goes out in `updates`.
 *
 * Every neighbour loop skips a hole exactly as it skips off the board — same
 * line, same rule — so a shape's mask holds for effects as it does for blasts.
 * Overload, Mutiny and Quake read ownership only and need no mask check: a hole
 * is never owned.
 */
function applyEffect(
  state: GameState,
  hit: Collected,
  /** The mover's team, which everything this effect claims goes to. */
  byPlayer: number,
  /** The mover's seat, for the callout. */
  mover: number,
  next: Map<string, ExplodedCell>,
  pending: Collected[],
  playable: boolean[][],
  deps?: MoveDeps,
): ExplosionStep {
  const touched = new Map<string, CellUpdate>();
  const note = noteInto(state, touched);
  const on = (r: number, c: number) =>
    r >= 0 && c >= 0 && r < state.size && c < state.size && cellAt(playable, r, c);
  /** Queue a burst for the wave after this one, or bump one already queued. */
  const queue = (r: number, c: number) => {
    const at = next.get(key(r, c));
    if (at) at.times = Math.min(at.times + 1, MAX_TIMES);
    else next.set(key(r, c), { r, c, times: 1 });
  };
  /**
   * Take the drop off a square this effect is about to change. Collection is
   * collection however it happens: Wildfire planting a circle on a Quake sets
   * that Quake off, and a Crater wipes a square only after whatever was sitting
   * on it has fired.
   */
  const collect = (r: number, c: number) => {
    const cell = cellAt(state.grid, r, c);
    if (!cell.power) return;
    pending.push({ r, c, kind: cell.power });
    delete cell.power;
  };

  const { r, c, kind } = hit;
  switch (kind) {
    case "overload": {
      // Straight to four and queued to burst. It may already be queued — the
      // deliveries that collected this drop can themselves have carried the
      // square past four — in which case it goes off once more than it would
      // have.
      const cell = cellAt(state.grid, r, c);
      cell.owner = byPlayer;
      cell.dots = 4;
      note(r, c);
      queue(r, c);
      break;
    }
    case "shockwave": {
      for (const [dr, dc] of DIAGONALS) {
        const nr = r + dr;
        const nc = c + dc;
        if (!on(nr, nc)) continue;
        collect(nr, nc);
        const cell = cellAt(state.grid, nr, nc);
        cell.dots = Math.min(cell.dots + 1, 4);
        cell.owner = byPlayer;
        note(nr, nc);
        if (cell.dots >= 4) queue(nr, nc);
      }
      break;
    }
    case "mutiny": {
      // The biggest enemy circle anywhere, ties drawn rather than settled by
      // whichever the scan met first. Written defensively for a board with no
      // enemy circle on it, though there is always one: `opponentCellsRemain`
      // tests exactly this set and is re-checked before any effect fires.
      let best = -1;
      const targets: [number, number][] = [];
      for (let rr = 0; rr < state.size; rr++) {
        for (let cc = 0; cc < state.size; cc++) {
          const cell = cellAt(state.grid, rr, cc);
          if (cell.owner === null || cell.owner === byPlayer) continue;
          if (cell.dots > best) {
            best = cell.dots;
            targets.length = 0;
          }
          if (cell.dots === best) targets.push([rr, cc]);
        }
      }
      if (targets.length > 0) {
        const [tr, tc] = at(targets, deps?.rand(targets.length) ?? 0);
        const cell = cellAt(state.grid, tr, tc);
        cell.owner = byPlayer;
        note(tr, tc);
        if (cell.dots >= 4) queue(tr, tc);
      }
      break;
    }
    case "wildfire": {
      // The exact complement of Overload: empty ground only, one dot each, so
      // nothing it plants can ever reach four and it never touches `next`.
      for (const [dr, dc] of DIRS) {
        const nr = r + dr;
        const nc = c + dc;
        if (!on(nr, nc)) continue;
        const cell = cellAt(state.grid, nr, nc);
        if (cell.owner !== null) continue;
        collect(nr, nc);
        cell.owner = byPlayer;
        cell.dots = 1;
        note(nr, nc);
      }
      break;
    }
    case "crater": {
      // Material leaves the board rather than changing hands, which is what
      // keeps it from inflating whoever is already ahead.
      const wipe = (wr: number, wc: number) => {
        if (!on(wr, wc)) return;
        collect(wr, wc);
        const cell = cellAt(state.grid, wr, wc);
        cell.owner = null;
        cell.dots = 0;
        note(wr, wc);
        next.delete(key(wr, wc));
      };
      wipe(r, c);
      for (const [dr, dc] of DIRS) wipe(r + dr, c + dc);
      break;
    }
    case "quake": {
      // Drops are untouched: they only ever sit on empty squares, and this
      // reads owners only.
      for (let rr = 0; rr < state.size; rr++) {
        for (let cc = 0; cc < state.size; cc++) {
          const cell = cellAt(state.grid, rr, cc);
          if (cell.owner === null) continue;
          cell.dots -= 1;
          if (cell.dots <= 0) {
            cell.dots = 0;
            cell.owner = null;
          }
          note(rr, cc);
          // A four dropped to a three is no longer going off.
          if (cell.dots < 4) next.delete(key(rr, cc));
        }
      }
      break;
    }
  }

  return {
    exploded: [],
    updates: [...touched.values()],
    effect: { kind, r, c, seat: mover },
  };
}

/**
 * Sides still taking turns. Sizes both the drop lap and the cap on live drops —
 * by team, since a lap of the table is one turn per team however many people
 * are on it.
 */
function activeCount(state: GameState): number {
  return state.teams.filter((t) => t.status === "active").length;
}

/**
 * Draw how many moves away the next drop is: one lap of the table, landing at a
 * point in it drawn uniformly. The lap is the number of active seats and is
 * recounted every time, so a table that loses a player laps faster.
 *
 * Guarded against the game having already been decided in the same call —
 * `advancePlacement` runs `checkWinner` a line before this.
 */
function scheduleDrop(state: GameState, deps?: MoveDeps): void {
  if (!state.chaos || state.phase !== "playing" || isEnded(state)) return;
  const every = deps?.chaos?.every;
  if (every) {
    state.chaos.nextDropIn = every;
    return;
  }
  const lap = activeCount(state);
  state.chaos.nextDropIn = 1 + (deps?.rand(Math.max(1, lap)) ?? 0);
}

/**
 * Put a drop on a random empty playable square, or answer null when the board
 * is already holding one per seat, or when there is no such square — late on a
 * saturated board that lap's drop is simply skipped.
 *
 * Uniform over every candidate, with no positional bias at all: the leader
 * holds more board and so reaches more drops, but they also eat the hazards,
 * and the balance is carried by the drop table rather than by a hidden hand on
 * placement.
 */
function dropPowerUp(state: GameState, deps?: MoveDeps): CellUpdate | null {
  // Row-major, so a stubbed `rand` names a reproducible square.
  const free: [number, number][] = [];
  // A drop only ever sits on an empty playable square, so counting `power` over
  // the whole grid is exactly the live-drop count — no second pass needed.
  let live = 0;
  for (let r = 0; r < state.size; r++) {
    for (let c = 0; c < state.size; c++) {
      const cell = cellAt(state.grid, r, c);
      if (cell.power) live++;
      // The mask, not merely emptiness: a hole has `owner: null` too, and a
      // drop in one would be invisible — nothing draws it — and uncollectable,
      // since every move into it is refused and the chain skips it.
      if (cell.owner === null && !cell.power && isPlayable(state.shapeId, state.size, r, c)) {
        free.push([r, c]);
      }
    }
  }
  // One drop per seat still playing. Checked here, at the spawn, rather than
  // anywhere that knocks a seat out: a shrinking table never sweeps drops off
  // the board — what is already down stays down, and only the next is refused.
  if (live >= activeCount(state)) return null;
  if (free.length === 0) return null;
  const [r, c] = at(free, deps?.rand(free.length) ?? 0);
  // Drawn at spawn rather than at collection, which visibility forces: the icon
  // has to be decided before it can be drawn.
  const kind = deps?.chaos?.force ?? drawPowerUp(deps?.rand(POWER_UP_WEIGHT_TOTAL) ?? 0);
  cellAt(state.grid, r, c).power = kind;
  return { r, c, dots: 0, owner: null, power: kind };
}

function opponentCellsRemain(state: GameState, byPlayer: number): boolean {
  for (const row of state.grid) {
    for (const cell of row) {
      if (cell.owner !== null && cell.owner !== byPlayer) return true;
    }
  }
  return false;
}

/**
 * `deps` is only ever wanted for chaos mode's first lap, and only the move that
 * ends the placement phase can want it. `abandonPlayer` reaches this without a
 * set — a player walking out mid-opening — and the fallback there is a drop
 * after the first move of the playing phase, which is a legal point in the lap
 * rather than a special case.
 */
function advancePlacement(state: GameState, deps?: MoveDeps): void {
  // One pass over the teams, wrapping round, to the next one still in with an
  // opening left to place — and within it, to its next member still in. Every
  // team places `maxTeamSize` openings, team by team exactly as play goes, so a
  // solo player facing a pair places twice. Coming all the way round and
  // finding nobody left to place is what ends the phase.
  const quota = maxTeamSize(state);
  const n = state.teams.length;
  const from = Math.max(0, teamOf(state, state.currentTurn));
  for (let i = 1; i <= n; i++) {
    const t = (from + i) % n;
    const team = at(state.teams, t);
    if (team.status === "active" && team.placed < quota && takeTurn(state, t)) return;
  }
  state.phase = "playing";
  // Only reachable when a whole team walked out during placement, but it is a
  // real path out of the game and must not leave a team with no finishing place.
  const out: number[] = [];
  state.teams.forEach((team, t) => {
    if (team.status === "active" && team.placed === 0) {
      eliminateTeam(state, t);
      out.push(t);
    }
  });
  if (out.length) state.knockouts.push(out);
  // Carrying on round the table hands play back to whoever placed first.
  advanceTurn(state);
  checkWinner(state);
  // The opening is over, so chaos mode's first lap is drawn. After
  // `checkWinner`, which may already have decided the game — a board nobody
  // will play on wants no schedule.
  scheduleDrop(state, deps);
}

/**
 * On to the next team in order that is still in, and to that team's next
 * member still in. In free-for-all every team is one seat, so this is simply
 * the next seat round the table.
 */
export function advanceTurn(state: GameState): void {
  if (state.phase === "ended") return;
  const n = state.teams.length;
  const from = Math.max(0, teamOf(state, state.currentTurn));
  for (let i = 1; i <= n; i++) {
    const t = (from + i) % n;
    if (at(state.teams, t).status === "active" && takeTurn(state, t)) return;
  }
}

/** A team knocked off the board: it and everyone still playing for it are out. */
function eliminateTeam(state: GameState, t: number): void {
  const team = at(state.teams, t);
  team.status = "eliminated";
  for (const m of team.members) {
    if (at(state.players, m).status === "active") at(state.players, m).status = "eliminated";
  }
}

/**
 * Cells per team on a bare grid — per seat in free-for-all. Split out of `cellCounts` so that a board part
 * way through playing a move out can count what it is actually drawing, without
 * having to synthesise a whole `GameState` around it.
 */
export function gridCounts(grid: Cell[][], seats: number): number[] {
  const counts = new Array<number>(seats).fill(0);
  for (const row of grid) {
    for (const cell of row) {
      // A cup can deal a narrower board between rounds; a stale owner index
      // must not write past the end.
      if (cell.owner !== null && cell.owner < seats) counts[cell.owner] = at(counts, cell.owner) + 1;
    }
  }
  return counts;
}

export function cellCounts(state: GameState): number[] {
  return gridCounts(state.grid, state.teams.length);
}

export function updateEliminations(state: GameState): void {
  if (state.phase === "playing") {
    const counts = cellCounts(state);
    const out: number[] = [];
    // A team is out when its colour is off the board — not a member, a team.
    state.teams.forEach((team, t) => {
      if (team.status === "active" && team.placed > 0 && counts[t] === 0) {
        eliminateTeam(state, t);
        out.push(t);
      }
    });
    // One group, not one per team: everything here went at the same moment,
    // and the order this loop happened to visit them in is not an order.
    if (out.length) state.knockouts.push(out);
  }
  checkWinner(state);
}

function checkWinner(state: GameState): void {
  if (state.phase === "ended") return;
  const activeTeams: number[] = [];
  state.teams.forEach((team, t) => {
    if (team.status === "active") activeTeams.push(t);
  });
  if (activeTeams.length <= 1) {
    state.phase = "ended";
    state.winner = activeTeams.length === 1 ? at(activeTeams, 0) : null;
  }
}

/** The turn moves on past a team that has just gone out, as the phase does it. */
function passTurn(state: GameState): void {
  if (state.phase === "placement") advancePlacement(state);
  else advanceTurn(state);
}

/**
 * Player left or timed out reconnecting. Only that player is out: while their
 * team has anybody left, the team keeps its colour and its remaining members
 * take all of its turns — including this one, if it was theirs. Once nobody is
 * left the team's circles go grey but stay capturable.
 */
export function abandonPlayer(state: GameState, playerIndex: number): void {
  const p = state.players[playerIndex];
  if (p?.status !== "active" || state.phase === "ended") return;
  p.status = "abandoned";
  const t = p.team;
  const team = at(state.teams, t);
  const partnerLeft = team.members.some((m) => at(state.players, m).status === "active");
  if (partnerLeft) {
    // The team keeps its move: a partner takes the turn the leaver was on.
    if (state.currentTurn === playerIndex) takeTurn(state, t);
    updateEliminations(state);
    return;
  }
  team.status = "abandoned";
  // Placed where they stood, the moment they went: a team that walks out with
  // three still standing genuinely did outlast the two already gone. Its own
  // single-team group, before anything else this call may knock out — the
  // abandoner went first.
  state.knockouts.push([t]);
  if (state.currentTurn === playerIndex) passTurn(state);
  updateEliminations(state);
}

/**
 * A whole team out at once — its clock ran out, which is a team loss. Every
 * member still in is abandoned, and the team's circles go grey.
 */
export function abandonTeam(state: GameState, t: number): void {
  const team = state.teams[t];
  if (team?.status !== "active" || state.phase === "ended") return;
  for (const m of team.members) {
    if (at(state.players, m).status === "active") at(state.players, m).status = "abandoned";
  }
  team.status = "abandoned";
  state.knockouts.push([t]);
  if (teamOf(state, state.currentTurn) === t) passTurn(state);
  updateEliminations(state);
}

/**
 * They dropped out, but they are back before anybody moved, so the board is
 * exactly as they left it — put them back in. Only reverses an abandonment: a
 * team knocked out for having no circles left stays knocked out, and a game
 * that has already been decided stays decided.
 */
export function restorePlayer(state: GameState, playerIndex: number): boolean {
  const p = state.players[playerIndex];
  if (!p || state.phase === "ended" || p.status !== "abandoned") return false;
  const t = p.team;
  const team = state.teams[t];
  if (!team || team.status === "eliminated") return false;
  // Placement closed without their team: it holds no circles and can never
  // place one now, so an "active" seat here would be one nobody can ever move
  // for.
  if (state.phase === "playing" && team.placed === 0) return false;
  p.status = "active";
  // They rejoin the rotation where they always sat in it: nothing about the
  // order changes, so their next turn comes round exactly as it would have.
  if (team.status === "abandoned") {
    team.status = "active";
    // Back in it, so the team has no finishing place any more. Only ever
    // reverses an abandonment, and an abandonment is always its own
    // single-team group, so taking the team out and dropping any group left
    // empty restores the order exactly as it was.
    state.knockouts = state.knockouts
      .map((group) => group.filter((x) => x !== t))
      .filter((group) => group.length > 0);
  }
  updateEliminations(state);
  return true;
}

export function seatOf(state: GameState, playerId: string): number {
  return state.players.findIndex((p) => p.id === playerId);
}
