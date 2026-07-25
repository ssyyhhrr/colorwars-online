import type { Cell, CellUpdate, ExplosionStep, GamePlayer, GameState } from './types';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;

export function gridSizeFor(playerCount: number): number {
  if (playerCount <= 2) return 5;
  if (playerCount <= 4) return 7;
  if (playerCount <= 6) return 9;
  return 11;
}

export function createGame(players: { id: string; name: string }[]): GameState {
  const size = gridSizeFor(players.length);
  return {
    size,
    grid: Array.from({ length: size }, () =>
      Array.from({ length: size }, (): Cell => ({ owner: null, dots: 0 })),
    ),
    players: players.map(
      (p): GamePlayer => ({ id: p.id, name: p.name, status: 'active', hasPlaced: false }),
    ),
    currentTurn: 0,
    phase: 'placement',
    winner: null,
  };
}

/** Mutation-safe phase check (TS can't see that helper calls may end the game). */
export function isEnded(state: GameState): boolean {
  return state.phase === 'ended';
}

export interface MoveOutcome {
  ok: boolean;
  error?: string;
  tap?: CellUpdate;
  steps?: ExplosionStep[];
}

const DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;

// Safety net far above any realistic chain length; theory says chains always
// terminate (dots drain off the board edges) but a bug shouldn't hang the server.
const MAX_CHAIN = 20000;

export function applyMove(state: GameState, playerIndex: number, r: number, c: number): MoveOutcome {
  if (state.phase === 'ended') return { ok: false, error: 'The game is over' };
  if (playerIndex !== state.currentTurn) return { ok: false, error: 'Not your turn' };
  const player = state.players[playerIndex];
  if (!player || player.status !== 'active') return { ok: false, error: 'You are not in the game' };
  if (r < 0 || c < 0 || r >= state.size || c >= state.size) {
    return { ok: false, error: 'Out of bounds' };
  }
  const cell = state.grid[r][c];

  if (state.phase === 'placement') {
    if (cell.owner !== null) return { ok: false, error: 'Pick an empty square' };
    cell.owner = playerIndex;
    cell.dots = 3;
    player.hasPlaced = true;
    const tap: CellUpdate = { r, c, dots: 3, owner: playerIndex };
    advancePlacement(state);
    return { ok: true, tap, steps: [] };
  }

  if (cell.owner !== playerIndex) return { ok: false, error: 'Tap one of your own circles' };
  cell.dots += 1;
  const tap: CellUpdate = { r, c, dots: cell.dots, owner: playerIndex };
  const steps: ExplosionStep[] = [];
  if (cell.dots >= 4) explodeChain(state, r, c, playerIndex, steps);
  updateEliminations(state);
  if (!isEnded(state)) advanceTurn(state);
  return { ok: true, tap, steps };
}

function explodeChain(
  state: GameState,
  startR: number,
  startC: number,
  byPlayer: number,
  steps: ExplosionStep[],
): void {
  const queue: [number, number][] = [[startR, startC]];
  let guard = 0;
  while (queue.length > 0 && guard++ < MAX_CHAIN) {
    const [r, c] = queue.shift()!;
    const cell = state.grid[r][c];
    if (cell.dots < 4) continue; // already exploded via an earlier queue entry
    cell.dots = 0;
    cell.owner = null;
    const step: ExplosionStep = {
      exploded: { r, c },
      updates: [{ r, c, dots: 0, owner: null }],
    };
    for (const [dr, dc] of DIRS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nc < 0 || nr >= state.size || nc >= state.size) continue;
      const n = state.grid[nr][nc];
      n.dots += 1;
      n.owner = byPlayer;
      step.updates.push({ r: nr, c: nc, dots: n.dots, owner: byPlayer });
      if (n.dots >= 4) queue.push([nr, nc]);
    }
    steps.push(step);
    if (!opponentCellsRemain(state, byPlayer)) break; // board conquered, stop the chain
  }
}

function opponentCellsRemain(state: GameState, byPlayer: number): boolean {
  for (const row of state.grid) {
    for (const cell of row) {
      if (cell.owner !== null && cell.owner !== byPlayer) return true;
    }
  }
  return false;
}

function advancePlacement(state: GameState): void {
  // Placement is a single forward pass over the seats.
  for (let idx = state.currentTurn + 1; idx < state.players.length; idx++) {
    const p = state.players[idx];
    if (p.status === 'active' && !p.hasPlaced) {
      state.currentTurn = idx;
      return;
    }
  }
  state.phase = 'playing';
  for (const p of state.players) {
    if (p.status === 'active' && !p.hasPlaced) p.status = 'eliminated';
  }
  const first = state.players.findIndex((p) => p.status === 'active');
  if (first >= 0) state.currentTurn = first;
  checkWinner(state);
}

export function advanceTurn(state: GameState): void {
  if (state.phase === 'ended') return;
  const n = state.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (state.currentTurn + i) % n;
    if (state.players[idx].status === 'active') {
      state.currentTurn = idx;
      return;
    }
  }
}

export function cellCounts(state: GameState): number[] {
  const counts = new Array(state.players.length).fill(0);
  for (const row of state.grid) {
    for (const cell of row) {
      if (cell.owner !== null) counts[cell.owner]++;
    }
  }
  return counts;
}

export function updateEliminations(state: GameState): void {
  if (state.phase === 'playing') {
    const counts = cellCounts(state);
    state.players.forEach((p, i) => {
      if (p.status === 'active' && p.hasPlaced && counts[i] === 0) p.status = 'eliminated';
    });
  }
  checkWinner(state);
}

function checkWinner(state: GameState): void {
  if (state.phase === 'ended') return;
  const activeSeats: number[] = [];
  state.players.forEach((p, i) => {
    if (p.status === 'active') activeSeats.push(i);
  });
  if (activeSeats.length <= 1) {
    state.phase = 'ended';
    state.winner = activeSeats.length === 1 ? activeSeats[0] : null;
  }
}

/** Current player ran out of time: forfeit the placement / skip the turn. */
export function skipTurn(state: GameState): void {
  if (state.phase === 'ended') return;
  if (state.phase === 'placement') {
    advancePlacement(state);
  } else {
    advanceTurn(state);
  }
}

/** Player left or timed out reconnecting: circles go grey but stay capturable. */
export function abandonPlayer(state: GameState, playerIndex: number): void {
  const p = state.players[playerIndex];
  if (!p || p.status !== 'active' || state.phase === 'ended') return;
  p.status = 'abandoned';
  if (state.currentTurn === playerIndex) {
    if (state.phase === 'placement') {
      advancePlacement(state);
    } else {
      advanceTurn(state);
    }
  }
  updateEliminations(state);
}

export function seatOf(state: GameState, playerId: string): number {
  return state.players.findIndex((p) => p.id === playerId);
}
