import { useEffect, useMemo, useRef, useState } from "react";
import type { Callout, Cell, CellUpdate, GameState, GameTeam, Phase } from "../../../shared/types";
import {
  cellCounts,
  gridCounts,
  isEnded,
  isMiddle,
  nextTurnPhase,
  placementBlocked,
  teamOf,
} from "../../../shared/game";
import { playableMask } from "../../../shared/mapShapes";
// A circle going off takes two beats: its dots turn into a square, then the
// corners are thrown at the neighbours. Every explosion gets both, whether a
// player tapped it or a chain reached it, and however long the chain runs on.
// These live in shared because the server holds the next player's clock for
// exactly as long as the board here makes them wait — see `moveShowMs`.
import { EFFECT_MS, FLIGHT_MS, SQUARE_UP_MS, moveShowMs } from "../../../shared/timing";
import { GREY, colorFor } from "../../../shared/colors";
import { type PowerUpKind, powerUpByKind } from "../../../shared/powerups";
import type { MoveEvent } from "../App";
import { dotPositions, dotStyle } from "../dots";
import { CAPTURE_GAP_MS, KO_RATE, play, playCapture } from "../sound";
import PowerUpIcon from "./PowerUpIcon";

type Dir = "up" | "down" | "left" | "right";

/** A circle mid-explosion: emptied, with a copy flying at each neighbour. */
interface Burst {
  color: string;
  dirs: Dir[];
  flyMs: number;
  /** Dots thrown into each neighbour — more than one when the circle was
      carried past four and so goes off several times over. */
  times: number;
}

/** A move lined up for a turn that has not come round yet. */
interface Premove {
  r: number;
  c: number;
  /**
   * The square as it stood when it was picked — empty, while everyone is still
   * opening, and their own circle once play is under way. A premove is a plan
   * for that square as it was, so anything happening to it in the meantime
   * calls the plan off rather than playing it into a square it was never
   * meant for.
   */
  owner: number | null;
  dots: number;
}

/** A power-up in the middle of going off, for the beat it owns the board. */
interface Firing {
  kind: PowerUpKind;
  /** The square it fired from. Quake has no single one, and is marked on the board instead. */
  r: number;
  c: number;
}

/**
 * What the board is showing right now, for anything drawn outside it.
 *
 * The server's copy of the game is the board once the move has finished, so
 * anything read off it mid-cascade is a spoiler: the chips would carry the
 * post-cascade counts, and a knocked-out seat would grey while the chain that
 * did it was still crossing the board. This is the board's own account of
 * itself instead, and it is only ever as far along as the pixels.
 */
export interface BoardView {
  /**
   * Cells per team on the drawn board, held steady while dots are in flight.
   * Per seat in free-for-all, where every seat is a team.
   */
  counts: number[];
  /** Teams the board has visibly knocked out, in the order they went. */
  out: number[];
}

const NOWHERE: ReadonlySet<string> = new Set();
const NO_BURSTS: ReadonlyMap<string, Burst> = new Map();
const cellKey = (r: number, c: number) => `${r},${c}`;

function cloneGrid(grid: Cell[][]): Cell[][] {
  return grid.map((row) => row.map((cell) => ({ ...cell })));
}

function applyUpdates(grid: Cell[][], updates: CellUpdate[]): Cell[][] {
  const next = cloneGrid(grid);
  for (const u of updates) {
    // The drop marker comes across with everything else, and absent means gone:
    // a wave that collects one has to clear its icon, and the drop that lands at
    // the end of a move has to plant one.
    // Off the edge only if the board on screen is narrower than the one the
    // update was written against, which the next whole board puts right.
    const row = next[u.r];
    if (row) row[u.c] = { owner: u.owner, dots: u.dots, ...(u.power ? { power: u.power } : null) };
  }
  return next;
}

/**
 * Which way a bursting circle throws. Taken from the board's edges rather than
 * from the squares that changed: two circles going off side by side each throw
 * into the other, and reading the result back would miss one of them.
 *
 * The map's holes are edges too — the chain drops a dot thrown into one exactly
 * as it drops one thrown off the board — so a direction whose neighbour is not
 * part of the map is left out here as well, or projectiles would fly into blanks
 * and land on nothing.
 */
function dirsFrom(r: number, c: number, size: number, mask: boolean[][]): Dir[] {
  const out: Dir[] = [];
  if (r > 0 && mask[r - 1]?.[c]) out.push("up");
  if (r < size - 1 && mask[r + 1]?.[c]) out.push("down");
  if (c > 0 && mask[r]?.[c - 1]) out.push("left");
  if (c < size - 1 && mask[r]?.[c + 1]) out.push("right");
  return out;
}

/**
 * A team's colour on the board — grey once every member has dropped out. A
 * circle belongs to a team, so a partner dropping leaves it coloured.
 */
function boardColor(team: GameTeam | undefined): string {
  if (!team) return GREY.main;
  return team.status === "abandoned" ? GREY.main : colorFor(team.color).main;
}

/**
 * A square this player could play on, now or later: any empty one while the
 * opening circles are still going down, and one of their team's after that —
 * `mine` is the team, so a circle a partner placed or took is theirs too. The
 * single answer to that question — what may be tapped, what may be lined up,
 * and whether something lined up earlier is still worth playing.
 */
function targetable(cell: Cell | undefined, phase: Phase, mine: number): boolean {
  if (!cell) return false;
  return phase === "placement" ? cell.owner === null : cell.owner === mine;
}

/** Is this square still exactly the one the premove was set on? */
function untouched(cell: Cell | undefined, at: Premove): boolean {
  return !!cell && cell.owner === at.owner && cell.dots === at.dots;
}

export default function Board({
  game,
  moveEvent,
  heldUntil,
  myIndex,
  canPlay,
  onCell,
  onSettled,
  onView,
  onPremove,
  onCallout,
}: {
  game: GameState;
  moveEvent: MoveEvent | null;
  /**
   * When the server stops refusing moves on this board, as a moment on this
   * machine — 0 for a board nothing is being held over. Every payload that
   * hands over a whole board carries it, so a board arrived at rather than
   * played into knows where it stands without a move to work it out from.
   *
   * Not a hint: it replaces whatever this board had worked out for itself,
   * because it is the only one of the two that came from the side doing the
   * refusing. See `showUntil`.
   */
  heldUntil: number;
  myIndex: number;
  canPlay: boolean;
  onCell: (r: number, c: number) => void;
  /**
   * The board has finished playing this move out, last blast and all. A result
   * waits on this, so a win is announced by the board arriving at it rather
   * than over the top of a cascade still in flight.
   */
  onSettled?: (seq: number) => void;
  /**
   * The board's own account of itself, republished on every beat. The chips are
   * drawn from this rather than from the server's grid: the server's copy is the
   * board once the move has finished, and the chips must not be ahead of what is
   * on screen.
   */
  onView?: (view: BoardView) => void;
  /** A move is lined up, or is no longer — so the banner can say so. */
  onPremove?: (armed: boolean) => void;
  /**
   * A callout has reached the moment it belongs to. Board owns the timing
   * because it is the one place that knows when a wave lands on screen; the
   * chips are Game's, so the text itself is drawn there.
   */
  onCallout?: (c: Callout) => void;
}) {
  const [grid, setGrid] = useState<Cell[][]>(() => cloneGrid(game.grid));
  /**
   * The board on screen, where it can be read the instant it is written. Every
   * beat below is scheduled from a timer and works from the beat before it, so
   * the value each one needs is one another timer has just put there — which is
   * a render away in state, and here now. The state is what draws; this is what
   * the next beat is worked out from. See `settlingRef` for the same idea.
   */
  const gridRef = useRef(grid);
  /** What the chips are drawn from; see `BoardView`. */
  const [view, setView] = useState<BoardView>(() => ({ counts: cellCounts(game), out: [] }));
  /** The same thing, readable now rather than next render — as `gridRef`. */
  const viewRef = useRef(view);
  // Every circle going off in the current wave, keyed by square. A wave fires
  // as one, so there is rarely just the one.
  const [bursts, setBursts] = useState<ReadonlyMap<string, Burst>>(NO_BURSTS);
  // Squares a projectile has just been delivered to. Their circles are already
  // on screen — the projectile flew there — so they must not be born again.
  const [landed, setLanded] = useState<ReadonlySet<string>>(NOWHERE);
  /**
   * The power-up currently going off, or null. Its own beat in the sequence
   * rather than something riding a wave: on a wide wave that collects two
   * prizes, a board rearranging itself silently is unreadable.
   */
  const [firing, setFiring] = useState<Firing | null>(null);
  /**
   * A drop that has just landed, for one beat, so its marker arrives rather
   * than appearing between two frames.
   */
  const [dropped, setDropped] = useState<string | null>(null);
  // How long dots take to slide into a new layout. Held here so that a chain
  // played faster than full speed shortens the rotation to match, instead of
  // bursting on top of a movement that is still running.
  const [dotMoveMs, setDotMoveMs] = useState(Math.round(SQUARE_UP_MS * 0.94));
  /**
   * The square they have lined up for their next turn. Kept here rather than on
   * the game: it is one player's plan and nobody else's business, and the board
   * is the only place that knows both whose turn it is and whether the move
   * before it has finished playing out.
   */
  const [premove, setPremove] = useState<Premove | null>(null);
  /** The drop whose bubble is open, as a square. Null when none is. */
  const [tip, setTip] = useState<{ r: number; c: number } | null>(null);
  /**
   * A move is still having its turn on screen. The one answer to "may anything
   * be played right now", for a tap and a premove alike — there is no longer a
   * looser sense of busy for one and a stricter one for the other, and the
   * server is refusing moves and holding the clock over exactly the same
   * window. See `moveShowMs`.
   *
   * Covers a move that sets nothing off as well as a cascade: the dots still
   * swing round into a new layout, and that quiet quarter-second is the whole
   * of what that turn looks like.
   */
  const [settling, setSettling] = useState(false);
  /**
   * The same thing again, kept where it can be read the instant it is written.
   * A move arriving and a premove going out are handled by two effects, and both
   * run in the same pass over the same commit — so state set by the first is
   * still the old value to the second, and the premove would go out before the
   * move that ought to have stopped it had been drawn at all. The ref is what
   * the decision is made on; the state is only there to wake the effect up
   * again when the wait is over.
   */
  const settlingRef = useRef(false);
  /**
   * This turn has already been announced. Cleared when the turn passes on, so
   * the next one is announced afresh.
   */
  const announced = useRef(false);
  const lastSeq = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  /**
   * When the move on screen stops owning the board — the same instant as the
   * server's `clockHeldUntil`, since both are `moveShowMs` from the same tap.
   *
   * Kept because the board can be reset out from under a cascade: a whole
   * board arriving clears `moveEvent`, as a rejoin after the connection blinks
   * does. Somebody walking out, dropping or coming back does not — `App` holds
   * those until the move has been seen out. The reset has to take the server's
   * grid at once, but it must not also declare the board free — the server is
   * still refusing moves over the rest of this window, so anything let through
   * early is rejected, and a premove spent that way is a turn that never gets
   * played.
   *
   * Worked out from the move for as long as there is a move to work it out
   * from, and taken from `heldUntil` whenever a whole board arrives instead —
   * which is the only way it can be right for a board this component has not
   * watched a move on, and the only way a hold left over from a round that is
   * over stops outliving it.
   */
  const showUntil = useRef(0);

  const settle = (busy: boolean) => {
    settlingRef.current = busy;
    setSettling(busy);
  };

  const clearTimers = () => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  };

  /** Draw this board, and remember it for whatever beat comes next. */
  const showGrid = (next: Cell[][]): Cell[][] => {
    gridRef.current = next;
    setGrid(next);
    return next;
  };

  /** The board on screen with these squares changed. */
  const bumpGrid = (updates: CellUpdate[]): Cell[][] => showGrid(applyUpdates(gridRef.current, updates));

  const commitView = (next: BoardView): BoardView => {
    viewRef.current = next;
    setView(next);
    return next;
  };

  /**
   * Say what the board is showing, on the beat it starts showing it.
   *
   * `eliminated` is the seats the server's finished state says are out. The
   * drawn count decides *when* a seat is shown out, never *whether*: during the
   * opening everybody who has not yet put a circle down has no cells at all and
   * is very much still in, so a bare "count is zero" rule would grey the whole
   * table. Once shown out a seat stays out for the rest of the move, so nothing
   * can flicker back.
   */
  const publish = (g: Cell[][], eliminated: readonly number[], quiet = false) => {
    const prev = viewRef.current;
    const counts = gridCounts(g, game.teams.length);
    // Sticky: a seat shown out stays out for the rest of the move.
    const out = [...prev.out];
    for (const seat of eliminated) {
      if (counts[seat] === 0 && !out.includes(seat)) out.push(seat);
    }
    commitView({ counts, out });
    if (quiet || out.length === prev.out.length) return;
    // One note per beat, not one per seat: several can go out together and two
    // copies of the same file at the same instant is twice the amplitude, not
    // twice the news.
    const remaining = game.teams.filter((t, i) => t.status !== "abandoned" && !out.includes(i)).length;
    // Suppressed on the beat that decides the game: win/lose lands
    // RESULT_BEAT_MS later and says it louder.
    if (remaining > 1) play("lose", KO_RATE);
  };

  // Published from an effect rather than from inside a render — and from the
  // one place, so a parent redrawing for its own reasons never hears a knockout
  // twice.
  useEffect(() => {
    onView?.(view);
  }, [view, onView]);

  /**
   * Which squares of the grid are actually part of the map. Derived from the
   * game rather than sent with it — the mask is a pure function of the shape and
   * the size and never changes once the board is dealt — and memoised because
   * every square of every render asks it.
   */
  const playable = useMemo(() => playableMask(game.shapeId, game.size), [game.shapeId, game.size]);

  /**
   * The server has said how long it is still holding this board. Declared
   * above the effect that reads it so that it runs first: a board arriving and
   * the hold that came with it are set in the same commit, and the wrong order
   * would have the board deciding what to do about a window it had not been
   * told about yet.
   */
  useEffect(() => {
    showUntil.current = heldUntil;
  }, [heldUntil]);

  useEffect(() => {
    if (moveEvent && moveEvent.seq !== lastSeq.current) {
      const seq = moveEvent.seq;
      lastSeq.current = seq;
      clearTimers();
      const { move, game: finalGame } = moveEvent;
      /**
       * Who this move puts out, according to the state it has already been
       * played to on the server. Which of them the board has actually shown
       * going out is decided beat by beat below; this is only the list of seats
       * whose count reaching zero is a knockout rather than an opening not yet
       * played.
       */
      const eliminated = finalGame.teams
        .map((t, i) => (t.status === "eliminated" ? i : -1))
        .filter((i) => i >= 0);
      // This move reveals its own knockouts from scratch. A seat that was
      // already out before it began keeps its grey — and, being no news, makes
      // no noise when the tap below republishes it.
      commitView({ counts: viewRef.current.counts, out: [] });
      publish(gridRef.current, eliminated, true);

      // The tap lands at once; its dots rotate into their new layout on their own.
      publish(bumpGrid([move.tap]), eliminated);
      setBursts(NO_BURSTS);
      setLanded(NOWHERE);
      setFiring(null);
      setDropped(null);
      // Your own only. It is the answer to having tapped — or, after a premove,
      // to a turn that took itself — and neither is anything to tell the rest
      // of the table about. What somebody else's move did is still heard: a
      // cascade sounds for whoever is watching it cross the board.
      if (move.playerIndex === myIndex) play("move");
      // From here the board is this move's, until it has been shown and had its
      // beat. Whatever happens below, nothing waiting on a turn may cut in.
      settle(true);
      // Waves and effect beats are paced differently and counted apart, exactly
      // as the server counts them to hold the next player's clock.
      const waveCount = move.steps.filter((s) => !s.effect).length;
      const effectCount = move.steps.length - waveCount;
      showUntil.current = Date.now() + moveShowMs(waveCount, effectCount);

      /**
       * The same beats for everybody, reduced motion included.
       *
       * What that setting asks to be spared is movement, not the game: it is a
       * request not to have things flung across the screen, not a request to be
       * told less about what happened. So nothing here travels for those
       * players — the stylesheet's `prefers-reduced-motion` block takes the
       * transitions off the dots and the projectiles — but the chain still goes
       * off a wave at a time, and each wave is still held long enough to read.
       * Timing is decided here; motion is decided there, and neither needs to
       * know about the other.
       *
       * It also used to be worth real time. The board refuses input while a
       * move is crossing it and the server holds the clock for exactly that
       * long, so a cascade skipped through in a fifth of a second was a fifth
       * of a second of clock where everybody else spent seconds.
       */
      const squareUp = SQUARE_UP_MS;
      const flyMs = FLIGHT_MS;

      const steps = move.steps;
      if (steps.length === 0) {
        // A move that sets nothing off is still a move a drop can land at the
        // end of, and most moves are that move. The final grid already holds
        // the marker, so it is taken back out here and put in again on the beat
        // below — otherwise it would blink on with the tap and then play its
        // landing pop a third of a second later, having been on screen the
        // whole time.
        const quietDrop = move.drop;
        publish(
          showGrid(
            quietDrop
              ? applyUpdates(cloneGrid(finalGame.grid), [
                  { r: quietDrop.r, c: quietDrop.c, dots: 0, owner: null },
                ])
              : cloneGrid(finalGame.grid),
          ),
          eliminated,
        );
        // Nothing went off, but the dots still swing round into their new
        // layout — every opening circle goes down this way, and so does every
        // tap that leaves a circle short of bursting. The board is that turn's
        // until they have, which is `moveShowMs(0)`.
        timers.current.push(
          setTimeout(() => {
            settle(false);
            onSettled?.(seq);
            if (quietDrop) {
              // Grid and marker in the one commit, so the icon is born already
              // carrying its landing pop rather than appearing and then popping.
              // Nothing changes hands, so there is nothing to republish.
              bumpGrid([quietDrop]);
              setDropped(cellKey(quietDrop.r, quietDrop.c));
              play("power", 0.72);
            }
          }, squareUp),
        );
        return;
      }

      // The gap between one blast landing and the next going off is exactly the
      // squaring-up beat, so every explosion in the chain is paced like the tap
      // that started it — no matter how far the cascade runs.
      const perStep = squareUp + flyMs;
      const lead = squareUp;
      // What the waves sound at: the board's own pacing, with a floor under it
      // so that a cascade could never arrive as a single click however fast it
      // were shown. The board is well clear of that floor as things stand.
      const perSound = Math.max(perStep, CAPTURE_GAP_MS);
      setDotMoveMs(Math.round(squareUp * 0.94));
      const mover = game.players[move.playerIndex];
      const color = mover ? colorFor(mover.color).main : GREY.main;

      // Sorted into the moments they belong to before any timer is set: a wave
      // callout rides the landing of its wave, and one with no wave waits for
      // the board to come free.
      const byStep = new Map<number, Callout[]>();
      const onSettleCallouts: Callout[] = [];
      for (const co of move.callouts) {
        if (co.step === null) {
          onSettleCallouts.push(co);
          continue;
        }
        const sameStep = byStep.get(co.step);
        if (sameStep) sameStep.push(co);
        else byStep.set(co.step, [co]);
      }

      /**
       * The running clock the whole move is scheduled off. A step advances it
       * by its own length — a wave by `perStep`, a power-up by the held beat it
       * owns — rather than everything being `lead + i * perStep`, which only
       * held while every step was the same length.
       */
      let at = lead;
      /** How many waves have been placed: the pitch climbs with those, not with steps. */
      let wavesPlaced = 0;
      /** The last capture sound placed, so the floor under their spacing holds. */
      let lastSound = -Infinity;

      steps.forEach((step, i) => {
        const effect = step.effect;
        if (effect) {
          // The chain stops for it: the board takes the effect's changes and
          // holds, and the wave after this fires from a board it has changed.
          const fireAt = at;
          const updates = step.updates;
          timers.current.push(
            setTimeout(() => {
              // Crater and Quake change counts without a wave, and a Quake can
              // empty somebody's last circle, so this beat publishes too.
              publish(bumpGrid(updates), eliminated);
              setBursts(NO_BURSTS);
              setLanded(NOWHERE);
              setFiring({ kind: effect.kind, r: effect.r, c: effect.c });
              play("power");
            }, fireAt),
          );
          timers.current.push(setTimeout(() => setFiring(null), fireAt + EFFECT_MS));
          // Its name rises off the mover's chip on the same moment, which is
          // what says which of the six just happened.
          const dueHere = byStep.get(i);
          if (dueHere?.length) {
            timers.current.push(
              setTimeout(() => {
                for (const co of dueHere) onCallout?.(co);
              }, fireAt),
            );
          }
          at += EFFECT_MS;
          return;
        }

        const launchAt = at;
        const waveIndex = wavesPlaced;
        at += perStep;
        wavesPlaced += 1;
        // The whole wave empties together and throws together.
        const emptied = step.exploded.map((e) => ({ r: e.r, c: e.c, dots: 0, owner: null }));
        const wave = new Map<string, Burst>(
          step.exploded.map((e) => [
            cellKey(e.r, e.c),
            { color, flyMs, dirs: dirsFrom(e.r, e.c, game.size, playable), times: e.times },
          ]),
        );

        timers.current.push(
          setTimeout(() => {
            // Deliberately not published: the emptied circles are in the air,
            // still visibly the mover's, and counting the board literally here
            // would drop their count for the length of the flight and then
            // spike it past its old value on the landing. The dip is also
            // exactly what the knockout check would misread.
            bumpGrid(emptied);
            setBursts(wave);
          }, launchAt),
        );

        timers.current.push(
          setTimeout(() => {
            // Same tick as clearing the bursts, so React commits the handover
            // in one paint: each projectile is replaced by the settled circle
            // standing in exactly the spot the projectile had reached. This is
            // the frame the counts step on, and the frame a knockout is shown.
            publish(bumpGrid(step.updates), eliminated);
            setLanded(new Set(step.updates.map((u) => cellKey(u.r, u.c))));
            setBursts(NO_BURSTS);
          }, launchAt + flyMs),
        );

        // One sound to the wave, on the landing rather than on the launch: the
        // squares change hands as the dots arrive, and that is the moment worth
        // marking. Higher for every wave the chain has already been through, so
        // a reaction crossing the board is heard climbing as well as watched
        // spreading — by wave rather than by step, so the climb does not jump a
        // note every time a power-up goes off between two of them.
        const soundAt = Math.max(launchAt + flyMs, lastSound + perSound);
        lastSound = soundAt;
        timers.current.push(setTimeout(() => playCapture(waveIndex), soundAt));

        // On the landing too, the same instant as the sound: what the callout
        // is naming is the fat projectile arriving, not the circle emptying.
        const due = byStep.get(i);
        if (due?.length) {
          timers.current.push(
            setTimeout(() => {
              for (const co of due) onCallout?.(co);
            }, launchAt + flyMs),
          );
        }
      });

      // The last blast has landed and the board is the next player's. One
      // moment for all three of the things that were once separate: the board
      // comes free, the result is allowed to be announced, and anything lined
      // up may go. The walk above ends exactly `SETTLE_MS` short of
      // `moveShowMs(waves, effects)`, which is the same window the server is
      // refusing moves over.
      const drop = move.drop;
      timers.current.push(
        setTimeout(
          () => {
            // A reconciliation as much as a beat: if the animated board somehow
            // never showed a seat at zero, this is where the server's truth wins.
            publish(showGrid(cloneGrid(finalGame.grid)), eliminated);
            setBursts(NO_BURSTS);
            setLanded(NOWHERE);
            setFiring(null);
            settle(false);
            onSettled?.(seq);
            for (const co of onSettleCallouts) onCallout?.(co);
            // A fresh drop arrives with the board coming free, not during the
            // cascade: it was not part of what the move did.
            if (drop) {
              setDropped(cellKey(drop.r, drop.c));
              play("power", 0.72);
            }
          },
          moveShowMs(waveCount, effectCount),
        ),
      );
    } else if (!moveEvent) {
      clearTimers();
      showGrid(cloneGrid(game.grid));
      // Straight from the server, knockouts and all: there is no move on screen
      // to hold anything back from, and a client that has just arrived — a
      // rejoin, a watcher walking in — has to be right about who is already out
      // without ever having watched them go. No sound either; nothing has just
      // happened here.
      commitView({
        counts: cellCounts(game),
        out: game.teams.map((t, i) => (t.status === "eliminated" ? i : -1)).filter((i) => i >= 0),
      });
      setBursts(NO_BURSTS);
      setLanded(NOWHERE);
      setFiring(null);
      // The board catches up to the server at once, but it comes free only when
      // the move that was playing would have finished — the rest of that window
      // still belongs to it as far as the server is concerned. Nothing left to
      // wait for on an ordinary reset (a game starting, a rejoin, a rematch),
      // where there was no move on screen and this is simply now.
      const left = showUntil.current - Date.now();
      if (left <= 0) {
        settle(false);
        return;
      }
      // Busy, and said so rather than assumed: a board reset out from under a
      // cascade is already settling, but one arrived at — a rejoin, a watcher
      // walking in, the wheel of a fresh round — has never been. Left to
      // itself it would call the board free while the server is still refusing
      // moves, and every tap of that window goes nowhere.
      settle(true);
      timers.current.push(setTimeout(() => settle(false), left));
    }
    // Only a new move or a new board starts this over. The callbacks and helpers
    // it leaves out are fresh on every render, and re-running for them would
    // restart a cascade part way across the board.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moveEvent, game, myIndex, onCallout]);

  useEffect(() => clearTimers, []);

  const me = myIndex >= 0 ? game.players[myIndex] : undefined;
  /** The side this player's circles belong to — their seat, in free-for-all. */
  const myTeam = myIndex >= 0 ? teamOf(game, myIndex) : -1;

  /**
   * The phase this player's next turn falls in. The game's phase, except for
   * somebody whose next turn comes after their team's openings are all down:
   * that turn is the first of the game proper, so what they may line up is a
   * circle of their team's rather than an empty square. Placement is the only
   * phase a seat is ever ahead of, so there is nothing else to fold in.
   */
  const myPhase: Phase = myIndex >= 0 ? nextTurnPhase(game, myIndex) : game.phase;

  /**
   * The squares nobody may open on, keyed like everything else on this board.
   * Empty while play is under way — the restriction belongs to the opening and
   * goes the moment the last circle is down.
   *
   * Off the settled board rather than the one on screen. During the opening the
   * two agree within a beat, but the settled board is what a premove is judged
   * against, and there should be one answer to "is this square closed" rather
   * than one for now and another for later.
   *
   * Occupied squares are left out on purpose: they are already unplayable
   * through `targetable`, so "in `blocked`" and "dimmed" can be the same thing.
   */
  const blocked = useMemo(() => {
    if (game.phase !== "placement") return NOWHERE;
    const out = new Set<string>();
    for (let r = 0; r < game.size; r++) {
      for (let c = 0; c < game.size; c++) {
        if (game.grid[r]?.[c]?.owner === null && placementBlocked(game, r, c)) {
          out.add(cellKey(r, c));
        }
      }
    }
    return out;
  }, [game]);

  useEffect(() => {
    if (!premove) return;
    // Checked against the board on screen as well as against the one the server
    // sent. The screen is what says when: a chain takes seconds to cross the
    // board, and the mark should go as the blast reaches that square rather
    // than the moment the move arrives. The server's copy is what says whether:
    // nothing is ever played off a view of the board that has fallen behind.
    const alive =
      me?.status === "active" &&
      !isEnded(game) &&
      // Still the square they picked, and still a square they may play on. The
      // second is not implied by the first: an empty square lined up during the
      // opening is untouched but unplayable once everyone has opened.
      targetable(game.grid[premove.r]?.[premove.c], myPhase, myTeam) &&
      // Still open. A square picked before anybody had opened can be closed by
      // somebody else opening near it, which the plan has no answer to — so it
      // is dropped, exactly as it is when the square is taken outright.
      !blocked.has(cellKey(premove.r, premove.c)) &&
      untouched(grid[premove.r]?.[premove.c], premove) &&
      untouched(game.grid[premove.r]?.[premove.c], premove);
    if (!alive) {
      setPremove(null);
      return;
    }
    // Their turn, and the board has finished showing the move before it. Sent
    // any sooner, this would land on top of the move that freed the board and
    // the two turns would run into one — and the server would refuse it in any
    // case, being the same window it will not take a move over.
    // Read off the ref, not the state beside it: see where that is declared.
    if (canPlay && !settlingRef.current) {
      setPremove(null);
      // The chime below fires on this same moment, and would be an invitation
      // to play a turn that is already being played. Claiming it here is what
      // keeps a premoved turn silent.
      announced.current = true;
      onCell(premove.r, premove.c);
    }
    // onCell is a fresh closure from the parent on every render; this reacts to
    // the board and the premove, not to that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [premove, grid, game, blocked, myPhase, canPlay, settling, myIndex, myTeam, me]);

  /**
   * The board becoming yours. Not the moment the turn arrives, which can be a
   * good many seconds earlier: a cascade is still crossing the board then, and
   * a chime saying "go" over the top of one is simply wrong.
   *
   * Gated on the very thing a square's own clickability is, so that what you
   * hear and what you may do are the same moment by construction — and so a
   * player quick off the mark cannot move before being told they could.
   *
   * Off the ref rather than the state beside it, for the reason given where
   * that is declared; `settling` is in the list to wake this up again.
   */
  useEffect(() => {
    if (!canPlay) {
      announced.current = false;
      return;
    }
    if (settlingRef.current || announced.current) return;
    announced.current = true;
    play("turn");
  }, [canPlay, settling]);

  const armed = premove !== null;
  useEffect(() => {
    onPremove?.(armed);
    // Told when it changes, not every time the parent hands in a new callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [armed]);

  // Every square stays neutral except those held by the team currently
  // choosing a move — all of them, whoever of the team placed or took them —
  // which take their colour — so whose circles are in play
  // is visible to everyone at the table, not just to whoever is on turn.
  //
  // The mover keeps it for as long as their move owns the board: the turn has
  // already been advanced in the state that arrived with the move, and tinting
  // the next player's circles while the mover's chain is still crossing the
  // board would say the turn had passed before it had. A pleasant side effect —
  // as the chain spreads, squares taking the mover's colour take the tint with
  // them.
  const activeTeam =
    settling && moveEvent
      ? teamOf(game, moveEvent.move.playerIndex)
      : isEnded(game)
        ? -1
        : teamOf(game, game.currentTurn);
  const activeTeamColor = game.teams[activeTeam]?.color;
  const activeTint = activeTeamColor === undefined ? undefined : colorFor(activeTeamColor).tint;

  // The square play was last on, marked in the colour of whoever put it there —
  // their team's colour, which is theirs.
  const last = game.lastMove;
  const lastCell = last ? cellKey(last.r, last.c) : null;
  const lastColor = last ? boardColor(game.teams[teamOf(game, last.seat)]) : null;
  const lastName = last ? game.players[last.seat]?.name : null;
  // The mark lands with a flash of colour, but only for a move actually watched
  // arriving: a board picked up part way through has a last move to point at,
  // and nothing that has just happened on it. Keyed by the move, so two taps on
  // the same square flash twice rather than once.
  const flashSeq =
    moveEvent && cellKey(moveEvent.move.tap.r, moveEvent.move.tap.c) === lastCell ? moveEvent.seq : null;

  // Anyone with a turn still to come may line one up — including the opening,
  // where the plan is a square to start on rather than a circle to grow. Not a
  // watcher, who has no seat to play from. Somebody who has already put their
  // opening circle down is included too: their next turn is the first of the
  // game proper, and lining that up while the rest of the table opens is
  // exactly what `myPhase` is for.
  const canQueue = !isEnded(game) && me?.status === "active";
  const myColor = me ? boardColor(game.teams[myTeam]) : null;

  /**
   * The board to draw. Normally the one held here — the game's, played out a
   * wave at a time — but a round of a cup can deal a board of a different width
   * to the one before it, and this component is not remounted between rounds.
   * The render that arrives with the new game therefore still has the old
   * board's grid in state, and drawing that against the new game's mask reads
   * off the end of it. The server's grid is what to draw until the effect above
   * has caught up, which is the very next commit.
   */
  const shown = grid.length === game.size ? grid : game.grid;

  // The bubble is only ever as alive as the marker it points at. Read off `shown`
  // rather than off `game.grid`: the icon is drawn from `shown`, so the two go
  // together — a chain that collects this drop takes the bubble with it on the
  // same frame, seconds before the server's grid says so.
  // Optional chaining throughout: a cup can deal a narrower board between rounds.
  const tipKind = tip ? shown[tip.r]?.[tip.c]?.power : undefined;

  // Keep the state honest, so a bubble that has stopped rendering is not still
  // sitting there gating the swallow below.
  useEffect(() => {
    if (tip && !tipKind) setTip(null);
  }, [tip, tipKind]);

  useEffect(() => {
    if (!tipKind) return;
    // Anything that is not a real square closes the bubble and is then left
    // alone — void cells, the page around the board, the controls above it. The
    // squares themselves are handled by their own click below, which is where
    // the swallow lives; catching them here as well would close the bubble on
    // pointerdown and leave that handler unable to tell it should swallow.
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Element && e.target.closest(".cell:not(.void)"))) setTip(null);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTip(null);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [tipKind]);

  /** Pick this square for the next turn, or let it go if it is already picked. */
  const toggle = (r: number, c: number) =>
    setPremove((p) => {
      if (p?.r === r && p.c === c) return null;
      const cell = game.grid[r]?.[c];
      return cell ? { r, c, owner: cell.owner, dots: cell.dots } : p;
    });

  return (
    <div
      // A Quake has no single square to fire from — it takes a dot off every
      // circle there is — so it is marked on the board itself rather than on a
      // cell that would be arbitrary.
      className={`board${firing?.kind === "quake" ? " quaking" : ""}`}
      style={
        {
          // Not plain `1fr`, which has a hidden minimum: the square's own
          // min-content width, which it takes from its height. Safari reuses the
          // old height when the board narrows, so after an iPhone turned from
          // landscape back to portrait the board was 398px wide but its columns
          // stayed at landscape's 119px and ran off the page. Same fix as
          // MiniBoard's.
          gridTemplateColumns: `repeat(${game.size}, minmax(0, 1fr))`,
          "--size": game.size,
          "--dot-move": `${dotMoveMs}ms`,
        } as React.CSSProperties
      }
    >
      {shown.map((row, r) =>
        row.map((cell, c) => {
          const key = cellKey(r, c);
          // Not part of the map. Drawn as nothing at all — no tile, so the page
          // shows through and the board reads as a silhouette cut out of the
          // grid. It still has to occupy its slot, or every row below it shifts
          // by a square. Deliberately not a `<button>` and deliberately without
          // a label: it is not a square, so it should be neither announced nor
          // tabbed to.
          if (!playable[r]?.[c]) {
            return <div key={key} className="cell void" aria-hidden="true" />;
          }
          // Closed to an opening — either somebody has already opened within two
          // steps of it, or it is the middle, which is shut to everybody.
          // Neither played now nor lined up for later.
          const shut = blocked.has(key);
          const shutMiddle = shut && isMiddle(game.size, r, c);
          const clickable = canPlay && !settling && targetable(cell, game.phase, myTeam) && !shut;
          const owner = cell.owner;
          const holder = owner != null ? game.teams[owner] : null;
          const circleColor = holder == null ? null : boardColor(holder);
          const burst = bursts.get(key);
          const justLanded = landed.has(key);
          const marked = key === lastCell;
          // Read off the game rather than off the board on screen: what they are
          // choosing is a move for later, so it is the settled square that is
          // theirs to choose, not whatever a cascade is passing through now.
          const premovable =
            canQueue && !clickable && targetable(game.grid[r]?.[c], myPhase, myTeam) && !shut;
          const premoved = premove?.r === r && premove.c === c;
          // Whose it is: a team's in team mode, where a circle has no single
          // owner, and the player's otherwise — the same index there.
          const whose =
            owner == null
              ? ""
              : game.teamMode
                ? `${holder ? colorFor(holder.color).name : "A"} team's`
                : `${game.players[owner]?.name}'s`;
          const what =
            owner == null
              ? `Empty square ${r + 1},${c + 1}`
              : `${whose} circle with ${cell.dots} dot${cell.dots === 1 ? "" : "s"}`;
          // Why a tap did nothing comes first: it is the only one of the three
          // notes that answers that.
          // The middle gets its own words. It is shut on an empty board, where
          // "too close to another player" would name a player who isn't there.
          // A drop sitting here, waiting to be collected. Only ever on an empty
          // square, so it can never be hidden under somebody's circle.
          const power = owner == null ? cell.power : undefined;
          // This square's own power-up going off, right now. Quake is left out:
          // it belongs to the whole board and is marked there.
          const fires = firing && firing.kind !== "quake" && firing.r === r && firing.c === c;
          const notes = [
            shutMiddle ? "the middle square is closed" : shut ? "too close to another player" : "",
            power ? `${powerUpByKind(power).label} power-up` : "",
            marked ? `${lastName} played here` : "",
            premoved ? "premove set" : "",
          ]
            .filter(Boolean)
            .join(", ");
          return (
            <button
              key={key}
              data-kind={fires ? firing.kind : undefined}
              className={`cell${power ? " has-power" : ""}${shut ? " blocked" : ""}${clickable ? " clickable" : ""}${premovable ? " premovable" : ""}${burst ? " bursting" : ""}${fires ? " firing" : ""}`}
              style={activeTint && owner === activeTeam ? { backgroundColor: activeTint } : undefined}
              onClick={() => {
                // A drop is inert during play, so it has nothing to swallow:
                // opening, swapping and closing all happen straight off the tap.
                if (power) {
                  setTip((t) => (t?.r === r && t.c === c ? null : { r, c }));
                  return;
                }
                // Any other square with a bubble up: dismissal only. The move it
                // would otherwise have been is deliberately spent.
                if (tipKind) {
                  setTip(null);
                  return;
                }
                if (clickable) {
                  // Playing by hand settles it, so anything lined up is moot —
                  // and would otherwise still be sitting armed during the beat
                  // after this move, to be sent as a second one.
                  setPremove(null);
                  onCell(r, c);
                } else if (premovable) toggle(r, c);
              }}
              aria-label={notes ? `${what} — ${notes}` : what}
              aria-describedby={tipKind && tip?.r === r && tip.c === c ? "power-tip" : undefined}
            >
              {marked && lastColor && (
                <span className="last-move" style={{ "--last": lastColor } as React.CSSProperties}>
                  {flashSeq !== null && <span key={flashSeq} className="last-flash" />}
                </span>
              )}

              {/* The drop itself, drawn in its own ink rather than in anybody's
                  colour, so a marker can never be mistaken for a circle. */}
              {power && (
                <span className={`power${dropped === key ? " landing" : ""}${marked ? " inside" : ""}`}>
                  <PowerUpIcon kind={power} />
                </span>
              )}

              {owner != null && cell.dots > 0 && circleColor && (
                <span
                  className="circle"
                  style={{
                    backgroundColor: circleColor,
                    // Already at full size as the projectile, so its entry
                    // animation has nothing left to do.
                    ...(justLanded ? { "--enter-circle": "1" } : null),
                  }}
                >
                  {dotPositions(cell.dots).map((dot, i, all) => (
                    <span
                      key={i}
                      className="dot"
                      style={dotStyle(dot, all.length, justLanded) as React.CSSProperties}
                    />
                  ))}
                </span>
              )}

              {/* After the circle, so on a crowded board — where the ring comes
                  down almost onto the circle's rim — it reads as an outline
                  around it rather than disappearing behind it. */}
              {premoved && myColor && (
                <span
                  className={`premove${marked ? " inside" : ""}`}
                  style={{ "--pre": myColor } as React.CSSProperties}
                />
              )}

              {burst?.dirs.map((dir) => (
                <span
                  key={dir}
                  className={`projectile ${dir}`}
                  style={{ backgroundColor: burst.color, animationDuration: `${burst.flyMs}ms` }}
                >
                  {/* Carries its dots, so what flies out is the finished
                        circle rather than a blank disc that grows them on
                        arrival. Full size and opacity from the outset, and as
                        many dots as this blast is about to deliver. */}
                  {dotPositions(burst.times).map((dot, i, all) => (
                    <span
                      key={i}
                      className="dot"
                      style={dotStyle(dot, all.length, true) as React.CSSProperties}
                    />
                  ))}
                </span>
              ))}
            </button>
          );
        }),
      )}

      {/* What the tapped drop says about itself. Last child of the board, so it
          paints over every square. */}
      {tipKind && tip && (
        <div
          className="power-tip"
          id="power-tip"
          role="tooltip"
          // Below a drop in the top half of the board, above one in the bottom
          // half, so it never hangs off the end. Its horizontal clamp and the
          // arrow's are decided in CSS; see the stylesheet.
          data-above={tip.r * 2 >= game.size ? "" : undefined}
          style={{ "--tip-r": tip.r, "--tip-c": tip.c } as React.CSSProperties}
        >
          <span className="power-tip-head">
            <span className="power-tip-icon">
              <PowerUpIcon kind={tipKind} />
            </span>
            <strong>{powerUpByKind(tipKind).label}</strong>
          </span>
          <span className="power-tip-blurb">{powerUpByKind(tipKind).blurb}</span>
          <span className="power-tip-arrow" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
