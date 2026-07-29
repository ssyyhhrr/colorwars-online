import { randomInt, randomUUID } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { firstFreeColor, isColorIndex } from '../shared/colors';
import {
  MAX_PLAYERS,
  MIN_PLAYERS,
  abandonPlayer,
  applyMove,
  createGame,
  restorePlayer,
  seatOf,
} from '../shared/game';
import { timeControlById } from '../shared/timeControls';
import { DEFAULT_SHAPE_ID, mapShapeById } from '../shared/mapShapes';
import { REVEAL_TOTAL_MS, moveShowMs } from '../shared/timing';
import type { RoomFacts } from './preview';
import type {
  GameStarted,
  GameState,
  GameUpdate,
  PauseInfo,
  RoomView,
  TimeControl,
} from '../shared/types';

const RECONNECT_MS = 60_000;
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
const EMPTY_ROOM_TTL_MS = Number(process.env.COLORWARS_EMPTY_ROOM_MS) || 5 * 60_000;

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
   * Index into PLAYER_COLORS. Handed out on arrival and swappable in the lobby,
   * but never shared: this is the one thing the room keeps unique across
   * players, so it is settled here rather than worked out by each client.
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
   */
  forfeited: boolean;
  /** Games won in this room. Reset by nothing; it goes when the seat goes. */
  wins: number;
  /** Games won in a row here. Any game they do not win puts it back to zero. */
  streak: number;
}

interface Room {
  code: string;
  hostId: string;
  status: 'lobby' | 'ingame';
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
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const room = rooms.get(code);
  if (!room) return null;
  const host = room.players.find((p) => p.id === room.hostId);
  // A room in the moment between its host leaving and the badge being handed
  // on. Nobody to name, so say nothing.
  if (!host) return null;
  return { code: room.code, hostName: host.name, started: room.status !== 'lobby' };
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode(): string {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += CODE_CHARS[randomInt(CODE_CHARS.length)];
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
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function cleanName(raw: unknown, fallback: string): string {
  const name = typeof raw === 'string' ? raw.trim().slice(0, 16) : '';
  return name || fallback;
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
  if (!clock || clock.running === null || room.clockSince === null) return;
  const now = Date.now();
  if (room.clockSince > now) {
    // Not started yet: the draw for who opens is on screen, or the move before
    // this one is still crossing the board. Nothing has been spent, but there
    // is less of the wait left than there was.
    clock.startsIn = room.clockSince - now;
    return;
  }
  clock.startsIn = 0;
  const seat = clock.running;
  clock.remaining[seat] = Math.max(0, clock.remaining[seat] - (now - room.clockSince));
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
      playerName: player?.name ?? '?',
      remaining: Math.max(0, entry.deadline - now),
    });
  }
  return list;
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

function gameUpdate(room: Room, partial: Omit<GameUpdate, 'game' | 'pauses' | 'hostId'>): GameUpdate {
  settleClock(room);
  return {
    ...partial,
    game: room.game!,
    pauses: pausesOf(room),
    hostId: room.hostId,
  };
}

export function registerHandlers(io: Server, socket: Socket): void {
  const broadcastRoom = (room: Room) => io.to(room.code).emit('room:update', roomView(room));

  /**
   * Bank the result the first time this game is decided, and tell the room.
   *
   * Guarded rather than placed at the one site that ends a game, because there
   * is no such site — and several of the paths that end one run in sequence off
   * a single event, so an unguarded version would count a win more than once.
   */
  function recordResult(room: Room): void {
    const game = room.game;
    if (!game || game.phase !== 'ended' || room.resultRecorded) return;
    room.resultRecorded = true;
    // Everybody dropped and nobody took it — still a game none of them won, so
    // it breaks every streak going even though it banks no win.
    const seated = game.winner === null ? null : game.players[game.winner];
    const winner = seated ? room.players.find((p) => p.id === seated.id) : undefined;
    for (const p of room.players) {
      if (p === winner) {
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

  /**
   * Order matters: the game update goes out first, then the room update the
   * banked win rides in on. Both are needed before the overlay renders, and the
   * overlay is held back until the board has finished anyway.
   */
  const broadcastGame = (room: Room, update: GameUpdate) => {
    io.to(room.code).emit('game:update', update);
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
    io.to(room.code).emit('room:closed');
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
    if (game.phase === 'ended' || room.disconnects.size > 0) return;
    const seat = game.currentTurn;
    if (game.players[seat]?.status !== 'active') return;

    // The draw for who opens may still be on screen, and no board is playable
    // until it lands. The clock changes hands now so that everyone knows where
    // it has gone, but it does not begin to move until the wheel has stopped.
    const held = Math.max(0, room.clockHeldUntil - Date.now());
    clock.running = seat;
    clock.startsIn = held;
    room.clockSince = Date.now() + held;
    room.clockTimer = setTimeout(() => {
      if (rooms.get(room.code) === room && room.game === game) flagPlayer(room, seat);
    }, held + clock.remaining[seat]);
  }

  /**
   * Their time is up. They go the same way a player who walks out goes: their
   * circles turn grey where they stand, still on the board and still there to be
   * taken by whoever is left.
   */
  function flagPlayer(room: Room, seat: number): void {
    const game = room.game;
    if (!game?.clock || game.clock.running !== seat) return;
    haltClock(room);
    game.clock.remaining[seat] = 0;
    if (game.phase === 'ended' || game.players[seat]?.status !== 'active') return;
    abandonPlayer(game, seat);
    // Out of time is out of the game. No grace was given here and none is owed,
    // so there is nothing a reconnect may hand back.
    const flagged = seatHolder(room, seat);
    if (flagged) flagged.forfeited = true;
    // Dropping one player hands the turn on, and it may land on somebody who is
    // away with no grace left to come back on.
    dropAwayPlayers(room);
    reassignHost(room);
    syncClock(room);
    broadcastGame(room, gameUpdate(room, { reason: 'timeout', abandonedPlayer: seat }));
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
    const code = socket.data.roomCode as string | undefined;
    return code ? rooms.get(code) ?? null : null;
  }

  function currentPlayerId(): string | null {
    return (socket.data.playerId as string | undefined) ?? null;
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
    while (game.phase !== 'ended') {
      const seat = game.currentTurn;
      const inSeat = game.players[seat];
      if (!inSeat || inSeat.status !== 'active') break;
      const player = room.players.find((p) => p.id === inSeat.id);
      // Anyone inside their grace period is in `disconnects`, and the game is
      // paused for them, so they are never dropped here.
      if (!player || player.socketId !== null || room.disconnects.has(player.id)) break;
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
    if (seat >= 0) abandonPlayer(game, seat);
    // Dropping one player hands the turn to the next, who may be away as well.
    // Without this the turn can come to rest on somebody nobody can move for,
    // and the game stops dead with no way to restart it.
    dropAwayPlayers(room);
    reassignHost(room);
    // Nobody was being held up any more, so whoever is on turn starts counting.
    syncClock(room);
    broadcastGame(room, gameUpdate(room, { reason: 'abandon', abandonedPlayer: seat }));
    scheduleEmptyCheck(room);
  }

  socket.on('room:create', (payload, cb) => {
    if (typeof cb !== 'function') return;
    releaseCurrentMembership();
    const room: Room = {
      code: makeCode(),
      hostId: '',
      status: 'lobby',
      players: [],
      game: null,
      moves: 0,
      disconnects: new Map(),
      hostHold: null,
      emptyTimer: null,
      timeControl: null,
      mapShapeId: DEFAULT_SHAPE_ID,
      clockSince: null,
      clockTimer: null,
      clockHeldUntil: 0,
      watchers: new Set(),
      resultRecorded: false,
    };
    const player: RoomPlayer = {
      id: randomUUID(),
      token: randomUUID(),
      name: cleanName(payload?.name, 'Player 1'),
      socketId: socket.id,
      color: firstFreeColor([]),
      leftAtMove: null,
      paused: false,
      forfeited: false,
      wins: 0,
      streak: 0,
    };
    room.players.push(player);
    room.hostId = player.id;
    rooms.set(room.code, room);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    cb({ ok: true, code: room.code, playerId: player.id, token: player.token, room: roomView(room) });
  });

  socket.on('room:join', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    // Not a dead end any more: the client sees the flag and offers to watch.
    if (room.status !== 'lobby') {
      return cb({ ok: false, inProgress: true, error: 'That game has already started' });
    }
    if (room.players.length >= MAX_PLAYERS) return cb({ ok: false, error: 'Room is full (8 players max)' });
    releaseCurrentMembership();
    // The seat given up may have been the last one here, taking the room with it.
    if (rooms.get(code) !== room) return cb({ ok: false, error: 'Room not found' });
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
      wins: 0,
      streak: 0,
    };
    room.players.push(player);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    scheduleEmptyCheck(room);
    broadcastRoom(room);
    cb({ ok: true, code: room.code, playerId: player.id, token: player.token, room: roomView(room) });
  });

  // What is behind a code, without committing to anything. Lets a client
  // arriving by invite link decide between joining the lobby and watching a
  // game that is already under way.
  socket.on('room:lookup', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    cb({ ok: true, code: room.code, status: room.status });
  });

  // Watch a game without taking a seat. Spectators sit in the same broadcast
  // channel as the players, so every update reaches them for free; they have
  // no player record, which is what keeps them out of everything else — moves,
  // hosting, pauses, and the empty-room check all go through one.
  socket.on('room:spectate', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    if (room.status !== 'ingame' || !room.game) {
      return cb({ ok: false, error: 'Nothing to watch — the game has not started' });
    }
    releaseCurrentMembership();
    socket.join(room.code);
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
    });
    // After the ack, not before: this reaches the arrival too, and until their
    // own reply has landed they do not yet know they are watching — so the
    // update would be read as though they were sitting at the table.
    broadcastRoom(room);
  });

  socket.on('room:rejoin', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    // By token, never by player id. The id is how a seat is named to everyone
    // at the table — it goes out in every room update, in every game update,
    // and in the snapshot a spectator is handed — so a seat that answers to one
    // is a seat anyone watching can take the moment its owner's phone sleeps.
    const token = typeof payload?.token === 'string' ? payload.token : '';
    const player = token ? room?.players.find((p) => p.token === token) : undefined;
    if (!room || !player) return cb({ ok: false, error: 'Room not found' });
    if (player.socketId !== null) {
      // Flagged so the client knows the seat is alive and held, not lost —
      // it must not throw away the session the other tab is still using.
      return cb({ ok: false, alreadyConnected: true, error: 'Already connected in another tab' });
    }
    // Their own seat, but not one there is any coming back to.
    if (player.forfeited) {
      return cb({ ok: false, error: 'You are out of this game' });
    }
    // The board has to be exactly as they left it. While the game is paused
    // for them nobody can move, so coming back inside the grace period always
    // works; once play has resumed without them, the first move shuts the door.
    if (player.leftAtMove !== null && player.leftAtMove !== room.moves) {
      return cb({ ok: false, error: 'The game moved on without you' });
    }

    releaseCurrentMembership();
    player.socketId = socket.id;
    player.leftAtMove = null;
    // Back inside the minute: the seat that was being kept for them is theirs
    // again, and nothing about the room has moved on.
    clearHostHold(room, player.id);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    scheduleEmptyCheck(room);

    const entry = room.disconnects.get(player.id);
    if (entry) {
      clearTimeout(entry.timer);
      room.disconnects.delete(player.id);
    }
    // Their grace may already have run out and greyed their circles. Nothing
    // has happened since, so hand them back.
    let restored = false;
    if (room.game) {
      const seat = seatOf(room.game, player.id);
      if (seat >= 0) restored = restorePlayer(room.game, seat);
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
      broadcastGame(room, gameUpdate(room, { reason: 'resume' }));
    }
    cb({
      ok: true,
      code: room.code,
      playerId: player.id,
      room: roomView(room),
      game: room.game,
      restored,
      pauses: pausesOf(room),
    });
  });

  // Swapping colours in the lobby. Only ever between games: mid-game a colour
  // is how every circle on the board is read, so changing one would rewrite the
  // history of the game underneath everybody.
  socket.on('room:color', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = currentRoom();
    const playerId = currentPlayerId();
    if (!room || !playerId) return reply({ ok: false, error: 'Not in a room' });
    if (room.status !== 'lobby') return reply({ ok: false, error: 'The game has already started' });
    const player = room.players.find((p) => p.id === playerId);
    if (!player) return reply({ ok: false, error: 'Not in a room' });
    const color = payload?.color;
    if (!isColorIndex(color)) return reply({ ok: false, error: 'No such colour' });
    if (player.color === color) return reply({ ok: true });
    // Decided here rather than by the client's view of the lobby, which may be
    // a moment out of date — two people reaching for the same colour at once
    // both look free to themselves, and only one of them can have it.
    const holder = room.players.find((p) => p.id !== playerId && p.color === color);
    if (holder) return reply({ ok: false, error: `${holder.name} has that colour` });
    player.color = color;
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host setting the clock. Lobby only, like the colours: mid-game it would
  // rewrite a game already half played under one set of rules.
  socket.on('room:timeControl', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: 'Not in a room' });
    if (currentPlayerId() !== room.hostId) return reply({ ok: false, error: 'Only the host can set the clock' });
    if (room.status !== 'lobby') return reply({ ok: false, error: 'The game has already started' });
    const id = payload?.id ?? null;
    const control = id === null ? null : timeControlById(id);
    if (id !== null && !control) return reply({ ok: false, error: 'No such time control' });
    room.timeControl = control;
    broadcastRoom(room);
    reply({ ok: true });
  });

  // The host choosing the map. Lobby only, for the same reason as the clock:
  // recutting the board mid-game would rewrite one already half played. Unlike
  // the clock there is no null here — every board has a shape, and the square
  // one is a choice rather than the absence of one.
  socket.on('room:mapShape', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: 'Not in a room' });
    if (currentPlayerId() !== room.hostId) return reply({ ok: false, error: 'Only the host can set the map' });
    if (room.status !== 'lobby') return reply({ ok: false, error: 'The game has already started' });
    const shape = mapShapeById(payload?.id);
    if (!shape) return reply({ ok: false, error: 'No such map shape' });
    room.mapShapeId = shape.id;
    broadcastRoom(room);
    reply({ ok: true });
  });

  socket.on('game:start', (cb) => {
    const room = currentRoom();
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!room) return reply({ ok: false, error: 'Not in a room' });
    if (currentPlayerId() !== room.hostId) return reply({ ok: false, error: 'Only the host can start' });
    if (room.status !== 'lobby') return reply({ ok: false, error: 'Game already started' });
    // No seat can be under a hold here: only the host's is ever held, only the
    // host can start, and their hold is let go the moment they are back. So
    // everyone dealt in is present, and no turn can land on an empty chair.
    if (room.players.length < MIN_PLAYERS) return reply({ ok: false, error: 'Need at least 2 players' });
    room.status = 'ingame';
    // Everyone gets their one pause back for the new game, and anyone the last
    // one finished with starts this one on the same terms as everybody else.
    // Being out of a game is only ever out of that game — and a player timed
    // out of the last one is still sitting right here, so this is not something
    // leaving the room takes care of on its own.
    for (const p of room.players) {
      p.paused = false;
      p.forfeited = false;
    }
    // Deliberately not `wins` or `streak`: those are the things that carry
    // between games in a room, and `recordResult` is the only place either is
    // ever written. This is only the flag saying this game's result is still
    // open.
    room.resultRecorded = false;
    // Shuffled, so the turn order is drawn rather than inherited from who
    // happened to arrive first — and seat 0 opens, so the draw decides the
    // opening move too. `room.players` itself is left alone: it is join order,
    // and `reassignHost` hands the room on down it.
    room.game = createGame(
      shuffled(room.players).map((p) => ({ id: p.id, name: p.name, color: p.color })),
      // Every board this room deals is cut to the shape the room settled on,
      // this game and any after it.
      { shapeId: room.mapShapeId },
    );
    if (room.timeControl) {
      room.game.clock = {
        remaining: room.game.players.map(() => room.timeControl!.initialMs),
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
    };
    io.to(room.code).emit('game:started', started);
    reply({ ok: true });
  });

  socket.on('game:move', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = currentRoom();
    const playerId = currentPlayerId();
    if (!room || !room.game || !playerId) return reply({ ok: false, error: 'Not in a game' });
    if (room.disconnects.size > 0) return reply({ ok: false, error: 'Game is paused' });
    // Nothing may be played onto a board that is still showing something —
    // the draw for who opens, or the move before this one crossing it. Their
    // own board already refuses, so a well-behaved client never arrives here
    // early: it only sends once its own animation is over, which is a round
    // trip later than this expires. Turning that into a rule rather than a
    // convention is what stops a modified client rushing the table, cutting
    // everybody else's animation short from under them.
    if (Date.now() < room.clockHeldUntil) {
      return reply({ ok: false, error: 'The board is still busy' });
    }
    const seat = seatOf(room.game, playerId);
    const r = Number(payload?.r);
    const c = Number(payload?.c);
    if (!Number.isInteger(r) || !Number.isInteger(c)) return reply({ ok: false, error: 'Bad move' });
    // Their thinking time comes off before the move lands, so it is charged
    // against when they played rather than when the rest of this finished.
    settleClock(room);
    const outcome = applyMove(room.game, seat, r, c);
    if (!outcome.ok) return reply({ ok: false, error: outcome.error });
    // Anyone who dropped out before this point has now missed something and
    // can no longer come back.
    room.moves += 1;
    // A finished move buys its increment back.
    if (room.game.clock && room.timeControl) {
      room.game.clock.remaining[seat] += room.timeControl.incrementMs;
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
    room.clockHeldUntil = Math.max(
      room.clockHeldUntil,
      Date.now() + moveShowMs(outcome.steps!.length),
    );
    syncClock(room);
    broadcastGame(
      room,
      gameUpdate(room, {
        reason: 'move',
        move: {
          playerIndex: seat,
          tap: outcome.tap!,
          steps: outcome.steps!,
          callouts: outcome.callouts ?? [],
        },
        ...(dropped.length ? { abandonedPlayer: dropped[0] } : null),
      }),
    );
    reply({ ok: true });
  });

  socket.on('room:kick', (payload) => {
    const room = currentRoom();
    if (!room || currentPlayerId() !== room.hostId) return;
    const target = room.players.find((p) => p.id === payload?.playerId);
    if (!target || target.id === room.hostId) return;
    if (room.status === 'lobby') {
      if (target.socketId) {
        io.to(target.socketId).emit('room:kicked');
        io.sockets.sockets.get(target.socketId)?.leave(room.code);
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
    room.status = 'lobby';
    room.game = null;
    room.clockHeldUntil = 0;
    room.players = room.players.filter((p) => p.socketId !== null);
    reassignHost(room);
    broadcastRoom(room);
  }

  socket.on('game:playAgain', () => {
    const room = currentRoom();
    if (!room || currentPlayerId() !== room.hostId) return;
    if (room.status !== 'ingame' || !room.game || room.game.phase !== 'ended') return;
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
  socket.on('game:abort', (cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = currentRoom();
    if (!room) return reply({ ok: false, error: 'Not in a room' });
    if (currentPlayerId() !== room.hostId) {
      return reply({ ok: false, error: 'Only the host can abort' });
    }
    if (room.status !== 'ingame' || !room.game || room.game.phase !== 'placement') {
      return reply({ ok: false, error: 'The game is already under way' });
    }
    // Before the room update, so the toast is already up as the lobby appears.
    // Not to the host: they know what they just did. Broadcast rather than sent
    // seat by seat, so it reaches the watchers too — their board vanishes for
    // the same reason and wants the same explanation.
    socket.broadcast.to(room.code).emit('room:aborted');
    returnToLobby(room);
    reply({ ok: true });
  });

  socket.on('room:leave', () => handleDeparture(true));
  socket.on('disconnect', () => handleDeparture(false));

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
      if (explicit) socket.leave(room.code);
      if (room.watchers.delete(socket.id)) broadcastRoom(room);
      return;
    }
    const player = room.players.find((p) => p.id === playerId);
    if (!player || player.socketId !== socket.id) return;
    player.socketId = null;
    // Remember the board they walked away from, so a return can be checked
    // against it.
    player.leftAtMove = room.moves;
    if (explicit) socket.leave(room.code);

    if (room.status === 'lobby') {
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

    const game = room.game!;
    const seat = seatOf(game, playerId);
    const inPlay = seat >= 0 && game.players[seat].status === 'active' && game.phase !== 'ended';

    if (inPlay && explicit) {
      // Leaving on purpose: no grace period, circles go grey immediately, and
      // no way back into this game. Walking out is a decision, and the turn is
      // handed on the moment it is made — so a seat that could be walked out of
      // and back into would be a free pass at whichever turn it was.
      abandonPlayer(game, seat);
      player.forfeited = true;
      // Abandoning hands the turn on, and it may have landed on somebody who
      // is away and out of grace — with no timer left to ever free it.
      dropAwayPlayers(room);
      reassignHost(room);
      syncClock(room);
      broadcastGame(room, gameUpdate(room, { reason: 'abandon', abandonedPlayer: seat }));
    } else if (inPlay && !player.paused) {
      // First drop of the game: hold everything and give them 60s to come back.
      player.paused = true;
      const deadline = Date.now() + RECONNECT_MS;
      const timer = setTimeout(() => resolveAbandon(room, playerId), RECONNECT_MS);
      room.disconnects.set(playerId, { timer, deadline });
      // Nobody may move while the game is held up, so nobody's time runs. The
      // player on turn is not to be charged for someone else's connection.
      haltClock(room);
      broadcastGame(room, gameUpdate(room, { reason: 'pause' }));
    } else if (inPlay) {
      // They have already had their pause. Nobody waits this time: play carries
      // on around them, and they only lose their circles once the turn reaches
      // them — which is immediately, if it is already theirs.
      const dropped = dropAwayPlayers(room);
      reassignHost(room);
      syncClock(room);
      if (dropped.length) {
        broadcastGame(room, gameUpdate(room, { reason: 'abandon', abandonedPlayer: dropped[0] }));
      }
    } else {
      reassignHost(room);
    }
    broadcastRoom(room);
    scheduleEmptyCheck(room);
  }
}
