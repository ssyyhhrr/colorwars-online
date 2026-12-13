import { useEffect, useRef, useState } from "react";
import { colorFor } from "../../../shared/colors";
import { teamOf } from "../../../shared/game";
import { REVEAL_SPIN_MS, REVEAL_TOTAL_MS } from "../../../shared/timing";
import type { GameState } from "../../../shared/types";

const R = 100;
/** Full turns before it starts slowing, so the landing isn't obvious early. */
const TURNS = 4;
/** A needle at the hub, pointing at twelve o'clock. The wheel turns under it. */
const POINTER = 0;
/** Where names sit, far enough out to clear the needle's tip. */
const NAME_R = 78;

const point = (deg: number, radius: number): [number, number] => {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [radius * Math.cos(rad), radius * Math.sin(rad)];
};

/** A pie slice from `from` to `to`, measured clockwise from twelve o'clock. */
function slice(from: number, to: number): string {
  const [x1, y1] = point(from, R);
  const [x2, y2] = point(to, R);
  const large = to - from > 180 ? 1 : 0;
  return `M 0 0 L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
}

/**
 * Names now run around the wheel rather than out from the hub, so that the one
 * stopped under the needle reads straight across instead of bottom-to-top. That
 * trades the radius for the arc of a single slice, which shrinks as players are
 * added — so the type and the names shrink with it.
 */
function nameFit(players: number): { font: number; chars: number } {
  const arc = (2 * Math.PI * NAME_R) / players;
  const font = players <= 4 ? 13 : players <= 6 ? 11 : 9.5;
  // Roughly the width of a bold character at this size.
  return { font, chars: Math.max(6, Math.min(12, Math.floor(arc / (font * 0.58)))) };
}

const shorten = (name: string, max: number) => (name.length > max ? `${name.slice(0, max - 1)}…` : name);

/**
 * The draw for who goes first: a wheel of the players, spun and landed on the
 * starting seat. The seat is picked by the server — the wheel is told where to
 * stop, it does not decide.
 */
/**
 * Just enough to keep the needle off the dividing line itself, where it would
 * read as a glitch rather than a close call. Everything short of that is fair
 * game: the wheel should look like it stopped whereever it stopped.
 */
const EDGE_MARGIN_DEG = 1.5;

export default function StartReveal({
  game,
  myIndex,
  spin: spinFraction,
  onDone,
}: {
  game: GameState;
  myIndex: number;
  /** Where in the winning slice to stop, 0 to 1. Comes from the server so that
      every player watches the same wheel stop in the same place. */
  spin: number;
  onDone: () => void;
}) {
  /**
   * Whose slice the needle stops on, fixed when the wheel first appears.
   *
   * Deliberately not re-read from `game.currentTurn` on later renders, for the
   * same reason `onDone` below is held in a ref. The draw has to last exactly
   * `REVEAL_TOTAL_MS` because that is the window the server holds the opening
   * clock over — and the server fixes that window at `game:start` and never
   * extends it. Walking out has no grace period, so a seat leaving mid-draw
   * hands the turn on at once; read live, that would move the landing, re-arm
   * the timers below from zero, and leave the wheel up for another full spin
   * after the clock had already started on somebody who cannot reach the board.
   *
   * The wheel is a record of what was drawn, so it goes on showing what was
   * drawn. Somebody leaving during it is announced the way every other
   * departure is — their chip greys and the table is told.
   */
  // One slice per side — per player in free-for-all, where every seat is a
  // team and the two indices agree, and per team otherwise, labelled with its
  // members. It lands on the opener's team.
  const winnerRef = useRef(teamOf(game, game.currentTurn));
  const winner = winnerRef.current;
  const n = game.teams.length;
  const seg = 360 / n;
  const fit = nameFit(n);
  const [spin, setSpin] = useState(0);
  const [settled, setSettled] = useState(false);
  const [reduced] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );

  // Anywhere across the winning slice, edges included — stopping dead on the
  // middle every time reads as staged rather than spun.
  const margin = Math.min(EDGE_MARGIN_DEG, seg * 0.1);
  const clamped = Math.min(Math.max(spinFraction, 0), 1);
  const landing = winner * seg + margin + clamped * (seg - 2 * margin);
  const target = TURNS * 360 + POINTER - landing;

  /**
   * Read through a ref, and deliberately not in the effect's dependency list.
   *
   * The draw has to last exactly `REVEAL_TOTAL_MS`, because that is the window
   * the server holds the opening player's clock over. A callback in the deps
   * cannot deliver that: the parent passes a fresh closure on every render, so
   * every unrelated re-render during the draw — a spectator arriving, somebody's
   * tab dropping, a toast — would tear the timers down and arm them again from
   * zero, leaving the wheel up after the clock had already started. Kept here
   * rather than asked of the caller so the component is right whatever it is
   * handed.
   */
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    const finish = () => doneRef.current();
    if (reduced) {
      setSpin(POINTER - landing);
      setSettled(true);
      // The same window as the spun version, not just its held tail. What
      // reduced motion asks to be spared is the movement, and the server holds
      // the clock and refuses moves for the whole of `REVEAL_TOTAL_MS` either
      // way — ending sooner only buys a stretch where the board says it is your
      // turn and every tap is refused.
      const t = setTimeout(finish, REVEAL_TOTAL_MS);
      return () => clearTimeout(t);
    }
    // A frame at zero first, so the browser has a starting value to animate
    // from; setting it during the same paint would jump straight there.
    const start = requestAnimationFrame(() => setSpin(target));
    const land = setTimeout(() => setSettled(true), REVEAL_SPIN_MS);
    const done = setTimeout(finish, REVEAL_TOTAL_MS);
    return () => {
      cancelAnimationFrame(start);
      clearTimeout(land);
      clearTimeout(done);
    };
  }, [target, landing, reduced]);

  return (
    <div className="overlay clear page reveal-overlay">
      <div className="overlay-card reveal-card">
        <p className="reveal-label">{settled ? "Goes first" : "Spinning…"}</p>

        <div className="wheel-wrap">
          <svg className="wheel" viewBox="-110 -110 220 220" role="img" aria-label="Wheel of players">
            <g
              className={`wheel-spin${reduced ? " instant" : ""}`}
              style={{ transform: `rotate(${spin}deg)`, ["--spin-ms" as string]: `${REVEAL_SPIN_MS}ms` }}
            >
              {game.teams.map((team, i) => {
                const names = team.members.map((m) => game.players[m]?.name ?? "");
                const label = game.teamMode ? names.join(" & ") : (names[0] ?? "");
                const from = i * seg;
                const mid = from + seg / 2;
                const [tx, ty] = point(mid, NAME_R);
                // Names follow the slice round the wheel, with no flipping for
                // the far side: turning some of them would put the winner
                // upside down whenever its slice happened to start down there,
                // and the one under the needle is the only one being read.
                return (
                  <g key={team.members.map((m) => game.players[m]?.id).join()}>
                    <path d={slice(from, from + seg)} fill={colorFor(team.color).main} />
                    <text
                      className="wheel-name"
                      x={0}
                      y={0}
                      fontSize={fit.font}
                      transform={`translate(${tx.toFixed(2)} ${ty.toFixed(2)}) rotate(${mid})`}
                      textAnchor="middle"
                      dominantBaseline="central"
                    >
                      {shorten(label, fit.chars)}
                    </text>
                  </g>
                );
              })}
              <circle r={R} className="wheel-rim" />
            </g>

            {/* The needle does not turn — it is the wheel that moves beneath
                it. Drawn last so it sits over the slices. */}
            <path className="wheel-pointer" d="M 0 -62 L 11 -6 L 0 9 L -11 -6 Z" />
            <circle r={8.5} className="wheel-hub" />
          </svg>
        </div>

        <h3 className={`reveal-name${settled ? " settled" : ""}`}>
          {settled
            ? game.teamMode
              ? myIndex >= 0 && teamOf(game, myIndex) === winner
                ? "Your team goes first!"
                : colorFor(game.teams[winner]?.color ?? 0).name
              : winner === myIndex
                ? "You go first!"
                : game.players[game.teams[winner]?.members[0] ?? winner]?.name
            : " "}
        </h3>
      </div>
    </div>
  );
}
