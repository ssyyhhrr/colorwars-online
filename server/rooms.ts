import { randomInt, randomUUID } from "node:crypto";
import type { Server as IOServer, Socket as IOSocket } from "socket.io";
import { firstFreeColor, isColorIndex } from "../shared/colors";
import {
  MAX_PLAYERS,
  MIN_PLAYERS,
  abandonPlayer,
  abandonTeam,
  applyMove,
  createGame,
  restorePlayer,
  seatOf,
  teamOf,
} from "../shared/game";
import { timeControlById } from "../shared/timeControls";
import { DEFAULT_SHAPE_ID, mapShapeById } from "../shared/mapShapes";
import { POWER_UPS } from "../shared/powerups";
import { ROUND_INTERVAL_MS, isRoundCount, placesInRound, pointsForPlace } from "../shared/tournament";
import { REVEAL_TOTAL_MS, moveShowMs } from "../shared/timing";
import type { RoomFacts } from "./preview";
import type {
  GameStarted,
  GameState,
  GameUpdate,
  PauseInfo,
  RoomView,
  TimeControl,
  TournamentStanding,
  TournamentView,
} from "../shared/types";
import type { ClientToServerEvents, ServerToClientEvents, SocketData, Untrusted } from "../shared/protocol";
import { at } from "../shared/at";

/** The server's Socket.IO types: the client's events as they arrive, untrusted. */
export type Server = IOServer<
  Untrusted<ClientToServerEvents>,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;
export type Socket = IOSocket<
  Untrusted<ClientToServerEvents>,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

const RECONNECT_MS = 60_000;
/**
 * How long a connection sitting in a seat is given to answer for itself when
 * somebody else turns up holding that seat's token.
 *
 * Generous next to the round trip it is really waiting on — a tab that is there
 * answers in tens of milliseconds — because of which way the two mistakes cut.
 * Taking too long to answer costs the tab its seat; not waiting long enough
 * costs somebody a seat that was still theirs. So the wait is set well past any
 * plausible round trip, and the only person it is spent by is the one already
 * waiting to get back in.
 */
const SEAT_PROBE_MS = 2_500;
/**
 * How long the host's seat is kept in the lobby when their connection drops. A
 * page refresh is a disconnect followed a moment later by a reconnect, and the
 * host leaving takes the room with it — the badge, and the room itself when
 * nobody else is here. Everyone else is simply gone when they go: their seat
 * costs the room nothing and they can walk back in through the front door.
 */
const HOST_HOLD_MS = 60_000;
/**
 * How long a room nobody is connected to is kept before it is cleared away.
 *
 * Overridable only so a test can watch a room being torn down without sitting
 * through five minutes of it — the same trick `COLORWARS_ANNOUNCE_PORT` plays.
 * Nothing sets it in production, and an unset or unreadable value falls back to
 * the real one rather than to zero.
 */
const EMPTY_ROOM_TTL_MS = Number(process.env["COLORWARS_EMPTY_ROOM_MS"]) || 5 * 60_000;

/**
 * Chaos mode's dev overrides: how often a drop lands, and which of the six it
 * is. Overridable only so all six can be seen working without replaying a
 * two-window game until the table obliges — the same trick
 * `COLORWARS_EMPTY_ROOM_MS` plays above. Nothing sets either in production, and
 * an unset or unreadable value falls back to the real behaviour rather than to
 * a schedule of zero or a kind that does not exist.
 */
const CHAOS_RULES = {
  every: Number(process.env["COLORWARS_CHAOS_EVERY"]) || null,
  force: POWER_UPS.find((p) => p.kind === process.env["COLORWARS_CHAOS_FORCE"])?.kind ?? null,
};

interface RoomPlayer {
  id: string;
  /**
   * The secret that reclaims this seat, and the only thing `room:rejoin` will
   * take. Kept apart from `id`, which names the seat to the whole table and
   * rides in every room and game update: a seat has to be nameable by everyone
   * sitting at it, and the key to it must not be the same string. Handed back
   * to the socket that owns the seat and to nobody else, ever.
   */
  token: string;
  name: string;
  socketId: string | null;
  /**
   * Index into PLAYER_COLORS. Handed out on arrival and swappable in the lobby.
   * Never shared in free-for-all: there it is the one thing the room keeps
   * unique across players, so it is settled here rather than worked out by each
   * client. In team mode it may be shared, and a colour is a team.
   */
  color: number;
  /**
   * The room's move count when they dropped out, or null while they are here.
   * They may come back only if it has not moved on since — passing a turn can
   * be worth doing, so a player must not be able to duck out of one and then
   * reappear once the board has changed in their favour.
   */
  leftAtMove: number | null;
  /**
   * Whether this game has already been held up once for them. A second drop
   * gets no grace: everyone else carries on, and they lose their circles when
   * their turn comes round.
   */
  paused: boolean;
  /**
   * They are out of this game for good — they walked out, or the table gave up
   * on them with no grace left to come back on. Either way the turn has already
   * been handed past a seat with nobody in it, and giving it back would make
   * leaving on your own turn a way of skipping it: free, and as often as you
   * like. Not the same question as `leftAtMove`, which only asks whether the
   * board has moved on — the instant you walk out, it has not.
   *
   * A grace period that simply ran out is deliberately not this. The table
   * waited a full minute for them and nobody moved in it, so there is nothing
   * to undo; see `restorePlayer`.
   *
   * Per game, and cleared by `dealRound` for everyone: being out of a game is
   * only ever out of that game. What outlives one is `leftForGood`.
   */
  forfeited: boolean;
  /**
   * They gave this seat up rather than losing it: they walked out of a game on
   * purpose, or the host removed them from one.
   *
   * Kept apart from `forfeited` because the two are refused for opposite
   * reasons and over different spans. `forfeited` says the game put them out —
   * the clock, or a second drop the table would not wait through — and that is
   * true of one game only, so it stops meaning anything the moment that game
   * ends. This says the seat is not theirs any more at all, and no later board
   * hands it back: a walkout is a decision, and a kick has to stick.
   */
  leftForGood: boolean;
  /** Games won in this room. Reset by nothing; it goes when the seat goes. */
  wins: number;
  /** Games won in a row here. Any game they do not win puts it back to zero. */
  streak: number;
}

/**
 * A cup in progress: several rounds played on the same table, paying points by
 * finishing place, banking exactly one win and one streak against whoever takes
 * it. Lives for the length of the cup and goes with the return to the lobby.
 */
interface Tournament {
  rounds: number;
  /**
   * The cup is played in teams: the standings group entrants by colour, and a
   * decider is owed only when two or more colours are level at the top. Fixed
   * at the first deal — colours can only change in the lobby, and a cup never
   * goes back there part way through, so the teams are fixed for the cup too.
   */
  teamMode: boolean;
  /** 1-based. Held at `rounds` for a decider, which is outside the count. */
  round: number;
  /**
   * Everyone dealt into round 1, in join order, with the name and colour they had
   * then. Held here rather than read off `room.players` because a row has to stay
   * drawable after its player has left the room.
   */
  entrants: { id: string; name: string; color: number }[];
  /** Points banked over completed rounds, by player id. */
  points: Map<string, number>;
  /** What the round just finished added, by player id. Empty before round 1 ends. */
  gained: Map<string, number>;
  /** Struck out for good: points frozen, not eligible to win the cup. */
  gone: Set<string>;
  /** A sudden-death decider is being played or is about to be dealt. */
  decider: boolean;
  /** The cup is over; the final leaderboard is up. */
  finished: boolean;
  championIds: string[];
  /** Deals the next round when the leaderboard's countdown runs out. */
  timer: NodeJS.Timeout | null;
  /** When that fires, so `nextIn` can be sent as a length of time. */
  deadline: number | null;
}

interface Room {
  code: string;
  hostId: string;
  status: "lobby" | "ingame";
  players: RoomPlayer[];
  game: GameState | null;
  /** Every move ever played here. Never reset, so it can't repeat a value. */
  moves: number;
  disconnects: Map<string, { timer: NodeJS.Timeout; deadline: number }>;
  /**
   * The host's seat, kept while their connection is away. Nothing waits on it —
   * unlike `disconnects`, which stops a game dead — it only keeps the room from
   * being handed on or closed during a refresh.
   */
  hostHold: { playerId: string; timer: NodeJS.Timeout } | null;
  emptyTimer: NodeJS.Timeout | null;
  /** The clock everyone plays to, or null for untimed play. Set in the lobby. */
  timeControl: TimeControl | null;
  /**
   * The silhouette the board is cut into. Set in the lobby by the host and, like
   * `timeControl`, kept between games in the room: a table that has settled on
   * the donut goes on playing the donut without being asked again.
   */
  mapShapeId: string;
  /**
   * Whether power-up drops land on the boards this room deals. Set in the lobby
   * by the host and, like `timeControl` and `mapShapeId`, part of the rules
   * everyone at the table plays to — so it is kept between games rather than
   * cleared by `returnToLobby`.
   */
  chaos: boolean;
  /**
   * Whether players who pick the same colour play as one team. Set in the lobby
   * by the host and kept between games like `chaos`, since it is part of the
   * rules the table plays to.
   */
  teamMode: boolean;
  /**
   * The host's choice of cup length, or null for single games. Lobby only, and
   * kept between cups the same way `timeControl` and `mapShapeId` are: a table
   * that has settled on five rounds plays five rounds again without being asked.
   */
  tournamentRounds: number | null;
  /** The cup in progress, or null between cups. */
  tournament: Tournament | null;
  /**
   * When the running clock last started counting. Never sent: the wire carries
   * how much is left instead, so nothing depends on the two ends agreeing what
   * the time is.
   */
  clockSince: number | null;
  /**
   * Fires when the running player's time is up — or, before that, when the
   * opening draw is over and the clocks may begin.
   */
  clockTimer: NodeJS.Timeout | null;
  /**
   * Nothing counts down before this. Ignored once it has passed. Set by the two
   * things a player has to sit through and cannot act during: the draw for who
   * opens, and the move being played out in front of them.
   */
  clockHeldUntil: number;
  /**
   * The socket of everyone watching without a seat. A set of ids rather than a
   * running total, so a socket counted twice — or let go twice — cannot drift
   * the number: the only two operations are add and delete, and both are idempotent.
   *
   * Kept here rather than counted off the broadcast channel on demand, because
   * `roomView` is synchronous and called from a dozen places, and socket.io's
   * way of listing a room's sockets is not.
   */
  watchers: Set<string>;
  /**
   * Whether this game's result has already been banked. The game can be decided
   * from half a dozen places — a move, a flag, a walkout, a grace period running
   * out, even a rejoin that hands the turn past an empty chair — and several of
   * them run in sequence off one event. This is what makes recording it once.
   */
  resultRecorded: boolean;
}

const rooms = new Map<string, Room>();

/**
 * Who is holding this room open, for the link preview built when somebody
 * pastes its address into a chat. Null when there is no such room, so a link to
 * a table that has since closed falls back to describing the game rather than
 * promising one that is not there.
 *
 * The code comes back off the room rather than out of the caller's hands, so
 * nothing the caller was given can reach the page it goes into.
 *
 * This does answer whether a given code is live, to anyone who asks often
 * enough. Joining already answers the same question and answers it faster, so
 * there is nothing here that was not already out in the open.
 */
export function roomFacts(rawCode: unknown): RoomFacts | null {
  const code = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
  const room = rooms.get(code);
  if (!room) return null;
  const host = room.players.find((p) => p.id === room.hostId);
  // A room in the moment between its host leaving and the badge being handed
  // on. Nobody to name, so say nothing.
  if (!host) return null;
  return { code: room.code, hostName: host.name, started: room.status !== "lobby" };
}

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeCode(): string {
  for (;;) {
    let code = "";
    for (let i = 0; i < 4; i++) {
      code += CODE_CHARS.charAt(randomInt(CODE_CHARS.length));
    }
    if (!rooms.has(code)) return code;
  }
}

/**
 * A copy in a random order. Fisher-Yates, back to front, so every ordering is
 * equally likely — the naive "sort by a random key" version is not, and this is
 * the one thing in the room that decides who is at an advantage.
 */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const swap = at(out, i);
    out[i] = at(out, j);
    out[j] = swap;
  }
  return out;
}

function cleanName(raw: unknown, fallback: string): string {
  const name = typeof raw === "string" ? raw.trim().slice(0, 16) : "";
  return name || fallback;
}

/** The entrants still in contention for the cup: everyone not struck out. */
function eligibleEntrants(t: Tournament): { id: string; name: string; color: number }[] {
  return t.entrants.filter((e) => !t.gone.has(e.id));
}

/**
 * How many sides these entrants make: one each in free-for-all, one per colour
 * in a team cup. What "enough left to play" and "level at the top" are counted
 * in — a cup of two pairs has two sides, not four.
 */
function sidesIn(t: Tournament, entrants: { color: number }[]): number {
  return t.teamMode ? new Set(entrants.map((e) => e.color)).size : entrants.length;
}

/**
 * The eligible entrants tied on the most points — one of them on an ordinary
 * cup, more than one when the table finishes level and a decider is owed.
 */
function leadersOf(t: Tournament): { id: string; name: string; color: number }[] {
  const eligible = eligibleEntrants(t);
  if (!eligible.length) return [];
  const best = Math.max(...eligible.map((e) => t.points.get(e.id) ?? 0));
  return eligible.filter((e) => (t.points.get(e.id) ?? 0) === best);
}

/**
 * The standings as they go on the wire: best first, everybody who ever entered
 * included, and places worked out over the entrants still in contention only —
 * a departed row keeps its points, so the table still explains itself, but not
 * a place, because it is not racing anybody any more.
 */
function tournamentView(room: Room): TournamentView | null {
  const t = room.tournament;
  if (!t) return null;
  // One row per side: each entrant on their own, or — in a team cup — every
  // entrant of a colour together, in the order they entered.
  const sides: { id: string; name: string; color: number }[][] = [];
  for (const e of t.entrants) {
    const side = t.teamMode ? sides.find((g) => at(g, 0).color === e.color) : undefined;
    if (side) side.push(e);
    else sides.push([e]);
  }
  const standings: TournamentStanding[] = sides.map((members) => {
    // Every member banks the team's points, so they agree — except that a
    // member who has left stops banking. The team's figure is the most any
    // member has, which is what the ones still playing hold.
    const points = Math.max(...members.map((e) => t.points.get(e.id) ?? 0));
    const played = members.find((e) => t.gained.has(e.id));
    return {
      playerIds: members.map((e) => e.id),
      names: members.map((e) => e.name),
      color: at(members, 0).color,
      points,
      gained: played ? (t.gained.get(played.id) ?? null) : null,
      place: 0,
      // A team stays in contention while anybody on it is.
      gone: members.every((e) => t.gone.has(e.id)),
    };
  });
  standings.sort((a, b) => b.points - a.points);
  // Shared on equal points, and the place after a tie skips the seats the tie
  // used up — two players level on 5 are both 1st and the next one is 3rd.
  let place = 0;
  let seen = 0;
  let atPoints: number | null = null;
  for (const row of standings) {
    if (row.gone) continue;
    seen += 1;
    if (atPoints === null || row.points !== atPoints) {
      place = seen;
      atPoints = row.points;
    }
    row.place = place;
  }
  return {
    rounds: t.rounds,
    round: t.round,
    decider: t.decider,
    finished: t.finished,
    standings,
    championIds: [...t.championIds],
    // How long is left of it, measured from now — never the moment it lands, for
    // the same reason a seat's clock is shipped that way.
    nextIn: t.deadline === null ? null : Math.max(0, t.deadline - Date.now()),
  };
}

function roomView(room: Room): RoomView {
  return {
    code: room.code,
    hostId: room.hostId,
    status: room.status,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.socketId !== null,
      color: p.color,
      wins: p.wins,
      streak: p.streak,
    })),
    timeControlId: room.timeControl?.id ?? null,
    mapShapeId: room.mapShapeId,
    chaos: room.chaos,
    teamMode: room.teamMode,
    tournamentRounds: room.tournamentRounds,
    tournament: tournamentView(room),
    spectators: room.watchers.size,
  };
}

/**
 * Take what the running player has spent so far off their clock. Everything on
 * the wire is measured from the moment it is sent, so it has to be brought up to
 * date before anything carrying it goes out.
 */
function settleClock(room: Room): void {
  const clock = room.game?.clock;
  if (!clock) return;
  if (clock.running === null || room.clockSince === null) return;
  const now = Date.now();
  if (room.clockSince > now) {
    // Not started yet: the draw for who opens is on screen, or the move before
    // this one is still crossing the board. Nothing has been spent, but there
    // is less of the wait left than there was.
    clock.startsIn = room.clockSince - now;
    return;
  }
  clock.startsIn = 0;
  // One clock per team, whichever member is spending it.
  const team = clock.running;
  clock.remaining[team] = Math.max(0, at(clock.remaining, team) - (now - room.clockSince));
  room.clockSince = now;
}

function pausesOf(room: Room): PauseInfo[] {
  const list: PauseInfo[] = [];
  // The deadline is kept as a moment because that is what this side has to
  // compare against; what goes out is what is left of it, measured from now.
  const now = Date.now();
  for (const [playerId, entry] of room.disconnects) {
    const player = room.players.find((p) => p.id === playerId);
    list.push({
      playerId,
      playerName: player?.name ?? "?",
      remaining: Math.max(0, entry.deadline - now),
    });
  }
  return list;
}

/**
 * What is left of the server's refusal to accept moves, measured from now —
 * the same window `syncClock` holds a seat's clock over, and the same one the
 * board on screen is still playing a move out across. Sent to anyone arriving
 * at a board they have no move to work it out from. See `GameStarted.heldFor`.
 */
function heldFor(room: Room): number {
  return Math.max(0, room.clockHeldUntil - Date.now());
}

/**
 * Is the connection sitting in a seat actually still on the other end of it?
 *
 * Asked because "there is a socket in this seat" and "somebody is in this
 * chair" are not the same thing. A phone that loses its network does not get to
 * close its connection on the way out: the client notices at once and comes
 * back on a new one, while this side is still holding a socket that will not be
 * declared dead until its ping times out — the better part of a minute, and the
 * whole of it spent turning away the one person whose seat it is.
 *
 * A live client answers this in a round trip. Nothing else does, which is the
 * point: an unanswered probe is the only proof available that the far end has
 * gone, short of waiting for the ping.
 */
function answersProbe(holder: Socket): Promise<boolean> {
  return new Promise((resolve) => {
    holder.timeout(SEAT_PROBE_MS).emit("room:probe", (err: Error | null) => resolve(!err));
  });
}

/** The room's record for whoever is sitting in one of the game's seats. */
function seatHolder(room: Room, seat: number): RoomPlayer | undefined {
  const inSeat = room.game?.players[seat];
  return inSeat ? room.players.find((p) => p.id === inSeat.id) : undefined;
}

/** Nobody is being waited for any more, and no timer is still counting one down. */
function clearDisconnects(room: Room): void {
  for (const entry of room.disconnects.values()) clearTimeout(entry.timer);
  room.disconnects.clear();
}

/**
 * Why this token may not have its seat back, or null if it may.
 *
 * A seat lost to a dropped connection is always reclaimable, whatever the room
 * is doing. Mid-round or between rounds, knocked out or still playing, the chair
 * is theirs to walk back into — a closed tab, a backgrounded app and a lost
 * signal are all the same accident, and answering one of them with "the game
 * moved on without you" leaves the player watching from the outside and, in a
 * cup, struck out of it by the next deal.
 *
 * What a return does *not* do is undo the round. Whether the seat comes back to
 * life — as opposed to coming back grey, out of this game but in the room for
 * the next one — is decided where the seat is handed over, by `restorePlayer`
 * and the `mayRestore` guard above it in `room:rejoin`. That is the right place
 * for it: it can read the board, and it can hand back a seat without having to
 * turn the player away from the room to do it. Refusing here would be a far
 * blunter instrument, and the loophole it was guarding — dropping out of a turn
 * and reappearing once the board has moved in your favour — is closed just as
 * firmly by refusing to restore.
 *
 * So the one refusal left is the seat that was given up rather than lost. A
 * walkout is a decision and a kick has to stick; see `leftForGood`.
 *
 * Kept as a function for a single check because it is the named place both of
 * the asks in `room:rejoin` go through — before the probe and again after it,
 * since a host can kick during the wait.
 *
 * The refusals this used to make were what cost a cup entrant their seat for
 * refreshing between rounds: the client is deliberate about not arguing with a
 * refusal, so it threw its token away, and `nextRound` then struck out the seat
 * it found with nobody on the end of it. A player who touched nothing stayed in
 * the cup; one who reloaded the page was evicted from it. That is the shape of
 * every refusal added here, which is why there is only one.
 */
function rejoinRefusal(player: RoomPlayer): string | null {
  // Whatever the room is doing. They chose to give the seat up, or the host
  // took it off them, and no later board hands it back.
  if (player.leftForGood) return "You are out of this game";
  return null;
}

function gameUpdate(room: Room, partial: Omit<GameUpdate, "game" | "pauses" | "hostId">): GameUpdate {
  settleClock(room);
  // A grace period only ever holds up a game in progress, and there is no
  // longer one — so nobody is being waited for, and the list riding out with
  // this update says so. Here rather than at whichever path ended the game,
  // for the reason `rejoinRefusal` gives: there is no such single path. Left
  // running, one of these timers outlives its own game and fires
  // `resolveAbandon` into a finished board a minute later, announcing that
  // somebody walked out of a game that was already over — very often the player
  // who had just won it.
  const game = room.game;
  if (!game) throw new Error("a game update for a room with no game");
  if (game.phase === "ended") clearDisconnects(room);
  return {
    ...partial,
    game,
    pauses: pausesOf(room),
    hostId: room.hostId,
  };
}

export function registerHandlers(io: Server, socket: Socket): void {
  const broadcastRoom = (room: Room) => io.to(room.code).emit("room:update", roomView(room));

  /**
   * Bank the result the first time this game is decided, and tell the room.
   *
   * Guarded rather than placed at the one site that ends a game, because there
   * is no such site — and several of the paths that end one run in sequence off
   * a single event, so an unguarded version would count a win more than once.
   */
  function recordResult(room: Room): void {
    const game = room.game;
    if (game?.phase !== "ended" || room.resultRecorded) return;
    room.resultRecorded = true;
    // A round of a cup banks nothing on its own: it pays points, and the win and
    // the streak are settled once, over the whole cup.
    if (room.tournament) {
      recordRound(room, room.tournament, game);
      return;
    }
    // Everybody dropped and nobody took it — still a game none of them won, so
    // it breaks every streak going even though it banks no win. The winner is
    // a team, and every member of it takes the win — one of them, in
    // free-for-all.
    const winners = new Set(
      game.winner === null ? [] : at(game.teams, game.winner).members.map((m) => at(game.players, m).id),
    );
    for (const p of room.players) {
      if (winners.has(p.id)) {
        p.wins += 1;
        p.streak += 1;
      } else {
        p.streak = 0;
      }
    }
    // The room view is what carries the tally, and nothing else sends one
    // during a game — without this the new total does not exist on any client
    // until the host takes everyone back to the lobby. Sent even when nobody
    // won: the streaks that just went to zero are a change like any other.
    broadcastRoom(room);
  }

  /** Nothing is counting the leaderboard down any more. */
  function clearRoundTimer(room: Room): void {
    const t = room.tournament;
    if (!t) return;
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
    t.deadline = null;
  }

  /**
   * The leaderboard is up and the next board deals itself when it runs out.
   * Deliberately not host-gated: a cup must not stall because the host walked
   * away mid-round. `game:nextRound` is a way of skipping this wait, not a
   * second way of starting one.
   */
  function armRoundTimer(room: Room): void {
    const t = room.tournament;
    if (!t) return;
    clearRoundTimer(room);
    // The round is decided the moment the winning tap lands, but the cascade it
    // set off is still crossing the board — and the leaderboard is held back
    // until it has finished, because a result announced over a chain still in
    // flight is a result nobody saw coming. So the interval is counted from
    // when the board comes free rather than from now: `ROUND_INTERVAL_MS` is
    // twelve seconds of leaderboard, not twelve seconds that a long enough
    // finish can eat whole. A cascade longer than the interval used to deal the
    // next board over the top of the one that had just been decided.
    const held = Math.max(0, room.clockHeldUntil - Date.now());
    const wait = held + ROUND_INTERVAL_MS;
    t.deadline = Date.now() + wait;
    t.timer = setTimeout(() => {
      // The room may have been torn down while the leaderboard was up.
      if (rooms.get(room.code) === room) nextRound(room);
    }, wait);
  }

  /**
   * The cup is over. Exactly what a single game's result does, done once for the
   * whole cup: the champion takes a win and a streak, and everybody else's
   * streak goes to zero.
   *
   * More than one champion only from a decider that produced nobody — every
   * player in it walked out — in which case the tie stands and each of them
   * takes a trophy.
   */
  function finishCup(room: Room, champions?: string[]): void {
    const t = room.tournament;
    if (!t) return;
    clearRoundTimer(room);
    t.finished = true;
    t.championIds = champions ?? leadersOf(t).map((e) => e.id);
    const took = new Set(t.championIds);
    for (const p of room.players) {
      if (took.has(p.id)) {
        p.wins += 1;
        p.streak += 1;
      } else {
        p.streak = 0;
      }
    }
  }

  /**
   * A round of a cup has been decided: pay it out, then either count the
   * leaderboard down to the next board, deal a decider, or end the cup.
   */
  function recordRound(room: Room, t: Tournament, game: GameState): void {
    const places = placesInRound(game);
    if (t.decider) {
      // A decider settles the cup and the one trophy, nothing else. Paying it
      // out would break the tie numerically and the final table would stop
      // saying they ever finished level.
      t.gained = new Map();
    } else if (game.winner === null) {
      // Nobody won this one. A chaos board can be swept empty in a single beat
      // — a Quake takes a dot off every circle at once, and if the last of them
      // were all on one dot the whole grid goes with it — and `placesInRound`
      // then reads every seat still standing as sharing 1st, because sharing
      // 1st is exactly what surviving to the end normally means.
      //
      // It does not mean it here, so the round pays nothing at all rather than
      // paying two or three people a win apiece. That matches what a single
      // game already does with the same ending: `recordResult` banks no win
      // when `winner` is null, and breaks every streak going.
      t.gained = new Map();
    } else {
      // Places are per team; every member banks their team's.
      const gained = new Map<string, number>();
      game.players.forEach((p) => gained.set(p.id, pointsForPlace(at(places, p.team))));
      for (const [id, points] of gained) t.points.set(id, (t.points.get(id) ?? 0) + points);
      // Only the seats that were dealt into this round, so an entrant who was
      // not in it shows no figure rather than a nought they never played for.
      t.gained = gained;
    }

    if (t.decider) {
      // Every member of the side that took it; nobody survived it, and the tie
      // it was called to settle simply stands.
      const champions =
        game.winner === null
          ? leadersOf(t).map((e) => e.id)
          : at(game.teams, game.winner).members.map((m) => at(game.players, m).id);
      finishCup(room, champions);
    } else if (t.round < t.rounds && sidesIn(t, eligibleEntrants(t)) >= MIN_PLAYERS) {
      armRoundTimer(room);
    } else {
      const leaders = leadersOf(t);
      // Level at the top of the final table, with enough of them left to play
      // it out: sudden death, for the cup only. Between sides, never between
      // the members of one — a team is level with itself by construction.
      if (sidesIn(t, leaders) > 1) {
        t.decider = true;
        armRoundTimer(room);
      } else {
        finishCup(room);
      }
    }
    // The leaderboard, the medals and the banked trophy all ride in on this.
    broadcastRoom(room);
  }

  /**
   * Deal a board to these players. Shared by the host's Start and by the round
   * timer: everything a fresh board needs is the same either way, and it is not
   * a short list.
   */
  function dealRound(room: Room, field: RoomPlayer[]): void {
    // Nobody is being waited for on a board that no longer exists — a grace
    // period left running here would open the next round already paused.
    clearDisconnects(room);
    // Everyone gets their one pause back, and anyone the last round finished
    // with starts this one on the same terms as everybody else.
    for (const p of room.players) {
      p.paused = false;
      p.forfeited = false;
    }
    room.resultRecorded = false;
    // Shuffled, so the turn order is drawn rather than inherited from who
    // happened to arrive first — and the first seat opens, so the draw decides
    // the opening move too. `room.players` itself is left alone: it is join
    // order, and `reassignHost` hands the room on down it.
    //
    // In teams it is the order of the teams that is drawn, and then the order
    // each team's members rotate through its turns.
    let seated: RoomPlayer[];
    let teams: number[][] | undefined;
    if (room.teamMode) {
      const byColor = new Map<number, RoomPlayer[]>();
      for (const p of field) byColor.set(p.color, [...(byColor.get(p.color) ?? []), p]);
      const groups = shuffled([...byColor.values()]).map((g) => shuffled(g));
      seated = groups.flat();
      teams = [];
      let at = 0;
      for (const g of groups) {
        teams.push(g.map((_, i) => at + i));
        at += g.length;
      }
    } else {
      seated = shuffled(field);
    }
    room.game = createGame(
      seated.map((p) => ({ id: p.id, name: p.name, color: p.color })),
      // Every board this room deals is cut to the shape the room settled on and
      // played to the rules it settled on, this round and any after it — so a
      // cup's later rounds are the same game as its first.
      {
        shapeId: room.mapShapeId,
        chaos: room.chaos,
        ...(teams ? { teams, teamMode: true } : null),
      },
    );
    if (room.timeControl) {
      // One clock per team, so a pair does not bank twice a solo's thinking
      // time. One per seat in free-for-all, where every seat is a team.
      const { initialMs } = room.timeControl;
      room.game.clock = {
        remaining: room.game.teams.map(() => initialMs),
        running: null,
        startsIn: 0,
      };
    }
    // Everyone is about to watch the wheel decide who opens, and no board is
    // playable until it lands. Whoever it lands on should not be paying for it.
    room.clockHeldUntil = Date.now() + REVEAL_TOTAL_MS;
    // Before the snapshot goes out, so it says who has the clock and how long
    // they have before it starts — nobody has to be told again when it does.
    syncClock(room);
    const started: GameStarted = {
      game: room.game,
      pauses: [],
      hostId: room.hostId,
      // 0 to 1, from the same source as the shuffle. 2^30 buckets is far more
      // resolution than a wheel a few hundred pixels across can show.
      spin: randomInt(2 ** 30) / 2 ** 30,
      // The wheel, from the board's point of view: nothing may be played until
      // it lands, and this is how long that is. Read straight off the hold set
      // two lines up rather than restating `REVEAL_TOTAL_MS`, so the number the
      // client refuses taps over and the number the server refuses them over
      // cannot drift apart.
      heldFor: heldFor(room),
    };
    io.to(room.code).emit("game:started", started);
  }

  /**
   * The leaderboard's countdown has run out, or the host has skipped it: strike
   * out anyone who has not come back, then deal the next board — or, if the
   * field has collapsed, end the cup where it stands rather than throwing away
   * the rounds already played.
   */
  function nextRound(room: Room): void {
    const t = room.tournament;
    if (!t || t.finished) return;
    clearRoundTimer(room);
    // A connection that merely dropped is given until the next board is dealt to
    // come back, which is what lets a refresh survive a leaderboard. Past that
    // it is a departure like any other.
    for (const e of t.entrants) {
      const held = room.players.find((p) => p.id === e.id);
      if ((held?.socketId ?? null) === null) t.gone.add(e.id);
    }
    room.players = room.players.filter((p) => p.socketId !== null);
    reassignHost(room);
    // A decider is dealt to the tied leaders and nobody else; an ordinary round
    // to everyone still in contention and still here.
    const field = (t.decider ? leadersOf(t) : eligibleEntrants(t))
      .map((e) => room.players.find((p) => p.id === e.id))
      .filter((p): p is RoomPlayer => p !== undefined);
    // Counted in sides: two pairs are two sides, and a lone colour is nobody to
    // play against.
    if (sidesIn(t, field) < MIN_PLAYERS) {
      finishCup(room);
      broadcastRoom(room);
      scheduleEmptyCheck(room);
      return;
    }
    // A decider sits outside the count, so it does not advance it.
    if (!t.decider) t.round += 1;
    dealRound(room, field);
    broadcastRoom(room);
  }

  /**
   * Order matters: the game update goes out first, then the room update the
   * banked win rides in on. Both are needed before the overlay renders, and the
   * overlay is held back until the board has finished anyway.
   */
  const broadcastGame = (room: Room, update: GameUpdate) => {
    io.to(room.code).emit("game:update", update);
    recordResult(room);
  };

  function scheduleEmptyCheck(room: Room): void {
    const anyConnected = room.players.some((p) => p.socketId !== null);
    if (anyConnected) {
      if (room.emptyTimer) clearTimeout(room.emptyTimer);
      room.emptyTimer = null;
      return;
    }
    if (room.emptyTimer) return;
    room.emptyTimer = setTimeout(() => destroyRoom(room), EMPTY_ROOM_TTL_MS);
  }

  function destroyRoom(room: Room): void {
    clearDisconnects(room);
    if (room.hostHold) clearTimeout(room.hostHold.timer);
    room.hostHold = null;
    if (room.emptyTimer) clearTimeout(room.emptyTimer);
    if (room.clockTimer) clearTimeout(room.clockTimer);
    room.clockTimer = null;
    // The leaderboard's countdown outlives its own room otherwise, and deals a
    // round into one that has been cleared away.
    clearRoundTimer(room);
    room.watchers.clear();
    rooms.delete(room.code);
    /**
     * Anyone still listening is watching a game that no longer exists. Their
     * connection is perfectly healthy, so nothing else will ever tell them:
     * every other broadcast goes through a room that has just been deleted, and
     * a board left on screen with no way to move is indistinguishable from one
     * where nobody happens to be moving.
     *
     * In practice this only ever reaches spectators — the room is only torn down
     * once every seated player's socket has gone — which is exactly who needs it.
     */
    io.to(room.code).emit("room:closed");
  }

  /** Nobody holds the clock, and nothing is counting. */
  function haltClock(room: Room): void {
    settleClock(room);
    if (room.game?.clock) {
      room.game.clock.running = null;
      room.game.clock.startsIn = 0;
    }
    room.clockSince = null;
    if (room.clockTimer) clearTimeout(room.clockTimer);
    room.clockTimer = null;
  }

  /**
   * Hand the clock to whoever is on turn, or leave it stopped if nobody should
   * hold it: the game is over, or it is held up for somebody who dropped. Safe
   * after anything that moves the game on — whatever was running is banked
   * before the clock changes hands.
   */
  function syncClock(room: Room): void {
    haltClock(room);
    const game = room.game;
    const clock = game?.clock;
    if (!game || !clock) return;
    if (game.phase === "ended" || room.disconnects.size > 0) return;
    const seat = game.currentTurn;
    if (game.players[seat]?.status !== "active") return;
    // The team's clock, run by whichever member is on turn.
    const team = teamOf(game, seat);

    // The draw for who opens may still be on screen, and no board is playable
    // until it lands. The clock changes hands now so that everyone knows where
    // it has gone, but it does not begin to move until the wheel has stopped.
    const held = heldFor(room);
    clock.running = team;
    clock.startsIn = held;
    room.clockSince = Date.now() + held;
    room.clockTimer = setTimeout(
      () => {
        if (rooms.get(room.code) === room && room.game === game) flagPlayer(room, team);
      },
      held + at(clock.remaining, team),
    );
  }

  /**
   * Their time is up. They go the same way a player who walks out goes: their
   * circles turn grey where they stand, still on the board and still there to be
   * taken by whoever is left.
   *
   * It is the team's clock, so it is the whole team that goes — the one place a
   * partner does not carry on, since losing on time is a team loss.
   */
  function flagPlayer(room: Room, team: number): void {
    const game = room.game;
    if (game?.clock?.running !== team) return;
    haltClock(room);
    game.clock.remaining[team] = 0;
    if (game.phase === "ended" || game.teams[team]?.status !== "active") return;
    // Who was holding the clock when it ran out, for the table's toast.
    const seat = game.currentTurn;
    abandonTeam(game, team);
    // Out of time is out of the game, for every member. No grace was given here
    // and none is owed, so there is nothing a reconnect may hand back.
    for (const m of game.teams[team].members) {
      const flagged = seatHolder(room, m);
      if (flagged) flagged.forfeited = true;
    }
    // Dropping a team hands the turn on, and it may land on somebody who is
    // away with no grace left to come back on.
    dropAwayPlayers(room);
    reassignHost(room);
    syncClock(room);
    broadcastGame(room, gameUpdate(room, { reason: "timeout", abandonedPlayer: seat }));
    scheduleEmptyCheck(room);
  }

  function clearHostHold(room: Room, playerId: string): void {
    if (room.hostHold?.playerId !== playerId) return;
    clearTimeout(room.hostHold.timer);
    room.hostHold = null;
  }

  /** Out of the lobby for good. The room goes too if they were the last one in it. */
  function removeFromLobby(room: Room, playerId: string): void {
    clearHostHold(room, playerId);
    room.players = room.players.filter((p) => p.id !== playerId);
    if (room.players.length === 0) {
      destroyRoom(room);
      return;
    }
    reassignHost(room);
    broadcastRoom(room);
    scheduleEmptyCheck(room);
  }

  /**
   * Keep the host's seat warm, and let it go if they are still away a minute
   * later. Their chair, their colour and the room all stay put in the meantime.
   */
  function holdHostSeat(room: Room, playerId: string): void {
    clearHostHold(room, playerId);
    const timer = setTimeout(() => {
      room.hostHold = null;
      // The room may have been torn down while the seat was being held.
      if (rooms.get(room.code) !== room) return;
      removeFromLobby(room, playerId);
    }, HOST_HOLD_MS);
    room.hostHold = { playerId, timer };
  }

  function reassignHost(room: Room): void {
    if (room.players.some((p) => p.id === room.hostId && p.socketId !== null)) return;
    // A host whose seat is still being held keeps it. Handing the room on for
    // the length of a page refresh would cost them the controls permanently,
    // for an absence nobody else even noticed.
    if (room.hostHold?.playerId === room.hostId) return;
    const next = room.players.find((p) => p.socketId !== null);
    if (next) room.hostId = next.id;
  }

  function currentRoom(): Room | null {
    const code = socket.data.roomCode;
    return code ? (rooms.get(code) ?? null) : null;
  }

  function currentPlayerId(): string | null {
    return socket.data.playerId ?? null;
  }

  /**
   * A socket taking a new identity gives up the one it holds first, exactly as
   * if it had left. Without this its old seat keeps a live-looking socketId
   * forever: never marked disconnected, never dropped when its turn comes, and
   * holding its room open against the empty-room check.
   */
  function releaseCurrentMembership(): void {
    if (socket.data.roomCode === undefined && socket.data.playerId === undefined) return;
    handleDeparture(true);
  }

  /**
   * Drops anyone whose turn has come round while they are away and who has
   * already used up their one pause. Loops, because dropping a player hands
   * the turn on and the next one along may be away too.
   */
  function dropAwayPlayers(room: Room): number[] {
    const game = room.game;
    const dropped: number[] = [];
    if (!game) return dropped;
    while (game.phase !== "ended") {
      const seat = game.currentTurn;
      const inSeat = game.players[seat];
      if (inSeat?.status !== "active") break;
      const player = room.players.find((p) => p.id === inSeat.id);
      // Anyone inside their grace period is in `disconnects`, and the game is
      // paused for them, so they are never dropped here.
      if (player?.socketId !== null || room.disconnects.has(player.id)) break;
      abandonPlayer(game, seat);
      // The table has given up on them, and their turn has gone with it. Coming
      // back cannot undo that: a seat that could be dropped and reclaimed at
      // will is a way of passing, which this game does not have.
      player.forfeited = true;
      dropped.push(seat);
    }
    return dropped;
  }

  /** A disconnected player's grace period ended (timeout or host kick). */
  function resolveAbandon(room: Room, playerId: string): void {
    const entry = room.disconnects.get(playerId);
    if (entry) {
      clearTimeout(entry.timer);
      room.disconnects.delete(playerId);
    }
    const game = room.game;
    if (!game) return;
    const seat = seatOf(game, playerId);
    const onTurn = seat >= 0 && game.currentTurn === seat;
    if (seat >= 0) abandonPlayer(game, seat);
    // Their turn went with them, to another team — and until somebody moves the
    // board still reads as the one they left, so a rejoin would hand the seat
    // back live with the turn it just skipped already spent. The same rule as a
    // second drop reaching its turn in `dropAwayPlayers`: out for this game. A
    // partner taking the turn skips nothing, so a team keeps it forgiving.
    if (onTurn && game.phase !== "ended" && teamOf(game, game.currentTurn) !== teamOf(game, seat)) {
      const player = room.players.find((p) => p.id === playerId);
      if (player) player.forfeited = true;
    }
    // Dropping one player hands the turn to the next, who may be away as well.
    // Without this the turn can come to rest on somebody nobody can move for,
    // and the game stops dead with no way to restart it.
    dropAwayPlayers(room);
    reassignHost(room);
    // Nobody was being held up any more, so whoever is on turn starts counting.
    syncClock(room);
    broadcastGame(room, gameUpdate(room, { reason: "abandon", abandonedPlayer: seat }));
    scheduleEmptyCheck(room);
  }

  socket.on("room:create", (payload, cb) => {
    if (typeof cb !== "function") return;
    releaseCurrentMembership();
    const room: Room = {
      code: makeCode(),
      hostId: "",
      status: "lobby",
      players: [],
      game: null,
      moves: 0,
      disconnects: new Map(),
      hostHold: null,
      emptyTimer: null,
      timeControl: null,
      mapShapeId: DEFAULT_SHAPE_ID,
      chaos: false,
      teamMode: false,
      tournamentRounds: null,
      tournament: null,
      clockSince: null,
      clockTimer: null,
      clockHeldUntil: 0,
      watchers: new Set(),
      resultRecorded: false,
    };
    const player: RoomPlayer = {
      id: randomUUID(),
      token: randomUUID(),
      name: cleanName(payload?.name, "Player 1"),
      socketId: socket.id,
      color: firstFreeColor([]),
      leftAtMove: null,
      paused: false,
      forfeited: false,
      leftForGood: false,
      wins: 0,
      streak: 0,
    };
    room.players.push(player);
    room.hostId = player.id;
    rooms.set(room.code, room);
    void socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    cb({ ok: true, code: room.code, playerId: player.id, token: player.token, room: roomView(room) });
  });

  socket.on("room:join", (payload, cb) => {
    if (typeof cb !== "function") return;
    const code = typeof payload?.code === "string" ? payload.code.trim().toUpperCase() : "";
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: "Room not found" });
    // Not a dead end any more: the client sees the flag and offers to watch.
    if (room.status !== "lobby") {
      return cb({ ok: false, inProgress: true, error: "That game has already started" });
    }
    if (room.players.length >= MAX_PLAYERS) return cb({ ok: false, error: "Room is full (8 players max)" });
    releaseCurrentMembership();
    // The seat given up may have been the last one here, taking the room with it.
    if (rooms.get(code) !== room) return cb({ ok: false, error: "Room not found" });
    const player: RoomPlayer = {
      id: randomUUID(),
      token: randomUUID(),
      name: cleanName(payload?.name, `Player ${room.players.length + 1}`),
      socketId: socket.id,
      // Whatever is going spare, so joining takes one tap; they can swap it in
      // the lobby afterwards.
      color: firstFreeColor(room.players.map((p) => p.color)),
      leftAtMove: null,
      paused: false,
      forfeited: false,
      leftForGood: false,
      wins: 0,
      streak: 0,
    };
    room.players.push(player);
    void socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    scheduleEmptyCheck(room);
    broadcastRoom(room);
    cb({ ok: true, code: room.code, playerId: player.id, token: player.token, room: roomView(room) });
  });

  // What is behind a code, without committing to anything. Lets a client
  // arriving by invite link decide between joining the lobby and watching a
  // game that is already under way.
  socket.on("room:lookup", (payload, cb) => {
    if (typeof cb !== "function") return;
    const code = typeof payload?.code === "string" ? payload.code.trim().toUpperCase() : "";
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: "Room not found" });
    cb({ ok: true, code: room.code, status: room.status });
  });

  // Watch a game without taking a seat. Spectators sit in the same broadcast
  // channel as the players, so every update reaches them for free; they have
  // no player record, which is what keeps them out of everything else — moves,
  // hosting, pauses, and the empty-room check all go through one.
  socket.on("room:spectate", (payload, cb) => {
    if (typeof cb !== "function") return;
    const code = typeof payload?.code === "string" ? payload.code.trim().toUpperCase() : "";
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: "Room not found" });
    if (room.status !== "ingame" || !room.game) {
      return cb({ ok: false, error: "Nothing to watch — the game has not started" });
    }
    releaseCurrentMembership();
    void socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = undefined;
    room.watchers.add(socket.id);
    // Arriving part-way through somebody's turn: bring the clocks up to now, or
    // they would start watching a turn that began minutes ago from the top.
    settleClock(room);
    cb({
      ok: true,
      code: room.code,
      room: roomView(room),
      game: room.game,
      pauses: pausesOf(room),
      hostId: room.hostId,
      // Same again for a watcher arriving part-way through a move: the board
      // they are handed is the one the cascade has already finished on, and it
      // must not come alive until that cascade would have.
      heldFor: heldFor(room),
    });
    // After the ack, not before: this reaches the arrival too, and until their
    // own reply has landed they do not yet know they are watching — so the
    // update would be read as though they were sitting at the table.
    broadcastRoom(room);
  });

  socket.on("room:rejoin", async (payload, cb) => {
    if (typeof cb !== "function") return;
    const code = typeof payload?.code === "string" ? payload.code.trim().toUpperCase() : "";
    const room = rooms.get(code);
    // By token, never by player id. The id is how a seat is named to everyone
    // at the table — it goes out in every room update, in every game update,
    // and in the snapshot a spectator is handed — so a seat that answers to one
    // is a seat anyone watching can take the moment its owner's phone sleeps.
    const token = typeof payload?.token === "string" ? payload.token : "";
    const player = token ? room?.players.find((p) => p.token === token) : undefined;
    if (!room || !player) return cb({ ok: false, error: "Room not found" });
    // Before anything is touched, and in particular before the probe below has
    // emptied the chair on this claim's behalf. A refusal that has already put
    // the seat down cannot pick it up again: it returns without the broadcast,
    // the empty-room check or the lobby removal an ordinary departure runs, and
    // the connection it hung up on cannot cover for it either — its own
    // departure is a deliberate no-op once the seat has stopped pointing at it.
    // The room was left with a seat nobody is in that everybody still reads as
    // connected, so nothing ever emptied it and it stayed in memory, holding
    // its code, for the life of the process.
    const refusal = rejoinRefusal(player);
    if (refusal) return cb({ ok: false, error: refusal });
    // The connection asking is already the one in the chair. A client asks on
    // every fresh connection, and a tab whose connect effect runs twice asks
    // twice on the same one, so this is an ordinary question with an ordinary
    // answer: yes, still yours. What must not run for it is the probe — which
    // would knock at our own door, wait out the timeout for a reply we are too
    // busy to send, and hang up on us — or `releaseCurrentMembership`, which is
    // an explicit departure and would forfeit the very seat being asked about.
    // Everything else below is idempotent for a seat that is already ours.
    const alreadyOurs = player.socketId === socket.id;
    if (player.socketId !== null && !alreadyOurs) {
      const heldBy = player.socketId;
      const holder = io.sockets.sockets.get(heldBy);
      if (holder && (await answersProbe(holder))) {
        // Somebody really is sitting there. Flagged so the client knows the
        // seat is alive and held, not lost — it must not throw away the session
        // the other tab is still using.
        return cb({ ok: false, alreadyConnected: true, error: "Already connected in another tab" });
      }
      // Nothing answered, so what was holding the seat is a socket and not a
      // person: this is the same client coming back on a new connection, and
      // the token it is holding is the only claim to that seat there is.
      //
      // Waiting on the probe is real time, and the room may not have survived
      // it — everybody else could have walked out and taken it with them.
      if (rooms.get(code) !== room || !room.players.includes(player)) {
        return cb({ ok: false, error: "Room not found" });
      }
      // The seat may also have changed hands while this was asking after it —
      // two tabs reconnecting together both find it held and both go and knock.
      // Whoever got there first has it, and this request is answering about a
      // connection that is no longer the one in the chair.
      //
      // Empty is not somebody else, though. The connection being asked after
      // can simply have gone in the meantime — closing the old tab is the
      // ordinary way to reach this — and then the seat is sitting in its grace
      // period with nobody in it, which is exactly the case the token is for.
      // Turning that away told the holder of a valid token that their own seat
      // was taken, and the client is deliberate about not arguing with that
      // answer, so it dropped them home and left the seat to be abandoned a
      // minute later with nothing trying to save it.
      //
      // The race this guard is really for is untouched: whoever got there
      // first is a socket id, not a null, so a second claimant still finds the
      // seat occupied and is still refused.
      // Read again on this side of the await: the seat can change hands while the
      // probe waits, which the narrowing from before it knows nothing about.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (player.socketId !== null && player.socketId !== heldBy) {
        return cb({ ok: false, alreadyConnected: true, error: "Already connected in another tab" });
      }
      // And the connection that asked may have gone in that time too — the
      // phone that dropped once drops again, the tab is closed, the refresh is
      // refreshed. Nothing below would notice: the seat would be handed to a
      // socket that has already said its only goodbye, so `socketId` would name
      // a connection that can never come up for air. The seat then reads as
      // occupied for good — `dropAwayPlayers` steps over it, no grace period is
      // pending because none was ever started, and with no clock to flag it the
      // turn can come to rest there and never leave. The room stops emptying
      // too, since something in it always looks connected.
      //
      // So leave the seat exactly as it is and let the ordinary machinery have
      // it. There is nobody left to answer, hence no `cb`.
      if (!socket.connected) return;
      // Asked again on the far side of the probe, and still before the seat is
      // put down: waiting on it is real time, and a game does not stop for it.
      // The board can have moved on, or the table given up on this seat, in the
      // seconds it took to knock — and a claim that was good when it arrived is
      // not one now.
      const moved = rejoinRefusal(player);
      if (moved) return cb({ ok: false, error: moved });
      // The seat lets go of the old connection before the connection is cut, so
      // that its departure is a no-op: `handleDeparture` only acts for a socket
      // the seat still points at, and this is one connection replacing another
      // rather than a player leaving the table.
      player.socketId = null;
      holder?.disconnect(true);
    }
    // Whether this seat is theirs to come back to was settled above, before the
    // probe and again after it; see `rejoinRefusal`. From here the seat is being
    // handed over.
    if (!alreadyOurs) releaseCurrentMembership();
    // Whether anything has happened since they went. Read before it is wiped
    // below: a seat is only handed back to life on a board that is exactly as
    // they left it, and never to somebody the table has already given up on —
    // otherwise dropping out and back in would be a way of skipping a turn.
    const unmoved = player.leftAtMove === null || player.leftAtMove === room.moves;
    const mayRestore = unmoved && !player.forfeited;
    player.socketId = socket.id;
    player.leftAtMove = null;
    // Back inside the minute: the seat that was being kept for them is theirs
    // again, and nothing about the room has moved on.
    clearHostHold(room, player.id);
    void socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    scheduleEmptyCheck(room);

    const entry = room.disconnects.get(player.id);
    if (entry) {
      clearTimeout(entry.timer);
      room.disconnects.delete(player.id);
    }
    // Their grace may already have run out and greyed their circles. If nothing
    // has happened since, hand them back; if the game moved on, they sit the
    // rest of it out in their own chair — grey, like anybody else knocked out —
    // and the next board deals them in.
    let restored = false;
    if (room.game) {
      const seat = seatOf(room.game, player.id);
      if (seat >= 0 && mayRestore) restored = restorePlayer(room.game, seat);
      // Turned away from a grey seat: the decision stands for the rest of this
      // game. Without this nothing remembers it — `leftAtMove` was wiped above
      // and the next departure stamps it with the current move — so a refresh,
      // a second rejoin or a second tab taking the seat would find it
      // "unmoved" and hand it back to life several moves late.
      if (seat >= 0 && !restored && at(room.game.players, seat).status === "abandoned") {
        player.forfeited = true;
      }
      // Play is about to resume. If the turn is sitting on somebody else who
      // is away, move past them rather than handing back a stuck board.
      dropAwayPlayers(room);
    }
    // The host may have gone while they were away, leaving hostId pointing at
    // nobody connected — and host-only controls unreachable for everyone.
    reassignHost(room);
    // Play is on again, so the clock is too — for whoever is on turn now, which
    // may well not be the player who just walked back in.
    syncClock(room);
    broadcastRoom(room);
    if (room.game) {
      broadcastGame(room, gameUpdate(room, { reason: "resume" }));
    }
    cb({
      ok: true,
      code: room.code,
      playerId: player.id,
      room: roomView(room),
      game: room.game,
      restored,
      pauses: pausesOf(room),
      // They may have walked back in on top of a cascade that was crossing the
      // board when they dropped. Their own board has no memory of it — this tab
      // may be a fresh page — so it is told what is left of it rather than
      // starting free and having its first tap refused.
      heldFor: heldFor(room),
    });
  });

  // Swapping colours in the lobby. Only ever between games: mid-game a colour
  // is how every circle on the board is read, so changing one would rewrite the
  // history of the game underneath everybody. In team mode picking a colour is
  // joining that team, so somebody else holding it is the point, not a clash.
  socket.on("room:color", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    const playerId = currentPlayerId();
    if (!room || !playerId) return reply({ ok: false, error: "Not in a room" });
    if (room.status !== "lobby") return reply({ ok: false, error: "The game has already started" });
    const player = room.players.find((p) => p.id === playerId);
    if (!player) return reply({ ok: false, error: "Not in a room" });
    const color = payload?.color;
    if (!isColorIndex(color)) return reply({ ok: false, error: "No such colour" });
    if (player.color === color) return reply({ ok: true });
    // Decided here rather than by the client's view of the lobby, which may be
    // a moment out of date — two people reaching for the same colour at once
    // both look free to themselves, and only one of them can have it.
    const holder = room.teamMode
      ? undefined
      : room.players.find((p) => p.id !== playerId && p.color === color);
    if (holder) return reply({ ok: false, error: `${holder.name} has that colour` });
    player.color = color;
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host setting the clock. Lobby only, like the colours: mid-game it would
  // rewrite a game already half played under one set of rules.
  socket.on("room:timeControl", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId)
      return reply({ ok: false, error: "Only the host can set the clock" });
    if (room.status !== "lobby") return reply({ ok: false, error: "The game has already started" });
    const id = payload?.id ?? null;
    const control = id === null ? null : timeControlById(id);
    if (id !== null && !control) return reply({ ok: false, error: "No such time control" });
    room.timeControl = control;
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host choosing the map. Lobby only, for the same reason as the clock:
  // recutting the board mid-game would rewrite one already half played. Unlike
  // the clock there is no null here — every board has a shape, and the square
  // one is a choice rather than the absence of one.
  socket.on("room:mapShape", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId)
      return reply({ ok: false, error: "Only the host can set the map" });
    if (room.status !== "lobby") return reply({ ok: false, error: "The game has already started" });
    const shape = mapShapeById(payload?.id);
    if (!shape) return reply({ ok: false, error: "No such map shape" });
    room.mapShapeId = shape.id;
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host turning chaos mode on or off. Lobby only, like the clock and the
  // map: switching it mid-game would change the rules of a game already half
  // played under the other set.
  socket.on("room:chaos", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId) {
      return reply({ ok: false, error: "Only the host can set chaos mode" });
    }
    if (room.status !== "lobby") return reply({ ok: false, error: "The game has already started" });
    room.chaos = payload?.on === true;
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host turning teams on or off. Lobby only, like chaos: it changes who is
  // playing against whom, and a game half played one way cannot become the
  // other. Turning it on moves nobody — everybody keeps a colour of their own
  // until they choose to share one. Turning it off has to undo any sharing,
  // since free-for-all is one colour per player: the earliest to join keeps a
  // shared colour, and everybody else on it is handed the first free one.
  socket.on("room:teams", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId) {
      return reply({ ok: false, error: "Only the host can set teams" });
    }
    if (room.status !== "lobby") return reply({ ok: false, error: "The game has already started" });
    room.teamMode = payload?.on === true;
    if (!room.teamMode) {
      // Join order, so the earliest joiner of each colour is met first and
      // keeps it. Eight colours and at most eight seats, so there is always a
      // free one to hand out.
      const kept = new Set<number>();
      for (const p of room.players) {
        if (!kept.has(p.color)) {
          kept.add(p.color);
          continue;
        }
        p.color = firstFreeColor(room.players.map((q) => q.color));
        kept.add(p.color);
      }
    }
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host setting the cup length. Lobby only, like the clock and the map:
  // turning a game already under way into a round of something would rewrite
  // what everybody sat down to play.
  socket.on("room:tournament", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId) {
      return reply({ ok: false, error: "Only the host can set the tournament" });
    }
    if (room.status !== "lobby") return reply({ ok: false, error: "The game has already started" });
    const rounds = payload?.rounds ?? null;
    if (rounds !== null && !isRoundCount(rounds)) {
      return reply({ ok: false, error: "No such tournament length" });
    }
    room.tournamentRounds = rounds;
    broadcastRoom(room);
    reply({ ok: true });
  });

  socket.on("game:start", (cb) => {
    const room = currentRoom();
    const reply = typeof cb === "function" ? cb : () => undefined;
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId) return reply({ ok: false, error: "Only the host can start" });
    if (room.status !== "lobby") return reply({ ok: false, error: "Game already started" });
    // No seat can be under a hold here: only the host's is ever held, only the
    // host can start, and their hold is let go the moment they are back. So
    // everyone dealt in is present, and no turn can land on an empty chair.
    if (room.players.length < MIN_PLAYERS) return reply({ ok: false, error: "Need at least 2 players" });
    // A colour is a team, so one colour is one side with nobody to play. Every
    // colour distinct is simply free-for-all.
    if (room.teamMode) {
      const sizes = new Map<number, number>();
      for (const p of room.players) sizes.set(p.color, (sizes.get(p.color) ?? 0) + 1);
      if (sizes.size < 2) return reply({ ok: false, error: "Pick at least two teams" });
      // Only even splits. Every team places as many openings as the biggest one
      // has members, so an uneven split asks for more openings than there are
      // players — a 4v1v1v1v1 wants twenty — and the largest board cannot space
      // that many out: placement would hand the turn to a team with no legal
      // square left and stop there. Even teams place exactly one opening per
      // player, as free-for-all does, and that always fits.
      if (new Set(sizes.values()).size > 1) {
        return reply({ ok: false, error: "Teams must be the same size" });
      }
    }
    room.status = "ingame";
    // A cup, if the host asked for one. Everybody in the room at the moment the
    // first board is dealt is an entrant, and nobody joins one part way through.
    // Deliberately not `wins` or `streak`: those are the things that carry
    // between games in a room, and `recordResult` is the only place either is
    // ever written.
    room.tournament =
      room.tournamentRounds === null
        ? null
        : {
            rounds: room.tournamentRounds,
            teamMode: room.teamMode,
            round: 1,
            entrants: room.players.map((p) => ({ id: p.id, name: p.name, color: p.color })),
            points: new Map(room.players.map((p) => [p.id, 0])),
            gained: new Map(),
            gone: new Set(),
            decider: false,
            finished: false,
            championIds: [],
            timer: null,
            deadline: null,
          };
    // Being out of a game is only ever out of that game — and a player timed
    // out of the last one is still sitting right here, so this is not something
    // leaving the room takes care of on its own; see `dealRound`.
    dealRound(room, room.players);
    // The cup that was just built rides in on this, and nothing else would carry
    // it until the first round ended — which is what the room tag reads its
    // `Round 1/3` off. `nextRound` broadcasts after its own deal for the same
    // reason.
    broadcastRoom(room);
    reply({ ok: true });
  });

  /**
   * The host skipping the wait between rounds. Refused unless a leaderboard is
   * actually counting down: this is a way of cutting that short, not a second
   * way of dealing a board.
   */
  socket.on("game:nextRound", (cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId) {
      return reply({ ok: false, error: "Only the host can start the next round" });
    }
    if (!room.tournament?.timer) return reply({ ok: false, error: "No round is waiting" });
    nextRound(room);
    reply({ ok: true });
  });

  socket.on("game:move", (payload, cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    const playerId = currentPlayerId();
    if (!room?.game || !playerId) return reply({ ok: false, error: "Not in a game" });
    if (room.disconnects.size > 0) return reply({ ok: false, error: "Game is paused" });
    // Nothing may be played onto a board that is still showing something —
    // the draw for who opens, or the move before this one crossing it. Their
    // own board already refuses, so a well-behaved client never arrives here
    // early: it only sends once its own animation is over, which is a round
    // trip later than this expires. Turning that into a rule rather than a
    // convention is what stops a modified client rushing the table, cutting
    // everybody else's animation short from under them.
    if (Date.now() < room.clockHeldUntil) {
      return reply({ ok: false, error: "The board is still busy" });
    }
    const seat = seatOf(room.game, playerId);
    const r = Number(payload?.r);
    const c = Number(payload?.c);
    if (!Number.isInteger(r) || !Number.isInteger(c)) return reply({ ok: false, error: "Bad move" });
    // Their thinking time comes off before the move lands, so it is charged
    // against when they played rather than when the rest of this finished.
    settleClock(room);
    // The randomness chaos mode needs, handed in rather than taken: the rules
    // stay a pure function of their input, and `randomInt`'s one-argument form
    // is exactly the [0, n) this wants. Both are ignored outright when the room
    // is not playing chaos mode.
    const outcome = applyMove(room.game, seat, r, c, { rand: randomInt, chaos: CHAOS_RULES });
    if (!outcome.ok) return reply({ ok: false, error: outcome.error });
    // Anyone who dropped out before this point has now missed something, so
    // their seat can no longer be handed back to them alive — they may still
    // walk back into it, grey, and play the next board.
    room.moves += 1;
    // A finished move buys its increment back — banked to the team's clock.
    if (room.game.clock && room.timeControl) {
      const team = teamOf(room.game, seat);
      room.game.clock.remaining[team] = at(room.game.clock.remaining, team) + room.timeControl.incrementMs;
    }
    // The turn has moved on and may have landed on someone who is away for the
    // second time. Fold that into this same update: a separate one would
    // arrive mid-animation and cut the move short on every client.
    const dropped = dropAwayPlayers(room);
    // A cascade takes seconds to cross the board, and nothing may be played
    // while it does — so the seat receiving the turn is locked out of it. Their
    // clock waits for exactly as long as their screen makes them wait. Before
    // `syncClock`, which is what reads this.
    //
    // Never brought forward, only pushed back. Whatever is already being waited
    // for has to be seen out: a move landing inside the opening draw would
    // otherwise replace the rest of the wheel with its own shorter wait, and
    // charge the next player for the end of an animation they are still
    // watching. The check above makes that unreachable from a socket; this
    // makes it untrue rather than merely unreachable.
    //
    // A power-up firing is a beat of the move too, and a longer one than a
    // wave, so the two are counted apart — the seat receiving the turn is
    // locked out of those beats exactly as it is out of the cascade.
    const shown = outcome.steps;
    const waves = shown.filter((s) => !s.effect).length;
    room.clockHeldUntil = Math.max(room.clockHeldUntil, Date.now() + moveShowMs(waves, shown.length - waves));
    syncClock(room);
    broadcastGame(
      room,
      gameUpdate(room, {
        reason: "move",
        move: {
          playerIndex: seat,
          tap: outcome.tap,
          steps: outcome.steps,
          callouts: outcome.callouts,
          // Already in the grid this update carries; here so the board knows
          // which square is new and can land the marker on it.
          ...(outcome.drop ? { drop: outcome.drop } : null),
        },
        ...(dropped.length ? { abandonedPlayer: dropped[0] } : null),
      }),
    );
    reply({ ok: true });
  });

  socket.on("room:kick", (payload) => {
    const room = currentRoom();
    if (room?.hostId !== currentPlayerId()) return;
    const target = room.players.find((p) => p.id === payload?.playerId);
    if (!target || target.id === room.hostId) return;
    if (room.status === "lobby") {
      if (target.socketId) {
        io.to(target.socketId).emit("room:kicked");
        void io.sockets.sockets.get(target.socketId)?.leave(room.code);
      }
      // Works on a seat still being held for someone too — that is the host's
      // way of not waiting out the minute.
      removeFromLobby(room, target.id);
    } else if (room.disconnects.has(target.id)) {
      // In-game kick is only for players stuck in the reconnect grace period.
      // Unlike that grace simply running out, this is the host removing
      // somebody, and it has to stick. Without the forfeit the seat still
      // passes every test in `room:rejoin` — nothing has moved, so
      // `leftAtMove` is still `room.moves` — and they are back in their chair
      // seconds later. A second kick could not touch them either: resolving
      // the abandon takes them out of `room.disconnects`, and this branch with
      // it.
      target.forfeited = true;
      // The host removing somebody is not the game putting them out, and it has
      // to outlive the game the way a walkout does — otherwise the next board
      // deals them straight back in.
      target.leftForGood = true;
      // Out of the game is out of the cup: struck now rather than at the next
      // deal, so the leaderboard greys them the moment the host does it.
      room.tournament?.gone.add(target.id);
      resolveAbandon(room, target.id);
    }
  });

  /**
   * Tear the game down and put the room back in the lobby. Shared by the host's
   * "Back to lobby" at the end of a game and by an abort during placement: what
   * has to be undone is the same either way, and it is not a short list.
   */
  function returnToLobby(room: Room): void {
    haltClock(room);
    // Whoever was still being waited for is being waited for in a game that no
    // longer exists. A grace period left running here outlives its own game:
    // `room.disconnects` is what says a room is held up, so the next game would
    // begin already paused for somebody who is not even in it — refusing every
    // move, with nothing on anyone's screen to say why.
    clearDisconnects(room);
    // The cup goes with the board. `room.tournamentRounds` deliberately does
    // not: it is the host's lobby setting, and it should still be selected when
    // they get back there.
    clearRoundTimer(room);
    room.tournament = null;
    room.status = "lobby";
    room.game = null;
    room.clockHeldUntil = 0;
    room.players = room.players.filter((p) => p.socketId !== null);
    reassignHost(room);
    broadcastRoom(room);
  }

  socket.on("game:playAgain", () => {
    const room = currentRoom();
    if (room?.hostId !== currentPlayerId()) return;
    if (room.status !== "ingame" || room.game?.phase !== "ended") return;
    // Mid-cup this is the button between two rounds, and it must not be a way
    // out of a cup somebody is losing. Only the final card offers it.
    if (room.tournament && !room.tournament.finished) return;
    returnToLobby(room);
  });

  /**
   * The host calling the game off. Only while the openings are still going down:
   * once everyone has placed, the board is a game in progress and pulling it out
   * from under the table would be a way to wipe a game you are losing.
   *
   * `room.moves` is deliberately left where it is — it is a counter that must
   * never repeat a value, and the placement taps that raised it are gone along
   * with everybody's `leftAtMove`, filtered out with the players holding it.
   */
  socket.on("game:abort", (cb) => {
    const reply = typeof cb === "function" ? cb : () => undefined;
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: "Not in a room" });
    if (currentPlayerId() !== room.hostId) {
      return reply({ ok: false, error: "Only the host can abort" });
    }
    if (room.status !== "ingame" || room.game?.phase !== "placement") {
      return reply({ ok: false, error: "The game is already under way" });
    }
    // A cup is callable off only while its first round's openings are going
    // down. After that there are results on the table, and pulling it out from
    // under everybody would be a way to wipe a cup you are losing.
    if (room.tournament && room.tournament.round !== 1) {
      return reply({ ok: false, error: "The tournament is already under way" });
    }
    // Before the room update, so the toast is already up as the lobby appears.
    // Not to the host: they know what they just did. Broadcast rather than sent
    // seat by seat, so it reaches the watchers too — their board vanishes for
    // the same reason and wants the same explanation.
    socket.broadcast.to(room.code).emit("room:aborted");
    returnToLobby(room);
    reply({ ok: true });
  });

  socket.on("room:leave", () => handleDeparture(true));
  socket.on("disconnect", () => handleDeparture(false));

  function handleDeparture(explicit: boolean): void {
    const room = currentRoom();
    const playerId = currentPlayerId();
    socket.data.roomCode = undefined;
    socket.data.playerId = undefined;
    if (!room) return;
    if (!playerId) {
      // A spectator: never seated, so the game does not change — they just
      // stop receiving broadcasts. The room tag says how many are watching,
      // though, so the table is told one fewer.
      if (explicit) void socket.leave(room.code);
      if (room.watchers.delete(socket.id)) broadcastRoom(room);
      return;
    }
    const player = room.players.find((p) => p.id === playerId);
    if (player?.socketId !== socket.id) return;
    player.socketId = null;
    // Remember the board they walked away from, so a return can be checked
    // against it.
    player.leftAtMove = room.moves;
    if (explicit) void socket.leave(room.code);

    if (room.status === "lobby") {
      // A host who simply went away has most likely refreshed the page, and
      // the room goes with them — so their seat waits a minute rather than the
      // room closing in the second they are gone. Anybody else is just gone:
      // there is nothing of the room in their seat, and if they meant to come
      // back the room is still there to be walked into.
      if (explicit || playerId !== room.hostId) {
        removeFromLobby(room, playerId);
        return;
      }
      holdHostSeat(room, playerId);
      broadcastRoom(room);
      scheduleEmptyCheck(room);
      return;
    }

    // Walking out of a round is walking out of the cup: their points stand, and
    // their row stays on the leaderboard greyed, but they cannot win it. Only an
    // explicit leave — a connection that merely dropped is struck at
    // `nextRound` if it has not come back by then, which is what lets a refresh
    // survive a leaderboard.
    //
    // Never once the cup is over. A finished table is the announcement of a
    // result, and `tournamentView` skips `gone` rows when it hands out places —
    // so striking somebody out at this point promotes whoever was below them,
    // and the champion closing the final card would hand their own medal to the
    // runner-up on a screen still naming them the winner.
    if (explicit && room.tournament && !room.tournament.finished) {
      room.tournament.gone.add(playerId);
    }

    // In a game, by elimination: the lobby has been dealt with above.
    const game = room.game;
    if (!game) return;
    const seat = seatOf(game, playerId);
    const inPlay = seat >= 0 && at(game.players, seat).status === "active" && game.phase !== "ended";

    if (inPlay && explicit) {
      // Leaving on purpose: no grace period, circles go grey immediately, and
      // no way back into this game. Walking out is a decision, and the turn is
      // handed on the moment it is made — so a seat that could be walked out of
      // and back into would be a free pass at whichever turn it was.
      abandonPlayer(game, seat);
      player.forfeited = true;
      // And not only out of this game: they gave the seat up rather than losing
      // it, so no board after this one hands it back either.
      player.leftForGood = true;
      // Abandoning hands the turn on, and it may have landed on somebody who
      // is away and out of grace — with no timer left to ever free it.
      dropAwayPlayers(room);
      reassignHost(room);
      syncClock(room);
      broadcastGame(room, gameUpdate(room, { reason: "abandon", abandonedPlayer: seat }));
    } else if (inPlay && !player.paused) {
      // First drop of the game: hold everything and give them 60s to come back.
      player.paused = true;
      const deadline = Date.now() + RECONNECT_MS;
      const timer = setTimeout(() => resolveAbandon(room, playerId), RECONNECT_MS);
      room.disconnects.set(playerId, { timer, deadline });
      // Nobody may move while the game is held up, so nobody's time runs. The
      // player on turn is not to be charged for someone else's connection.
      haltClock(room);
      broadcastGame(room, gameUpdate(room, { reason: "pause" }));
    } else if (inPlay) {
      // They have already had their pause. Nobody waits this time: play carries
      // on around them, and they only lose their circles once the turn reaches
      // them — which is immediately, if it is already theirs.
      const dropped = dropAwayPlayers(room);
      reassignHost(room);
      syncClock(room);
      if (dropped.length) {
        broadcastGame(room, gameUpdate(room, { reason: "abandon", abandonedPlayer: at(dropped, 0) }));
      }
    } else {
      reassignHost(room);
    }
    broadcastRoom(room);
    scheduleEmptyCheck(room);
  }
}
