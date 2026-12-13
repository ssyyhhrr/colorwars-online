import type React from "react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type {
  GameStarted,
  GameState,
  GameUpdate,
  MoveBroadcast,
  PauseInfo,
  RoomView,
} from "../../shared/types";
import { GREY, NEUTRAL_PAGE, colorFor } from "../../shared/colors";
import { timeControlLabel } from "../../shared/timeControls";
import { DEFAULT_SHAPE_ID, mapShapeLabel } from "../../shared/mapShapes";
import { SQUARE_UP_MS } from "../../shared/timing";
import Game from "./components/Game";
import Home, { NAME_KEY } from "./components/Home";
import Lobby from "./components/Lobby";
import { socket } from "./socket";
import { getVolume, isMuted, play, preload, setMuted, setVolume } from "./sound";

/**
 * Every seat this browser holds, one per room code. Kept per room because every
 * tab on this origin shares localStorage: a tab joining one room must not
 * overwrite the token another tab is relying on to reclaim its chair in a
 * different one.
 */
const SEATS_KEY = "colorwars-seats";
/** Where the one seat a browser could hold lived before there was one per room. */
const LEGACY_SESSION_KEY = "colorwars-session";
/**
 * How long a seat is remembered after it was last taken or reclaimed. Rooms
 * live only in the server's memory, so an entry this old names a room that is
 * almost certainly gone, and nothing else would ever clear it.
 */
const SEAT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long the socket may be down before it is worth saying so.
 *
 * Nothing has gone wrong in the first moment of a page load — the socket has
 * simply not finished saying hello yet — so a banner there is announcing a loss
 * that never happened, and taking 36px off the top of the page to do it. Every
 * refresh flashed one and shoved the page down under it.
 *
 * A wait covers that and the same thing mid-session: long enough for an
 * ordinary handshake, and for socket.io's first reconnection attempt, to get in
 * ahead of it — so a blip that heals itself is never mentioned — and short
 * enough that an outage which does not is still reported promptly. Going the
 * other way needs no wait at all: connection restored, banner gone.
 */
const OFFLINE_GRACE_MS = 1500;

/** How long the toast holds still, between its fade in and its fade out. */
const TOAST_DWELL_MS = 3500;
/** Matches the toast's fade in `styles.css`; only the fallback timer reads it. */
const TOAST_FADE_MS = 200;

/**
 * The keys a range input answers to by moving its thumb. Used to tell a
 * committed keyboard adjustment from the key-up of the Tab that arrived on the
 * control in the first place, which would otherwise play a sample for nothing.
 */
const VOLUME_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
]);

/**
 * Messages waiting for the pill at the top of the screen, oldest first, and
 * whether the one on screen is currently fading out.
 */
type ToastState = { queue: string[]; leaving: boolean };

interface Session {
  code: string;
  /**
   * What reclaims the seat after a refresh or a dropped connection. The server
   * hands it to this browser and to nothing else — deliberately not the player
   * id, which everyone in the room is sent and which would therefore let any of
   * them walk into this seat the moment it looked empty.
   */
  token: string;
  name: string;
}

type Seats = Record<string, Session & { at: number }>;

function isSession(held: unknown): held is Session {
  // A session saved before seats had a key of their own has nothing that can
  // reclaim one, so it is not a session any more.
  if (typeof held !== "object" || held === null) return false;
  const { code, token } = held as Partial<Record<keyof Session, unknown>>;
  return typeof code === "string" && typeof token === "string";
}

function storeSeats(seats: Seats): void {
  localStorage.setItem(SEATS_KEY, JSON.stringify(seats));
}

/** Every seat still worth remembering, keyed by room code. */
function loadSeats(): Seats {
  let raw: unknown = null;
  try {
    raw = JSON.parse(localStorage.getItem(SEATS_KEY) ?? "null");
  } catch {
    raw = null;
  }
  const now = Date.now();
  const seats: Seats = {};
  let changed = false;
  for (const [code, held] of Object.entries(raw && typeof raw === "object" ? raw : {})) {
    const at = typeof held === "object" && held !== null ? (held as { at?: unknown }).at : undefined;
    if (isSession(held) && held.code === code && typeof at === "number" && now - at < SEAT_TTL_MS) {
      seats[code] = { code, token: held.token, name: held.name, at };
    } else {
      changed = true;
    }
  }
  // The single seat from before, moved across once. A seat already held under
  // the new key for the same room is newer, so it wins.
  const legacy = localStorage.getItem(LEGACY_SESSION_KEY);
  if (legacy !== null) {
    localStorage.removeItem(LEGACY_SESSION_KEY);
    try {
      const old: unknown = JSON.parse(legacy);
      if (isSession(old) && !seats[old.code]) {
        seats[old.code] = { code: old.code, token: old.token, name: old.name, at: now };
        changed = true;
      }
    } catch {
      // Unreadable, so nothing to carry over.
    }
  }
  if (changed) storeSeats(seats);
  return seats;
}

/**
 * The seat held in this room — or, with no room named, the one most recently
 * taken or reclaimed, which is the one a bare reload is most likely to mean.
 */
function loadSession(code?: string): Session | null {
  const seats = loadSeats();
  if (code) return seats[code] ?? null;
  return Object.values(seats).sort((a, b) => b.at - a.at)[0] ?? null;
}

/** Remember this seat, alongside any this browser holds in other rooms. */
function saveSession(s: Session): void {
  const seats = loadSeats();
  seats[s.code] = { code: s.code, token: s.token, name: s.name, at: Date.now() };
  storeSeats(seats);
}

/**
 * Forget the seat held in this room, and only that one. A tab giving up its
 * seat in room B has no say over a seat another tab still holds in room A.
 */
function clearSessionFor(code: string | null | undefined): void {
  if (!code) return;
  const seats = loadSeats();
  if (!seats[code]) return;
  delete seats[code];
  storeSeats(seats);
}

/** The shareable form of a room: visiting it joins the lobby or watches the game. */
export function roomLink(code: string): string {
  return `${location.origin}/?room=${code}`;
}

function urlRoomCode(): string {
  const raw = new URLSearchParams(location.search).get("room") ?? "";
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 4);
}

/**
 * Keep the address bar pointing at wherever the player is, so their own URL
 * is always the invite link and a reload finds its way back.
 */
function rememberRoomInUrl(code: string): void {
  history.replaceState(null, "", `/?room=${code}`);
}

function clearRoomFromUrl(): void {
  history.replaceState(null, "", "/");
}

function savedName(): string {
  return (localStorage.getItem(NAME_KEY) ?? "").trim();
}

export interface MoveEvent {
  seq: number;
  move: MoveBroadcast;
  game: GameState;
}

/**
 * A `game:update` as it would have read `ms` later. Its countdowns are lengths
 * of time from when it was sent, run down from when it arrives — see
 * `PauseInfo.remaining` and `ClockState` — so one held back behind a cascade
 * would otherwise start them all again from whenever it was let on screen.
 */
function aged(u: GameUpdate, ms: number): GameUpdate {
  let game = u.game;
  const clock = game.clock;
  if (clock) {
    // The running clock had not started until `startsIn` was up.
    const spent = Math.max(0, ms - clock.startsIn);
    const remaining = clock.remaining.map((left, t) =>
      t === clock.running ? Math.max(0, left - spent) : left,
    );
    game = { ...game, clock: { ...clock, remaining, startsIn: Math.max(0, clock.startsIn - ms) } };
  }
  const pauses = u.pauses.map((p) => ({ ...p, remaining: Math.max(0, p.remaining - ms) }));
  return { ...u, game, pauses };
}

type Screen = "home" | "lobby" | "game";

export default function App() {
  const [screen, setScreen] = useState<Screen>("home");
  const [room, setRoom] = useState<RoomView | null>(null);
  const [game, setGame] = useState<GameState | null>(null);
  const [hostId, setHostId] = useState("");
  const [playerId, setPlayerId] = useState("");
  const [moveEvent, setMoveEvent] = useState<MoveEvent | null>(null);
  /**
   * When the server stops refusing moves on the board we are looking at, as a
   * moment on this machine — turned from the length of time it arrives as at
   * the instant it arrives, which is the only point at which the two clocks are
   * being compared. Only ever set from a payload that hands over a whole board:
   * a move carries its own timing, and the board works that out for itself.
   */
  const [heldUntil, setHeldUntil] = useState(0);
  /**
   * The last move the board has finished playing out, as it reports it. Held up
   * here rather than in `Game` because the page background needs the same
   * answer: a move arrives with the state it was played to, so the page would
   * otherwise turn the next player's colour — or, on a deciding move, the
   * winner's — at the head of the cascade that is still crossing the board.
   *
   * Reset to 0 wherever `moveEvent` is, since the two are only ever read
   * together and a stale one would say a move that is gone had finished.
   */
  const [settledSeq, setSettledSeq] = useState(0);
  const [pauses, setPauses] = useState<PauseInfo[]>([]);
  // Non-null only while the wheel showing who starts is on screen.
  const [reveal, setReveal] = useState<{ spin: number } | null>(null);
  /**
   * Bumped whenever a whole board arrives — dealt, or handed over whole by a
   * rejoin or a spectate — so `Game` knows to re-freeze the cup standings its
   * medals read from; see `frozen` there. The wheel alone is not enough: a
   * client that missed the deal comes back with no wheel to show.
   */
  const [dealSeq, setDealSeq] = useState(0);
  // Watching without a seat: board visible, nothing clickable.
  const [spectating, setSpectating] = useState(false);
  // Room code from an invite link, waiting for the visitor to pick a name.
  const [invite, setInvite] = useState<string | null>(null);
  /**
   * The toast queue. Its head is the message on screen; `leaving` says that head
   * is playing its fade out and its slot is about to be given up. A queue rather
   * than a single string so that a message arriving while another is showing
   * waits its turn instead of cutting it short — two notifications read as two
   * notifications, one after the other.
   */
  const toastRef = useRef<ToastState>({ queue: [], leaving: false });
  const [toastState, setToastState] = useState(toastRef.current);
  // Committed through one place so `showToast` can read what is actually on
  // screen without waiting for a render.
  const commitToast = useCallback((next: ToastState) => {
    toastRef.current = next;
    setToastState(next);
  }, []);
  // Bumped only when a duplicate collapses, to restart the dwell without
  // changing the queue. Head changes re-arm the dwell on their own.
  const [toastDwell, setToastDwell] = useState(0);
  const [connected, setConnected] = useState(socket.connected);
  // Whether that is worth putting on screen yet; see OFFLINE_GRACE_MS.
  const [offline, setOffline] = useState(false);
  // Mirrored into state only so the button can redraw itself; the sounds read
  // the setting straight off the module, which is also what remembers it.
  const [silent, setSilent] = useState(isMuted);
  // Same again for the level, and for the same reason: the slider has to be
  // able to redraw itself. This is the level to come back to, never 0 — the
  // thumb sits at `silent ? 0 : volume`.
  const [volume, setVolumeState] = useState(getVolume);

  const seqRef = useRef(0);
  /**
   * The move the board is still playing out, by its `seq`, or 0 once it has
   * finished. A ref rather than read off `moveEvent` and `settledSeq`, since the
   * socket handler that needs it is attached once.
   */
  const showingRef = useRef(0);
  /**
   * Updates that arrived while a move was still crossing the board, oldest
   * first, with when each one arrived.
   *
   * Somebody walking out, dropping or coming back mid-cascade used to reset the
   * board to the server's grid on the spot — and when the walkout was what
   * ended the game, the deciding chain vanished and the result went up in its
   * place. So they wait for the board to finish, and go on in the order they
   * came. Only the board waits: the toast and the sound saying who left are
   * the table's news the moment it happens.
   */
  const heldBackRef = useRef<{ update: GameUpdate; at: number }[]>([]);

  /** A whole board has arrived, or none: no move on it, and nothing waiting behind one. */
  const clearMoves = useCallback(() => {
    setMoveEvent(null);
    setSettledSeq(0);
    showingRef.current = 0;
    heldBackRef.current = [];
  }, []);

  /** Put a `game:update` on screen, `waited` ms after it arrived. */
  const applyUpdate = useCallback((u: GameUpdate, waited: number) => {
    const { game, pauses } = waited > 0 ? aged(u, waited) : u;
    setPauses(pauses);
    setGame(game);
    if (u.reason === "move" && u.move) {
      seqRef.current += 1;
      showingRef.current = seqRef.current;
      setMoveEvent({ seq: seqRef.current, move: u.move, game });
    } else {
      setMoveEvent(null);
      setSettledSeq(0);
      showingRef.current = 0;
    }
    // Somebody dropped and the game has stopped dead for them. Worth its own
    // sound rather than the departure one: they have a minute to come back
    // and usually do, so nobody has gone anywhere yet — but the board has
    // just become untouchable for everyone, which is the sort of thing you
    // want to be told about whether or not you were looking at it. Sent only
    // on the drop that opens the grace period, so it cannot repeat. Here
    // rather than on arrival, so it sounds with the pause card going up.
    if (u.reason === "pause") play("pause");
  }, []);

  /**
   * The board has finished playing a move out. If it is the one on screen,
   * whatever arrived behind it goes on now — up to the next move among them,
   * which has the board to itself in turn.
   */
  const onSettled = useCallback(
    (seq: number) => {
      setSettledSeq(seq);
      if (seq !== showingRef.current) return;
      showingRef.current = 0;
      while (showingRef.current === 0 && heldBackRef.current.length > 0) {
        const { update, at } = heldBackRef.current.shift()!;
        applyUpdate(update, Date.now() - at);
      }
    },
    [applyUpdate],
  );

  // The socket handlers are attached once, so they read this instead of the
  // `spectating` state they closed over.
  const spectatingRef = useRef(false);
  useEffect(() => {
    spectatingRef.current = spectating;
  }, [spectating]);

  /**
   * The room this tab is actually in, for the same reason — the handlers that
   * give a seat up need to name the room they are giving up, and the `room`
   * they closed over is whatever it was when they were attached.
   */
  const roomCodeRef = useRef<string | null>(null);
  useEffect(() => {
    roomCodeRef.current = room?.code ?? null;
  }, [room]);

  /**
   * Who was in the room last time we looked, kept only while the lobby is on
   * screen — so re-entering one after a game starts fresh rather than comparing
   * against a roster from before it. A ref, since it exists to be compared
   * against and nothing should be redrawn on its account.
   */
  const roster = useRef<string[] | null>(null);

  useEffect(() => {
    if (screen !== "lobby" || !room) {
      roster.current = null;
      return;
    }
    const now = room.players.map((p) => p.id);
    const before = roster.current;
    roster.current = now;
    // Nothing to say without a before: arriving in a room is not everybody in
    // it arriving, and coming back to one after a game is not everybody who was
    // already there coming back.
    if (!before) return;
    // Somebody who was here is not here any more — walked out, or dropped,
    // which the room treats the same way and so does this. Not a host who has
    // simply gone quiet: their seat is held for a minute because they have most
    // likely refreshed, and announcing them gone would be wrong as often as
    // right — nor their return, for the same reason. Their row never moved.
    if (before.some((id) => !now.includes(id))) play("leave");
    if (now.some((id) => !before.includes(id))) play("join");
  }, [room, screen]);

  useEffect(() => {
    if (connected) {
      setOffline(false);
      return;
    }
    const t = setTimeout(() => setOffline(true), OFFLINE_GRACE_MS);
    return () => clearTimeout(t);
  }, [connected]);

  // Fetched and decoded on the way into a room, so the first thing that happens
  // in it is not also the thing that has to wait on the network for its sound.
  useEffect(() => {
    if (screen !== "home") preload();
  }, [screen]);

  const showToast = useCallback(
    (msg: string) => {
      const { queue, leaving } = toastRef.current;
      // Said twice running — say it once, for longer. Unless the pill is already
      // on its way out, in which case this is a fresh occurrence and gets its own
      // turn; collapsing into a pill that is leaving would lose the message.
      if (queue.at(-1) === msg && !(leaving && queue.length === 1)) {
        // Restart the dwell only when the message said twice is the one on
        // screen. A duplicate of something still waiting its turn has nothing
        // to restart — bumping the dwell there would hold the *showing* pill up
        // for another full 3.5s, which is not what was said twice.
        if (queue.length === 1) setToastDwell((n) => n + 1);
        return;
      }
      commitToast({ queue: [...queue, msg], leaving });
    },
    [commitToast],
  );

  const head = toastState.queue[0];

  // The pill holds still for its dwell, then starts leaving. Re-armed whenever
  // the head changes — collapsing adjacent duplicates guarantees neighbouring
  // entries never share text, so a new head is always a visible change — and
  // whenever a duplicate collapses into the head that is already showing.
  useEffect(() => {
    if (head === undefined || toastState.leaving) return;
    const t = setTimeout(() => commitToast({ ...toastRef.current, leaving: true }), TOAST_DWELL_MS);
    return () => clearTimeout(t);
  }, [head, toastState.leaving, toastDwell, commitToast]);

  // Idempotent: both the `animationend` and the fallback below can call it.
  const finishToast = useCallback(() => {
    if (!toastRef.current.leaving) return;
    commitToast({ queue: toastRef.current.queue.slice(1), leaving: false });
  }, [commitToast]);

  // Belt and braces: a backgrounded tab or a display change can swallow
  // `animationend`, which would strand the pill at opacity 0 and stall
  // everything queued behind it.
  useEffect(() => {
    if (!toastState.leaving) return;
    const t = setTimeout(finishToast, TOAST_FADE_MS + 120);
    return () => clearTimeout(t);
  }, [toastState.leaving, finishToast]);

  /**
   * Forget the room this tab was in. Everything about it goes: a view of a room
   * we are no longer in is a board that will never change again, which is
   * indistinguishable from a game where nobody is moving.
   *
   * Split out of `resetToHome` because arriving through an invite link wants the
   * same clean slate while keeping the link itself — the code is still where the
   * visitor is headed, they have only been stopped for a name on the way.
   */
  const clearRoomState = useCallback(() => {
    setRoom(null);
    setGame(null);
    clearMoves();
    setHeldUntil(0);
    setReveal(null);
    setPauses([]);
    setPlayerId("");
    setSpectating(false);
    spectatingRef.current = false;
  }, [clearMoves]);

  const resetToHome = useCallback(
    (msg?: string) => {
      clearRoomState();
      setInvite(null);
      setScreen("home");
      clearRoomFromUrl();
      if (msg) showToast(msg);
    },
    [clearRoomState, showToast],
  );

  /** Enter a room as a watcher: full view of the game, no seat at the table. */
  const spectate = useCallback(
    (code: string, note?: string) => {
      socket.emit("room:spectate", { code }, (res) => {
        if (!res?.ok) {
          // There is nothing to watch. Home, rather than a toast over whatever
          // this tab happened to be showing — which after a sleeping phone is a
          // board from a room the server has since torn down.
          return resetToHome(res?.error ?? "Could not watch that game");
        }
        setPlayerId("");
        setRoom(res.room);
        setHostId(res.hostId);
        setGame(res.game);
        setDealSeq((n) => n + 1);
        setPauses(res.pauses ?? []);
        clearMoves();
        setHeldUntil(Date.now() + (res.heldFor ?? 0));
        setReveal(null);
        setSpectating(true);
        spectatingRef.current = true;
        setInvite(null);
        setScreen("game");
        rememberRoomInUrl(res.code);
        if (note) showToast(note);
      });
    },
    [resetToHome, showToast, clearMoves],
  );

  /**
   * Ask for a seat this browser already holds. Handed back if nobody is in it;
   * refused, and the saved seat kept, if another tab is sitting in it; and if
   * the seat is gone, forgotten and `onGone` told why.
   */
  const rejoinSeat = useCallback(
    (session: Session, onGone: (error?: string) => void) => {
      socket.emit("room:rejoin", { code: session.code, token: session.token }, (res) => {
        if (!res?.ok) {
          // Another tab holds the seat, and has answered the server to say so —
          // which is why there is nothing to retry here. A seat still held by a
          // connection nobody is behind is handed back rather than refused, so
          // this is the case where somebody really is sitting in it.
          //
          // It is alive, not lost. The session in localStorage is that tab's
          // key to reclaiming it on its next reconnect, so it must survive this
          // tab — and this tab must not take a second seat in the same room
          // either.
          if (res?.alreadyConnected) {
            setScreen((s) => (s === "home" ? s : "home"));
            showToast(res.error ?? "Already connected in another tab");
            return;
          }
          clearSessionFor(session.code);
          onGone(res?.error);
          return;
        }
        // Reclaimed, so it is the seat this browser was most recently in.
        saveSession(session);
        setPlayerId(res.playerId);
        setRoom(res.room);
        setHostId(res.room.hostId);
        setPauses(res.pauses ?? []);
        clearMoves();
        setHeldUntil(Date.now() + (res.heldFor ?? 0));
        setSpectating(false);
        spectatingRef.current = false;
        setInvite(null);
        rememberRoomInUrl(res.code);
        if (res.game) {
          setGame(res.game);
          setDealSeq((n) => n + 1);
          setScreen("game");
          // Back in their own chair, but the game went on without them: say so,
          // or a grey chip with no explanation reads as the app having lost
          // their seat. A cup says the next round is still theirs, because it
          // is — the seat they just reclaimed is what gets dealt into it.
          const mine = res.game.players.find((p) => p.id === res.playerId);
          if (mine && mine.status !== "active" && res.game.phase !== "ended") {
            const cup = res.room.tournament;
            showToast(
              cup && !cup.finished
                ? "You're out of this round — you'll play the next one"
                : "You're out of this game",
            );
          }
        } else {
          setGame(null);
          setScreen("lobby");
        }
      });
    },
    [showToast, clearMoves],
  );

  const joinRoom = useCallback(
    (code: string, name: string) => {
      // This browser already holds a seat here — another tab's, or one left
      // behind. Taking a second one would overwrite its token, and the tab
      // sitting in it would lose it on its next reconnect. Ask for that seat
      // back instead, and only join afresh if it is gone.
      const held = loadSession(code);
      if (held) {
        rejoinSeat(held, () => joinRoom(code, name));
        return;
      }
      socket.emit("room:join", { code, name }, (res) => {
        if (!res?.ok) {
          // The room is real but play is under way — watch it instead of
          // bouncing off a "game already started" error.
          if (res?.inProgress) return spectate(code, "Game in progress — you are watching");
          return showToast(res?.error ?? "Could not join room");
        }
        saveSession({ code: res.code, token: res.token, name });
        setPlayerId(res.playerId);
        setRoom(res.room);
        setHostId(res.room.hostId);
        setSpectating(false);
        spectatingRef.current = false;
        setInvite(null);
        setScreen("lobby");
        rememberRoomInUrl(res.code);
      });
    },
    [spectate, showToast, rejoinSeat],
  );

  /**
   * Arriving through an invite link. Ask the server what the code points at:
   * a lobby means join (straight away under a remembered name, otherwise stop
   * to ask for one), a running game means watch it.
   */
  const followRoomLink = useCallback(() => {
    const code = urlRoomCode();
    if (code.length !== 4) return;
    socket.emit("room:lookup", { code }, (res) => {
      if (!res?.ok) {
        // The code points at nothing, so neither does anything this tab is
        // still showing of it.
        return resetToHome(res?.error ?? "Room not found");
      }
      if (res.status === "ingame") return spectate(code, "Game in progress — you are watching");
      const name = savedName();
      if (name) return joinRoom(code, name);
      // Stop for a name. The old room has to go or it stays on screen behind the
      // prompt, but the link stays in the address bar: it is where they are
      // going, and it is what a reload should pick up again.
      clearRoomState();
      setScreen("home");
      setInvite(code);
    });
  }, [joinRoom, spectate, resetToHome, clearRoomState]);

  useEffect(() => {
    function onConnect() {
      setConnected(true);
      const linked = urlRoomCode();
      // An invite link in the address bar outranks a remembered seat in some
      // other room: the click says where they want to be now. So with a room
      // in the URL only a seat in that room is reclaimed.
      const session = loadSession(linked || undefined);
      if (!session) {
        followRoomLink();
        return;
      }
      rejoinSeat(session, (error) => {
        setScreen((s) => (s === "home" ? s : "home"));
        // Say why. Being turned away — they gave this seat up, or the host
        // took it off them, or the room has gone — is a rule, not a fault,
        // and silently landing back on the home screen looks like the app
        // lost your seat.
        if (error) showToast(error);
        // Their seat is gone, but the link in the address bar still points
        // at the room — so offer the next best thing and watch from there.
        followRoomLink();
      });
    }

    function onDisconnect() {
      setConnected(false);
    }

    function onRoomUpdate(view: RoomView) {
      // The game a spectator was watching is over and the room is open again:
      // take a seat, so they are simply in the next game.
      if (spectatingRef.current) {
        if (view.status !== "lobby") {
          setRoom(view);
          setHostId(view.hostId);
          return;
        }
        spectatingRef.current = false;
        const takeSeat = (
          res: { code: string; playerId: string; room: RoomView },
          token: string,
          name: string,
        ) => {
          saveSession({ code: res.code, token, name });
          setPlayerId(res.playerId);
          setRoom(res.room);
          setHostId(res.room.hostId);
          setSpectating(false);
          setGame(null);
          clearMoves();
          setHeldUntil(0);
          setPauses([]);
          setReveal(null);
          setScreen("lobby");
        };
        const joinFresh = () => {
          const name = savedName();
          socket.emit("room:join", { code: view.code, name }, (res) => {
            if (!res?.ok) {
              // No seat for them (room filled up). Step out of the broadcast
              // channel too, or the next game would drag this screen along.
              socket.emit("room:leave");
              resetToHome(res?.error ?? "Could not join the next game");
              return;
            }
            takeSeat(res, res.token, name);
          });
        };
        // This browser already holds a seat in this room — another tab's, or
        // one left behind. Taking a second seat would overwrite its token, and
        // the tab sitting in it would lose it on its next reconnect. Ask for
        // that seat back instead: the server hands it over only if nobody is
        // in it.
        const held = loadSession(view.code);
        if (!held) {
          joinFresh();
          return;
        }
        socket.emit("room:rejoin", { code: view.code, token: held.token }, (res) => {
          if (res?.ok) return takeSeat(res, held.token, held.name);
          if (res?.alreadyConnected) {
            socket.emit("room:leave");
            resetToHome(res.error ?? "Already connected in another tab");
            return;
          }
          // That seat is gone, so the memory of it is too.
          clearSessionFor(view.code);
          joinFresh();
        });
        return;
      }
      setRoom(view);
      setHostId(view.hostId);
      if (view.status === "lobby") {
        setGame(null);
        clearMoves();
        setHeldUntil(0);
        setPauses([]);
        setReveal(null);
        setScreen((s) => (s === "home" ? s : "lobby"));
      }
    }

    function onGameStarted(payload: GameStarted) {
      setGame(payload.game);
      setDealSeq((n) => n + 1);
      setHostId(payload.hostId);
      setPauses(payload.pauses);
      clearMoves();
      // Set rather than extended: a board dealt now owns its own wheel, and
      // whatever the round before it was still holding died with it.
      setHeldUntil(Date.now() + (payload.heldFor ?? 0));
      // Only on the event itself, so someone rejoining a game in progress is
      // not shown a draw that happened without them. The landing point rides
      // along with it, so every player's wheel stops in the same place.
      setReveal({ spin: typeof payload.spin === "number" ? payload.spin : 0.5 });
      setScreen("game");
    }

    function onGameUpdate(u: GameUpdate) {
      // Not the board's, so never held back: the room update right behind this
      // one says the same, and a stale copy let out later would undo it.
      setHostId(u.hostId);
      // Behind a move still crossing the board, so it is seen out rather than
      // cut short; see `heldBackRef`. A move only waits if something already
      // is, so the order stays the server's — and the server refuses a move
      // onto a busy board anyway.
      if (heldBackRef.current.length > 0 || (showingRef.current !== 0 && u.reason !== "move")) {
        heldBackRef.current.push({ update: u, at: Date.now() });
      } else {
        applyUpdate(u, 0);
      }
      // Said on arrival whether or not the board has caught up: a player can be
      // dropped by the same update that carries a move, when the turn lands on
      // someone already away, or walk out halfway through somebody's cascade.
      if (u.abandonedPlayer != null && u.abandonedPlayer >= 0) {
        // Same grey circles either way, but not the same story — being timed
        // out is something that happened to them, not something they did.
        const timedOut = u.reason === "timeout";
        const gone = u.game.players[u.abandonedPlayer];
        // In teams the clock is the team's, and running out of it takes the
        // whole team — so it is the team that is named.
        const who =
          timedOut && u.game.teamMode && gone ? colorFor(gone.color).name : (gone?.name ?? "A player");
        // Sounded whosever seat it was, like the toast beside it: one falling
        // off the board is the table's news and not only its owner's. The same
        // split as the words get — running out of time is something that
        // happened to them, and has its own sound for it.
        //
        // Not on the pause that a dropped player's grace period opens: they are
        // being waited for, not written off, and the lobby draws that line the
        // same way. This is the update that says they are actually gone.
        play(timedOut ? "timeout" : "leave");
        showToast(timedOut ? `${who} ran out of time` : `${who} left the game`);
      }
    }

    function onKicked() {
      clearSessionFor(roomCodeRef.current);
      resetToHome("You were removed from the room");
    }

    // The room has been torn down under us — everybody left and it was cleared
    // away. Only a watcher can still be here to hear it, and what they have on
    // screen is a board that will never change again.
    function onRoomClosed() {
      clearSessionFor(roomCodeRef.current);
      resetToHome("That room has closed");
    }

    // The host called the game off. The room update right behind this puts us in
    // the lobby; without the toast the board just vanishes, which reads as a fault.
    function onAborted() {
      showToast("The host aborted the game");
    }

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("room:update", onRoomUpdate);
    socket.on("game:started", onGameStarted);
    socket.on("game:update", onGameUpdate);
    socket.on("room:kicked", onKicked);
    socket.on("room:closed", onRoomClosed);
    socket.on("room:aborted", onAborted);

    // The socket starts connecting the moment its module is imported, which is
    // before any of the above is listening. On a slow first render the handshake
    // finishes into an empty room, and the one event that would ever have
    // announced it is gone for good — leaving a socket that is plainly connected
    // and an app convinced it is not: the banner up for the rest of the session,
    // and, far worse, no rejoin, so a returning player never gets their seat
    // back and an invite link is never followed. Catching up is safe, because a
    // connect already made is a connect that will not be announced again.
    if (socket.connected) onConnect();
    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("room:update", onRoomUpdate);
      socket.off("game:started", onGameStarted);
      socket.off("game:update", onGameUpdate);
      socket.off("room:kicked", onKicked);
      socket.off("room:closed", onRoomClosed);
      socket.off("room:aborted", onAborted);
    };
  }, [followRoomLink, resetToHome, showToast, rejoinSeat, clearMoves, applyUpdate]);

  const createRoom = (name: string) => {
    socket.emit("room:create", { name }, (res) => {
      if (!res?.ok) return showToast(res?.error ?? "Could not create room");
      saveSession({ code: res.code, token: res.token, name });
      setPlayerId(res.playerId);
      setRoom(res.room);
      setHostId(res.room.hostId);
      setScreen("lobby");
      rememberRoomInUrl(res.code);
    });
  };

  const startGame = () => {
    socket.emit("game:start", (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not start the game");
    });
  };

  const makeMove = (r: number, c: number) => {
    socket.emit("game:move", { r, c }, (res) => {
      if (!res?.ok && res?.error) showToast(res.error);
    });
  };

  const kickPlayer = (id: string) => socket.emit("room:kick", { playerId: id });

  // The lobby paints the new colour only once the server has agreed to it, so
  // two players reaching for the same one never both appear to have won it.
  const chooseColor = (color: number) => {
    socket.emit("room:color", { color }, (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not change colour");
    });
  };

  const chooseTimeControl = (id: string | null) => {
    socket.emit("room:timeControl", { id }, (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not set the time control");
    });
  };

  const chooseTournament = (rounds: number | null) => {
    socket.emit("room:tournament", { rounds }, (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not set the tournament");
    });
  };

  const chooseMapShape = (id: string) => {
    socket.emit("room:mapShape", { id }, (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not set the map shape");
    });
  };

  const chooseChaos = (on: boolean) => {
    socket.emit("room:chaos", { on }, (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not set chaos mode");
    });
  };

  const chooseTeams = (on: boolean) => {
    socket.emit("room:teams", { on }, (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not set teams");
    });
  };

  const playAgain = () => socket.emit("game:playAgain");

  // Skipping what is left of the leaderboard's countdown. The server refuses
  // unless one is actually running, so a stale button does nothing.
  const nextRound = () => {
    socket.emit("game:nextRound", (res) => {
      if (!res?.ok && res?.error) showToast(res.error);
    });
  };

  // Only offered while the openings are still going down; the server holds that
  // line as well, so a stale button is refused rather than obeyed.
  const abortGame = () => {
    socket.emit("game:abort", (res) => {
      if (!res?.ok) showToast(res?.error ?? "Could not abort the game");
    });
  };

  const leaveRoom = () => {
    socket.emit("room:leave");
    clearSessionFor(roomCodeRef.current);
    resetToHome();
  };

  const toggleSound = () => {
    const next = !silent;
    setMuted(next);
    setSilent(next);
    // Unmuting is a level change like any other and should be heard at the
    // level it lands on; muting obviously should not be.
    if (!next) play("move");
  };

  // Dragging to zero is a mute, not a level: the remembered level stays where
  // it was so the icon has somewhere to come back to.
  const chooseVolume = (next: number) => {
    setVolume(next);
    setVolumeState(next > 0 ? next : volume);
    setSilent(next <= 0);
  };

  // One click on release, so the level just chosen can be judged — skipped when
  // the answer is silence, since that is the point of zero.
  const sampleVolume = () => {
    if (!silent) play("move");
  };

  /**
   * The move on screen has not finished crossing the board. Everything the
   * state that arrived with it says about whose turn it is — and about the game
   * being over, and about where the cup now stands — is ahead of what anyone is
   * looking at.
   *
   * Out here rather than inside the background below because the room tag needs
   * the same answer: a cup that ends level flips to its decider the instant the
   * final round is scored, which is seconds before the board gets there.
   */
  const holding = moveEvent !== null && settledSeq < moveEvent.seq;

  let pageBg = NEUTRAL_PAGE;
  if (screen === "game" && game) {
    if (holding) {
      // The mover's colour for as long as their move owns the board, which is
      // what the callout's halo has always assumed — and what stops the page
      // turning the winner's colour at the head of the deciding cascade.
      const mover = game.players[moveEvent.move.playerIndex];
      pageBg = mover ? colorFor(mover.color).page : NEUTRAL_PAGE;
    } else if (game.phase === "ended") {
      // The winner is a team — one seat's worth of one, in free-for-all.
      const winner = game.winner != null ? game.teams[game.winner] : null;
      pageBg = winner ? colorFor(winner.color).page : GREY.page;
    } else {
      const current = game.players[game.currentTurn];
      pageBg = current?.status === "active" ? colorFor(current.color).page : GREY.page;
    }
  }

  // The room's settings one at a time rather than as a single run of text, so
  // each can be rendered in a span that never breaks: the tag then wraps
  // between settings instead of through the middle of `Round 1/3` or `5 | 5`.
  // A falsy entry is a setting this room hasn't got, and is dropped.
  const tagItems: React.ReactNode[] = room
    ? [
        `Room ${room.code}`,
        // Named only when it is not the ordinary board, exactly as the clock is
        // left off entirely when there isn't one — so a default game's tag
        // reads as it always did.
        room.mapShapeId !== DEFAULT_SHAPE_ID && mapShapeLabel(room.mapShapeId),
        // Where in the cup this board is, for the same reason: it is the thing
        // that says this game is not the whole story. A decider sits outside
        // the count, so it is named rather than numbered — but not until the
        // board has finished showing the move that called for it. The server
        // flips the flag as it scores the final round, which is while the
        // cascade that decided it is still crossing the screen, and a tag
        // reading Decider is a tag saying the cup just ended level. A decider
        // holds the round count where it was, so the numbered form is exactly
        // the label that was up a moment ago.
        room.tournament &&
          (room.tournament.decider && !holding
            ? "Decider"
            : `Round ${room.tournament.round}/${room.tournament.rounds}`),
        room.timeControlId && timeControlLabel(room.timeControlId),
        // Last of the rules, for the same reason it is last in the lobby: it is
        // a modifier on all of them rather than one of the set.
        room.chaos && "Chaos",
        room.teamMode && "Teams",
        // The eye and its count stand in for the watcher's own `· watching`:
        // they are one of the number, so it says what the marker said and how
        // much company they have besides, in a third of the width. Left off
        // entirely at nought, so a game nobody is watching reads exactly as it
        // always did. The icon is decoration — the count is read out as
        // "N watching" from the hidden word after it.
        room.spectators > 0 && (
          <span className="room-watchers" title={`${room.spectators} watching`}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path
                d="M1.9 12S5.6 5.9 12 5.9 22.1 12 22.1 12 18.4 18.1 12 18.1 1.9 12 1.9 12Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinejoin="round"
              />
              <circle cx="12" cy="12" r="3" fill="currentColor" />
            </svg>
            {room.spectators}
            <span className="sr-only"> watching</span>
          </span>
        ),
      ].filter(Boolean)
    : [];

  return (
    <div
      className={`app${offline ? " banner-shown" : ""}`}
      style={{ backgroundColor: pageBg, "--turn-fade": `${SQUARE_UP_MS}ms` } as React.CSSProperties}
    >
      {offline && <div className="banner">Connection lost — reconnecting…</div>}
      {head !== undefined && (
        <div
          className={`toast${toastState.leaving ? " leaving" : ""}`}
          // Gated on the flag rather than on the animation name: the only
          // animation that can end while the pill is leaving is its fade out,
          // and the flag survives any later renaming of the keyframes.
          onAnimationEnd={() => {
            if (toastState.leaving) finishToast();
          }}
        >
          {head}
        </div>
      )}

      {/* Outside the centred column, so it sits at the top of the page and
          balances the footer at the bottom rather than riding on the board. */}
      {screen === "game" && room && (
        <div className="game-top">
          <span className="room-tag">
            {tagItems.map((item, i) => (
              <Fragment key={i}>
                {/* The one place the tag is allowed to break: an ordinary space
                    between two items that each refuse to. */}
                {i > 0 && " "}
                <span className="tag-item">
                  {item}
                  {/* The dot belongs to the item before it, so a wrapped line
                      ends in a separator rather than opening with one, which
                      would read as a bullet point. */}
                  {i < tagItems.length - 1 && " ·"}
                </span>
              </Fragment>
            ))}
          </span>
          <div className="top-actions">
            {/* The speaker and its track as one control: the icon stays a
                one-click mute where it always was, and the track beside it
                says — and sets — how loud. Hidden on touch, where the hardware
                keys already do this; see styles.css. */}
            <div
              className="volume"
              style={{ "--filled": `${(silent ? 0 : volume) * 100}%` } as React.CSSProperties}
            >
              <button
                className="btn tiny volume-icon"
                onClick={toggleSound}
                aria-pressed={silent}
                aria-label={silent ? "Turn sound on" : "Turn sound off"}
                title={silent ? "Sound off" : "Sound on"}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M4 9.5h3.2L11.5 6v12L7.2 14.5H4z" fill="currentColor" />
                  {silent ? (
                    <path
                      d="M15 9.5 20 14.5 M20 9.5 L15 14.5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                    />
                  ) : (
                    <path
                      d="M14.5 9.6a3.4 3.4 0 0 1 0 4.8 M17.3 7.2a7 7 0 0 1 0 9.6"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                    />
                  )}
                </svg>
              </button>
              {/* React maps a range's `onChange` onto the native `input` event —
                  `range` is in its supportedInputTypes — so it fires on every
                  step of a drag and there is no React prop for the native
                  `change` at all. It therefore carries the level (and is the
                  handler React wants on a controlled field), while the one
                  sample that says how loud that is hangs off the release
                  instead: pointer up, or the key up of a key that actually
                  moved the thumb. One click per adjustment, none during the
                  drag, and none when the answer is silence. */}
              <input
                className="volume-track"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={silent ? 0 : volume}
                onChange={(e) => chooseVolume(Number(e.currentTarget.value))}
                onPointerUp={() => sampleVolume()}
                onKeyUp={(e) => {
                  if (VOLUME_KEYS.has(e.key)) sampleVolume();
                }}
                aria-label="Volume"
              />
            </div>
            {/* The host's way out of a game that should not have started, and
                only while the openings are still being placed — after that the
                board is a game in progress. Red rather than grey so it does not
                read as a second Leave: mis-hitting Leave forfeits. A spectator
                has no `playerId`, and `hostId` is never empty, so the same guard
                keeps it away from watchers. */}
            {game?.phase === "placement" &&
              playerId === hostId &&
              (!room.tournament || room.tournament.round === 1) && (
                <button className="btn tiny danger top-abort" onClick={abortGame}>
                  Abort
                </button>
              )}
            <button className="btn tiny subtle top-leave" onClick={leaveRoom}>
              Leave
            </button>
          </div>
        </div>
      )}

      <main className="content">
        {screen === "home" && (
          <Home
            onCreate={createRoom}
            onJoin={joinRoom}
            invite={invite}
            onDismissInvite={() => {
              setInvite(null);
              clearRoomFromUrl();
            }}
          />
        )}
        {screen === "lobby" && room && (
          <Lobby
            room={room}
            playerId={playerId}
            onStart={startGame}
            onKick={kickPlayer}
            onColor={chooseColor}
            onTimeControl={chooseTimeControl}
            onTournament={chooseTournament}
            onMapShape={chooseMapShape}
            onChaos={chooseChaos}
            onTeams={chooseTeams}
            onLeave={leaveRoom}
            onToast={showToast}
          />
        )}
        {screen === "game" && game && room && (
          <Game
            game={game}
            moveEvent={moveEvent}
            heldUntil={heldUntil}
            settledSeq={settledSeq}
            playerId={playerId}
            hostId={hostId}
            roomPlayers={room.players}
            tournament={room.tournament}
            pauses={pauses}
            reveal={reveal}
            dealSeq={dealSeq}
            onRevealDone={() => setReveal(null)}
            onSettled={onSettled}
            onMove={makeMove}
            onKick={kickPlayer}
            onPlayAgain={playAgain}
            onNextRound={nextRound}
            onLeave={leaveRoom}
          />
        )}
      </main>

      <footer className="footer">
        Inspired by “Color Wars” from the{" "}
        <a
          href="https://apps.apple.com/us/app/1-2-3-4-player-games/id1635978552"
          target="_blank"
          rel="noreferrer"
        >
          1 2 3 4 Player Games
        </a>{" "}
        app
      </footer>

      <footer className="footer created-by">
        {/* A span rather than a bare text node: this footer lays its parts out
            with flex, and stray whitespace between them would be dropped. */}
        <span>Created by</span>
        <a href="https://sy.hr/" target="_blank" rel="noreferrer">
          syhr
        </a>
        <a
          href="https://sy.hr/github"
          target="_blank"
          rel="noreferrer"
          className="icon-link"
          aria-label="syhr on GitHub"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              fill="currentColor"
              d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38
                 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01
                 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95
                 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27
                 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08
                 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0
                 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
            />
          </svg>
        </a>
      </footer>
    </div>
  );
}
