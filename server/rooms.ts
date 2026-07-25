import { randomUUID } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import {
  MAX_PLAYERS,
  MIN_PLAYERS,
  abandonPlayer,
  applyMove,
  createGame,
  isEnded,
  seatOf,
  skipTurn,
} from '../shared/game';
import type { GameState, GameUpdate, PauseInfo, RoomView } from '../shared/types';

const TURN_MS = 30_000;
const RECONNECT_MS = 60_000;
const EMPTY_ROOM_TTL_MS = 5 * 60_000;

interface RoomPlayer {
  id: string;
  name: string;
  socketId: string | null;
}

interface Room {
  code: string;
  hostId: string;
  status: 'lobby' | 'ingame';
  players: RoomPlayer[];
  game: GameState | null;
  turnTimer: NodeJS.Timeout | null;
  turnDeadline: number | null;
  disconnects: Map<string, { timer: NodeJS.Timeout; deadline: number }>;
  emptyTimer: NodeJS.Timeout | null;
}

const rooms = new Map<string, Room>();

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode(): string {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    if (!rooms.has(code)) return code;
  }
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
    })),
  };
}

function pausesOf(room: Room): PauseInfo[] {
  const list: PauseInfo[] = [];
  for (const [playerId, entry] of room.disconnects) {
    const player = room.players.find((p) => p.id === playerId);
    list.push({ playerId, playerName: player?.name ?? '?', deadline: entry.deadline });
  }
  return list;
}

function gameUpdate(room: Room, partial: Omit<GameUpdate, 'game' | 'turnDeadline' | 'pauses' | 'hostId'>): GameUpdate {
  return {
    ...partial,
    game: room.game!,
    turnDeadline: room.turnDeadline,
    pauses: pausesOf(room),
    hostId: room.hostId,
  };
}

export function registerHandlers(io: Server, socket: Socket): void {
  const broadcastRoom = (room: Room) => io.to(room.code).emit('room:update', roomView(room));
  const broadcastGame = (room: Room, update: GameUpdate) => io.to(room.code).emit('game:update', update);

  function clearTurnTimer(room: Room): void {
    if (room.turnTimer) clearTimeout(room.turnTimer);
    room.turnTimer = null;
    room.turnDeadline = null;
  }

  function startTurnTimer(room: Room): void {
    clearTurnTimer(room);
    if (!room.game || room.game.phase === 'ended' || room.disconnects.size > 0) return;
    room.turnDeadline = Date.now() + TURN_MS;
    room.turnTimer = setTimeout(() => onTurnTimeout(room), TURN_MS);
  }

  function onTurnTimeout(room: Room): void {
    const game = room.game;
    if (!game || game.phase === 'ended') return;
    const skipped = game.currentTurn;
    skipTurn(game);
    if (isEnded(game)) {
      clearTurnTimer(room);
    } else {
      startTurnTimer(room);
    }
    broadcastGame(room, gameUpdate(room, { reason: 'skip', skippedPlayer: skipped }));
  }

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
    clearTurnTimer(room);
    for (const entry of room.disconnects.values()) clearTimeout(entry.timer);
    room.disconnects.clear();
    if (room.emptyTimer) clearTimeout(room.emptyTimer);
    rooms.delete(room.code);
  }

  function reassignHost(room: Room): void {
    if (room.players.some((p) => p.id === room.hostId && p.socketId !== null)) return;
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
    reassignHost(room);
    if (game.phase === 'ended') {
      clearTurnTimer(room);
    } else if (room.disconnects.size === 0) {
      startTurnTimer(room);
    }
    broadcastGame(room, gameUpdate(room, { reason: 'abandon', abandonedPlayer: seat }));
    scheduleEmptyCheck(room);
  }

  socket.on('room:create', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const room: Room = {
      code: makeCode(),
      hostId: '',
      status: 'lobby',
      players: [],
      game: null,
      turnTimer: null,
      turnDeadline: null,
      disconnects: new Map(),
      emptyTimer: null,
    };
    const player: RoomPlayer = {
      id: randomUUID(),
      name: cleanName(payload?.name, 'Player 1'),
      socketId: socket.id,
    };
    room.players.push(player);
    room.hostId = player.id;
    rooms.set(room.code, room);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    cb({ ok: true, code: room.code, playerId: player.id, room: roomView(room) });
  });

  socket.on('room:join', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    if (room.status !== 'lobby') return cb({ ok: false, error: 'That game has already started' });
    if (room.players.length >= MAX_PLAYERS) return cb({ ok: false, error: 'Room is full (8 players max)' });
    const player: RoomPlayer = {
      id: randomUUID(),
      name: cleanName(payload?.name, `Player ${room.players.length + 1}`),
      socketId: socket.id,
    };
    room.players.push(player);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    scheduleEmptyCheck(room);
    broadcastRoom(room);
    cb({ ok: true, code: room.code, playerId: player.id, room: roomView(room) });
  });

  socket.on('room:rejoin', (payload, cb) => {
    if (typeof cb !== 'function') return;
    const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    const player = room?.players.find((p) => p.id === payload?.playerId);
    if (!room || !player) return cb({ ok: false, error: 'Room not found' });
    if (player.socketId !== null) return cb({ ok: false, error: 'Already connected in another tab' });

    player.socketId = socket.id;
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    scheduleEmptyCheck(room);

    const entry = room.disconnects.get(player.id);
    if (entry) {
      clearTimeout(entry.timer);
      room.disconnects.delete(player.id);
    }
    if (room.status === 'ingame' && room.game && room.game.phase !== 'ended' && room.disconnects.size === 0 && !room.turnTimer) {
      startTurnTimer(room);
    }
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
      turnDeadline: room.turnDeadline,
      pauses: pausesOf(room),
    });
  });

  socket.on('game:start', (cb) => {
    const room = currentRoom();
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!room) return reply({ ok: false, error: 'Not in a room' });
    if (currentPlayerId() !== room.hostId) return reply({ ok: false, error: 'Only the host can start' });
    if (room.status !== 'lobby') return reply({ ok: false, error: 'Game already started' });
    if (room.players.length < MIN_PLAYERS) return reply({ ok: false, error: 'Need at least 2 players' });
    room.status = 'ingame';
    room.game = createGame(room.players.map((p) => ({ id: p.id, name: p.name })));
    startTurnTimer(room);
    io.to(room.code).emit('game:started', {
      game: room.game,
      turnDeadline: room.turnDeadline,
      pauses: [],
      hostId: room.hostId,
    });
    reply({ ok: true });
  });

  socket.on('game:move', (payload, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = currentRoom();
    const playerId = currentPlayerId();
    if (!room || !room.game || !playerId) return reply({ ok: false, error: 'Not in a game' });
    if (room.disconnects.size > 0) return reply({ ok: false, error: 'Game is paused' });
    const seat = seatOf(room.game, playerId);
    const r = Number(payload?.r);
    const c = Number(payload?.c);
    if (!Number.isInteger(r) || !Number.isInteger(c)) return reply({ ok: false, error: 'Bad move' });
    const outcome = applyMove(room.game, seat, r, c);
    if (!outcome.ok) return reply({ ok: false, error: outcome.error });
    if (room.game.phase === 'ended') {
      clearTurnTimer(room);
    } else {
      startTurnTimer(room);
    }
    broadcastGame(
      room,
      gameUpdate(room, {
        reason: 'move',
        move: { playerIndex: seat, tap: outcome.tap!, steps: outcome.steps! },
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
      room.players = room.players.filter((p) => p.id !== target.id);
      if (target.socketId) {
        io.to(target.socketId).emit('room:kicked');
        io.sockets.sockets.get(target.socketId)?.leave(room.code);
      }
      broadcastRoom(room);
    } else if (room.disconnects.has(target.id)) {
      // In-game kick is only for players stuck in the reconnect grace period.
      resolveAbandon(room, target.id);
    }
  });

  socket.on('game:playAgain', () => {
    const room = currentRoom();
    if (!room || currentPlayerId() !== room.hostId) return;
    if (room.status !== 'ingame' || !room.game || room.game.phase !== 'ended') return;
    room.status = 'lobby';
    room.game = null;
    clearTurnTimer(room);
    room.players = room.players.filter((p) => p.socketId !== null);
    reassignHost(room);
    broadcastRoom(room);
  });

  socket.on('room:leave', () => handleDeparture(true));
  socket.on('disconnect', () => handleDeparture(false));

  function handleDeparture(explicit: boolean): void {
    const room = currentRoom();
    const playerId = currentPlayerId();
    socket.data.roomCode = undefined;
    socket.data.playerId = undefined;
    if (!room || !playerId) return;
    const player = room.players.find((p) => p.id === playerId);
    if (!player || player.socketId !== socket.id) return;
    player.socketId = null;
    if (explicit) socket.leave(room.code);

    if (room.status === 'lobby') {
      room.players = room.players.filter((p) => p.id !== playerId);
      if (room.players.length === 0) {
        destroyRoom(room);
        return;
      }
      reassignHost(room);
      broadcastRoom(room);
      scheduleEmptyCheck(room);
      return;
    }

    const game = room.game!;
    const seat = seatOf(game, playerId);
    const inPlay = seat >= 0 && game.players[seat].status === 'active' && game.phase !== 'ended';

    if (inPlay && explicit) {
      // Leaving on purpose: no grace period, circles go grey immediately.
      const wasHost = room.hostId === playerId;
      abandonPlayer(game, seat);
      if (wasHost) reassignHost(room);
      if (game.phase === 'ended') {
        clearTurnTimer(room);
      } else if (room.disconnects.size === 0) {
        startTurnTimer(room);
      }
      broadcastGame(room, gameUpdate(room, { reason: 'abandon', abandonedPlayer: seat }));
    } else if (inPlay) {
      // Connection dropped: pause the game and give them 60s to come back.
      clearTurnTimer(room);
      const deadline = Date.now() + RECONNECT_MS;
      const timer = setTimeout(() => resolveAbandon(room, playerId), RECONNECT_MS);
      room.disconnects.set(playerId, { timer, deadline });
      broadcastGame(room, gameUpdate(room, { reason: 'pause' }));
    } else {
      reassignHost(room);
    }
    broadcastRoom(room);
    scheduleEmptyCheck(room);
  }
}
