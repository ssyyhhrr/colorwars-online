/**
 * Every Socket.IO event the client and server exchange, with its payload and the
 * shape of its acknowledgement. The client is typed against these exactly. The
 * server is typed against `Untrusted<ClientToServerEvents>` instead, because
 * whatever arrives on a socket is only what somebody chose to send: it checks
 * every field before using it, and the types say so rather than pretending the
 * payload has already been validated.
 */
import type { GameStarted, GameState, GameUpdate, PauseInfo, RoomView } from "./types";

/** A refusal, with the reason to show the player. */
export interface Refused {
  ok: false;
  error: string;
}

/** The reply to an action whose only answer is whether it was accepted. */
export type Result = { ok: true } | Refused;

/** A seat taken: created or joined. */
export interface Seated {
  ok: true;
  code: string;
  playerId: string;
  /** What reclaims this seat later; see `room:rejoin`. Sent to this socket alone. */
  token: string;
  room: RoomView;
}

export type CreateReply = Seated | Refused;

export type JoinReply =
  | Seated
  /** `inProgress`: the room is real, but play has started, so it can only be watched. */
  | (Refused & { inProgress?: true });

export type LookupReply = { ok: true; code: string; status: RoomView["status"] } | Refused;

export type SpectateReply =
  | {
      ok: true;
      code: string;
      room: RoomView;
      game: GameState;
      pauses: PauseInfo[];
      hostId: string;
      /** See `GameStarted.heldFor`. */
      heldFor: number;
    }
  | Refused;

export type RejoinReply =
  | {
      ok: true;
      code: string;
      playerId: string;
      room: RoomView;
      game: GameState | null;
      /** The seat was handed back to life, rather than left grey for the rest of the game. */
      restored: boolean;
      pauses: PauseInfo[];
      /** See `GameStarted.heldFor`. */
      heldFor: number;
    }
  /** `alreadyConnected`: somebody is still sitting in the seat, in another tab. */
  | (Refused & { alreadyConnected?: true });

export interface ClientToServerEvents {
  "room:create": (payload: { name: string }, cb: (res: CreateReply) => void) => void;
  "room:join": (payload: { code: string; name: string }, cb: (res: JoinReply) => void) => void;
  "room:lookup": (payload: { code: string }, cb: (res: LookupReply) => void) => void;
  "room:spectate": (payload: { code: string }, cb: (res: SpectateReply) => void) => void;
  "room:rejoin": (payload: { code: string; token: string }, cb: (res: RejoinReply) => void) => void;
  "room:color": (payload: { color: number }, cb: (res: Result) => void) => void;
  "room:timeControl": (payload: { id: string | null }, cb: (res: Result) => void) => void;
  "room:mapShape": (payload: { id: string }, cb: (res: Result) => void) => void;
  "room:chaos": (payload: { on: boolean }, cb: (res: Result) => void) => void;
  "room:teams": (payload: { on: boolean }, cb: (res: Result) => void) => void;
  "room:tournament": (payload: { rounds: number | null }, cb: (res: Result) => void) => void;
  "room:kick": (payload: { playerId: string }) => void;
  "room:leave": () => void;
  "game:start": (cb: (res: Result) => void) => void;
  "game:nextRound": (cb: (res: Result) => void) => void;
  "game:move": (payload: { r: number; c: number }, cb: (res: Result) => void) => void;
  "game:playAgain": () => void;
  "game:abort": (cb: (res: Result) => void) => void;
}

export interface ServerToClientEvents {
  /** The id of the client build the server is serving; see `client/src/socket.ts`. */
  "server:build": (buildId: string) => void;
  /** Is anybody still in the seat this socket holds? Answering at all is the answer. */
  "room:probe": (ack: () => void) => void;
  "room:update": (room: RoomView) => void;
  "room:kicked": () => void;
  "room:closed": () => void;
  "room:aborted": () => void;
  "game:started": (started: GameStarted) => void;
  "game:update": (update: GameUpdate) => void;
}

/** What the server keeps on each socket. */
export interface SocketData {
  roomCode?: string | undefined;
  playerId?: string | undefined;
}

/**
 * A payload as it actually arrives: anything, or nothing. Every field the client
 * is meant to send may be missing or of the wrong type.
 */
type UntrustedPayload<P> = Partial<Record<keyof P, unknown>> | null | undefined;

/** An acknowledgement callback as it actually arrives: possibly not a function at all. */
type UntrustedAck<A> = A | undefined;

type UntrustedArgs<Args extends unknown[]> = Args extends [infer Cb extends (...a: never[]) => void]
  ? [cb: UntrustedAck<Cb>]
  : Args extends [infer P, infer Cb extends (...a: never[]) => void]
    ? [payload: UntrustedPayload<P>, cb: UntrustedAck<Cb>]
    : Args extends [infer P]
      ? [payload: UntrustedPayload<P>]
      : Args;

/** The client's events as the server must read them. */
export type Untrusted<Events> = {
  [E in keyof Events]: Events[E] extends (...args: infer Args) => void
    ? (...args: UntrustedArgs<Args>) => void
    : never;
};
