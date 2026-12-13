import type { PowerUpKind } from "./powerups";

export type Phase = "placement" | "playing" | "ended";
export type PlayerStatus = "active" | "abandoned" | "eliminated";

export interface Cell {
  /**
   * Team index of the owner, or null when empty. A circle belongs to a side,
   * not to a seat: in team mode every member of a team plays the same circles.
   * In free-for-all every seat is its own team and the two indices agree.
   */
  owner: number | null;
  dots: number;
  /**
   * Chaos mode only: the drop sitting here, waiting to be collected. Only ever
   * set on an empty, playable square — which is what gives collection a single
   * definition, since gaining an owner is the one thing that happens to an
   * empty square. Optional, so a game with the mode off serialises exactly as
   * it always did and nothing existing has to change.
   */
  power?: PowerUpKind;
}

export interface GamePlayer {
  id: string;
  name: string;
  status: PlayerStatus;
  hasPlaced: boolean;
  /**
   * They have taken a turn in the playing phase. Mirrors `hasPlaced`, which
   * only ever covers the opening. Read by the comeback callout: "behind" means
   * nothing until everybody has had a go, and until then the seat that has not
   * moved yet is trivially last.
   */
  hasMoved: boolean;
  /** Index into PLAYER_COLORS. Chosen in the lobby, so not the seat number. */
  color: number;
  /** Index into `GameState.teams` of the side this seat plays for. */
  team: number;
}

/**
 * One side of the table. In free-for-all there is one per seat, holding just
 * that seat, and its index is the seat's own. In team mode it is everyone who
 * picked the same colour in the lobby.
 *
 * Everything about the board and the result is keyed by team — who owns a
 * circle, the counts, the knockouts, the winner, the clocks. Everything about
 * people is keyed by seat.
 */
export interface GameTeam {
  /** Index into PLAYER_COLORS, shared by every member. */
  color: number;
  /** Seat indices of the members, in the order they take the team's turns. */
  members: number[];
  /** Index into `members` of who plays this team's next turn. */
  next: number;
  /** Openings this team has put down. Every team gets the same number. */
  placed: number;
  /**
   * Still in, walked out (every member gone — circles grey, still capturable),
   * or knocked off the board. A team is only `abandoned` once every member is
   * out: a partner carries on for anybody who drops.
   */
  status: PlayerStatus;
}

/** A chess clock's settings: what everyone starts with, and what a move buys back. */
export interface TimeControl {
  id: string;
  /** How it reads in the lobby, in chess.com's shorthand. */
  label: string;
  initialMs: number;
  incrementMs: number;
}

export interface ClockState {
  /**
   * What is left on each team's clock, true as of the moment this was sent. One
   * clock per team, run by whichever member is on turn — in free-for-all that
   * is one per seat.
   */
  remaining: number[];
  /**
   * The team holding the clock, or null when nobody is: the game is paused for
   * a player who dropped, or it is over. The receiver counts the running seat
   * down from when this arrived rather than from a timestamp, so nothing here
   * needs the two machines to agree what the time is.
   */
  running: number | null;
  /**
   * How long before that seat's clock actually starts moving, from when this was
   * sent. Only ever above zero while the draw for who opens is still on screen —
   * the board is not playable through it, so it is not paid for either.
   */
  startsIn: number;
}

/**
 * Chaos mode's own state, or null when the room is playing without it — the
 * same shape `clock` already uses for untimed play.
 */
export interface ChaosState {
  /**
   * Playing-phase moves left before the next drop lands, counted down at the
   * end of each move. Redrawn as `1 + rand(activeSeats)` when it reaches zero
   * and when the playing phase begins, so each lap of the table holds exactly
   * one drop at a point in it nobody can plan around. A fixed position in the
   * lap would permanently favour whichever seat moves after it.
   */
  nextDropIn: number;
}

/** The square somebody last played on, so the board can say where it was. */
export interface LastMove {
  r: number;
  c: number;
  /** Seat index of whoever played it. */
  seat: number;
}

export interface GameState {
  size: number;
  /**
   * Which silhouette the board is cut into — see `shared/mapShapes`. Qualifies
   * `size`: the grid is still `size` squares across, but only the squares the
   * shape's mask keeps are part of the map, and the rest are holes.
   *
   * The id travels, never the mask. The mask is a pure function of the id and
   * the size and never changes once the board is dealt, so sending it as well
   * would only be a second copy to keep true.
   */
  shapeId: string;
  grid: Cell[][];
  players: GamePlayer[];
  /**
   * The sides, in turn order. One per seat in free-for-all, with the same index
   * as that seat; see `GameTeam`.
   */
  teams: GameTeam[];
  /**
   * Whether this board is being played in teams. Only ever changes wording and
   * layout on the client: the rules read `teams` either way, and a free-for-all
   * board is simply one where every team has one member.
   */
  teamMode: boolean;
  /** Seat index of the player whose turn it is. */
  currentTurn: number;
  phase: Phase;
  /** Team index of the side that won, or null for nobody. */
  winner: number | null;
  /** The clocks, or null when the room is playing untimed. */
  clock: ClockState | null;
  /**
   * Chaos mode's schedule, or null when the room is playing without it. Part of
   * the state rather than something the room keeps to itself, so a board picked
   * up part way through — rejoining, or arriving to watch — knows the mode is
   * on without any new plumbing.
   */
  chaos: ChaosState | null;
  /**
   * The square the last move was played on, or null before anyone has moved.
   * Part of the state rather than something read off the move broadcast, so a
   * board picked up part way through — rejoining, or arriving to watch — knows
   * where play just was, and a pause does not wipe the mark.
   */
  lastMove: LastMove | null;
  /**
   * Which teams went out, worst first, in groups — team indices, which are seat
   * indices in free-for-all: everything in one group left at the same moment and there is no order within it — a chain can empty two players'
   * last circles in the same pass. Part of the state rather than read off the
   * move broadcast, so a board picked up part way through knows the finishing
   * order too; see `placesInRound`.
   */
  knockouts: number[][];
}

export interface CellUpdate {
  r: number;
  c: number;
  dots: number;
  owner: number | null;
  /**
   * The drop sitting on this square once the wave has landed. Absent is the
   * ordinary answer and means there is none — so a wave that collects one
   * clears the marker on the client for free, and the drop that lands at the
   * end of a move plants one the same way.
   */
  power?: PowerUpKind;
}

/** A circle going off, and how many times over. */
export interface ExplodedCell {
  r: number;
  c: number;
  /**
   * How many dots this circle throws at each of its neighbours. One normally —
   * but a circle carried past four by several blasts landing at the same moment
   * goes off once for every one of them.
   */
  times: number;
}

/**
 * One wave of a chain reaction. Every circle that has reached four dots goes
 * off at the same moment, not one after another, so a cascade spreads outwards
 * as a front rather than crawling from square to square.
 */
export interface ExplosionStep {
  /** Every circle going off together in this wave. */
  exploded: ExplodedCell[];
  /** Each affected square's state once the whole wave has landed. */
  updates: CellUpdate[];
  /**
   * Chaos mode: this step is a power-up firing rather than a wave, and it gets
   * a held moment of its own in the sequence. `exploded` is empty, which is
   * what marks it — a board that silently rearranged itself mid-cascade would
   * be unreadable, and every other beat here is paced to be read.
   */
  effect?: { kind: PowerUpKind; r: number; c: number; seat: number };
}

export type CalloutKind = "bang" | "not-enough" | "let-back-in" | PowerUpKind;

/**
 * A short piece of text thrown off a player's chip. The server decides what
 * happened and whose it is; the client decides what it says and when in the
 * cascade it appears.
 */
export interface Callout {
  /** Whose chip it lands on — always the mover, for all three kinds today. */
  seat: number;
  kind: CalloutKind;
  /**
   * Which wave of the chain it belongs to, as an index into the move's `steps`.
   * The board shows it at the moment that wave's projectiles land. `null` means
   * it belongs to the move as a whole and lands when the board comes free, at
   * `moveShowMs(steps.length)`.
   */
  step: number | null;
}

export interface MoveBroadcast {
  playerIndex: number;
  tap: CellUpdate;
  steps: ExplosionStep[];
  callouts: Callout[];
  /**
   * Chaos mode: the drop that landed at the end of this move, if one did. Not
   * needed for correctness — it is already in the broadcast's `game.grid` — but
   * the board wants to know which square is new, so the marker can animate in
   * rather than appear between two frames.
   */
  drop?: CellUpdate;
}

export interface LobbyPlayer {
  id: string;
  name: string;
  connected: boolean;
  /**
   * Index into PLAYER_COLORS. Unique within the room in free-for-all; in team
   * mode several players can hold one, and a colour is a team.
   */
  color: number;
  /**
   * Games won in this room. Room-scoped and bound to the seat: it starts at
   * zero when the seat is taken and goes when the seat does, so it is a record
   * of this table rather than of the person.
   */
  wins: number;
  /**
   * Games won in a row in this room, right now. Zeroed for everyone but the
   * winner the moment a game ends, so it is a live state rather than a record —
   * and, like `wins`, it belongs to the seat and goes when the seat goes.
   * Sent raw at every value; who is worth a badge is the lobby's decision.
   */
  streak: number;
}

/**
 * One row of a cup's standings: one side of the table. A single entrant in
 * free-for-all; every member of a team, when the cup is played in teams.
 */
export interface TournamentStanding {
  /** Every member's id, in the order they entered the cup. */
  playerIds: string[];
  /** Their names, in the same order. */
  names: string[];
  color: number;
  /** Points banked over completed rounds. */
  points: number;
  /** What the round just finished added, or null before any round has. */
  gained: number | null;
  /**
   * 1-based place among entrants still in contention, shared on equal points.
   * 0 for an entrant who has left — their points stand, but the place does not.
   */
  place: number;
  /** Every member has left the cup: points frozen, not eligible to win it. */
  gone: boolean;
}

export interface TournamentView {
  /** How many rounds the host chose. */
  rounds: number;
  /** 1-based. Stays at `rounds` once the last round has been dealt. */
  round: number;
  /** A sudden-death decider for the cup is being played or is about to be. */
  decider: boolean;
  /** The cup is over and the final leaderboard is what is on screen. */
  finished: boolean;
  /**
   * Every entrant, best first, including any who have left. Updated only when a
   * round finishes — which is what makes the chips' medals frozen for the length
   * of a round for free.
   */
  standings: TournamentStanding[];
  /**
   * Who took the cup, as player ids — every member of the champion team in team
   * mode. Empty until it is over; more than one side only if a decider produced
   * nobody.
   */
  championIds: string[];
  /**
   * How long until the next round deals itself, from the moment this was sent, or
   * null when nothing is counting. A length of time rather than a moment, for the
   * same reason `PauseInfo.remaining` and `ClockState` are — see those.
   */
  nextIn: number | null;
}

export interface RoomView {
  code: string;
  hostId: string;
  status: "lobby" | "ingame";
  players: LobbyPlayer[];
  /**
   * The host's choice of clock, or null for untimed play. Sent to everyone, not
   * only the host who set it: what you are about to be timed to is worth knowing
   * before the board appears.
   */
  timeControlId: string | null;
  /**
   * The host's choice of map shape, sent to everyone for the same reason the
   * clock is: what the board is about to look like is worth knowing before it
   * appears. Never null — there is always a shape, and Square is one of them.
   */
  mapShapeId: string;
  /**
   * Whether the host has turned chaos mode on. Sent to everyone for the same
   * reason the clock and the map are: walking into a board that sprouts
   * power-ups is worth knowing before it appears.
   */
  chaos: boolean;
  /**
   * Whether the host has turned teams on. Sent to everyone for the same reason
   * chaos is: it changes what the colour picker means — with it on, everybody
   * who picks the same colour plays as one side.
   */
  teamMode: boolean;
  /** The host's choice of cup length, or null for single games. Set in the lobby. */
  tournamentRounds: number | null;
  /** The cup in progress, or null when the room is playing single games. */
  tournament: TournamentView | null;
  /**
   * How many people are watching without a seat. Everyone is sent the same
   * number and it counts whoever is reading it, so two people in the same room
   * never see different figures.
   *
   * Seatless watchers only. A player knocked out of the game is watching too in
   * every ordinary sense of the word, but they are already on screen with their
   * seat greyed — counting them here would report them twice, and would make the
   * number jump on a knockout as though a stranger had walked in.
   */
  spectators: number;
}

export interface PauseInfo {
  playerId: string;
  playerName: string;
  /**
   * How much of the reconnect grace was left at the moment this was sent, in ms.
   * A length of time rather than a moment in time, deliberately: a moment only
   * means the same thing on both machines if both machines agree what the time
   * is, and nothing else here asks them to — a seat's own clock is shipped the
   * same way, and for the same reason. A player whose clock is a quarter of a
   * minute fast would otherwise be shown a room giving up on somebody it is in
   * fact still waiting for. Run down locally from arrival; see `Countdown`.
   */
  remaining: number;
}

export interface GameStarted {
  game: GameState;
  pauses: PauseInfo[];
  hostId: string;
  /**
   * Where the wheel showing who starts should come to rest within the winning
   * slice, 0 to 1. Decided here rather than in each client, so everyone sees
   * the same wheel stop in the same place.
   */
  spin: number;
  /**
   * How much longer the server will refuse moves on this board, in ms — the
   * draw for who opens, here, and whatever a move had left over on the other
   * two payloads that carry this. A length of time rather than a moment in
   * time, for the reason `PauseInfo.remaining` gives.
   *
   * Sent because a board arriving at one of these three points has no move to
   * work it out from: `moveShowMs` off the last move is how the client knows
   * this the rest of the time, and someone who has just walked in has not seen
   * one. Without it a fresh board declares itself free while the server is
   * still refusing moves — every tap in that window silently swallowed — and a
   * board that has one left over from a round already finished stays locked
   * after the server has let go of it.
   */
  heldFor: number;
}

export type GameUpdateReason = "move" | "pause" | "resume" | "abandon" | "timeout";

export interface GameUpdate {
  reason: GameUpdateReason;
  move?: MoveBroadcast;
  /** The seat that has just dropped out — walked away, or run out of time. */
  abandonedPlayer?: number;
  game: GameState;
  pauses: PauseInfo[];
  hostId: string;
}
