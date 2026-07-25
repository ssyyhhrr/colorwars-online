export type Phase = 'placement' | 'playing' | 'ended';
export type PlayerStatus = 'active' | 'abandoned' | 'eliminated';

export interface Cell {
  /** Seat index of the owning player, or null when empty. */
  owner: number | null;
  dots: number;
}

export interface GamePlayer {
  id: string;
  name: string;
  status: PlayerStatus;
  hasPlaced: boolean;
}

export interface GameState {
  size: number;
  grid: Cell[][];
  players: GamePlayer[];
  /** Seat index of the player whose turn it is. */
  currentTurn: number;
  phase: Phase;
  winner: number | null;
}

export interface CellUpdate {
  r: number;
  c: number;
  dots: number;
  owner: number | null;
}

export interface ExplosionStep {
  exploded: { r: number; c: number };
  updates: CellUpdate[];
}

export interface MoveBroadcast {
  playerIndex: number;
  tap: CellUpdate;
  steps: ExplosionStep[];
}

export interface LobbyPlayer {
  id: string;
  name: string;
  connected: boolean;
}

export interface RoomView {
  code: string;
  hostId: string;
  status: 'lobby' | 'ingame';
  players: LobbyPlayer[];
}

export interface PauseInfo {
  playerId: string;
  playerName: string;
  deadline: number;
}

export type GameUpdateReason = 'move' | 'skip' | 'pause' | 'resume' | 'abandon';

export interface GameUpdate {
  reason: GameUpdateReason;
  move?: MoveBroadcast;
  skippedPlayer?: number;
  abandonedPlayer?: number;
  game: GameState;
  turnDeadline: number | null;
  pauses: PauseInfo[];
  hostId: string;
}
