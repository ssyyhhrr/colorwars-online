import { useEffect, useRef, useState } from 'react';
import type { Cell, CellUpdate, GameState } from '../../../shared/types';
import type { MoveEvent } from '../App';
import { GREY, colorFor } from '../colors';
import { dotPositions, dotStyle } from '../dots';

type Dir = 'up' | 'down' | 'left' | 'right';

/** A circle mid-explosion: emptied, with a copy flying at each neighbour. */
interface Burst {
  r: number;
  c: number;
  color: string;
  dirs: Dir[];
  flyMs: number;
}

/** Beat before the first blast, so the tapped circle's dots can turn into a square. */
const TAP_LEAD_MS = 340;
const CHAIN_BUDGET_MS = 3600;

function cloneGrid(grid: Cell[][]): Cell[][] {
  return grid.map((row) => row.map((cell) => ({ ...cell })));
}

function applyUpdates(grid: Cell[][], updates: CellUpdate[]): Cell[][] {
  const next = cloneGrid(grid);
  for (const u of updates) {
    next[u.r][u.c] = { owner: u.owner, dots: u.dots };
  }
  return next;
}

function directionTo(from: { r: number; c: number }, to: CellUpdate): Dir | null {
  if (to.c === from.c && to.r === from.r - 1) return 'up';
  if (to.c === from.c && to.r === from.r + 1) return 'down';
  if (to.r === from.r && to.c === from.c - 1) return 'left';
  if (to.r === from.r && to.c === from.c + 1) return 'right';
  return null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export default function Board({
  game,
  moveEvent,
  myIndex,
  canPlay,
  onCell,
}: {
  game: GameState;
  moveEvent: MoveEvent | null;
  myIndex: number;
  canPlay: boolean;
  onCell: (r: number, c: number) => void;
}) {
  const [grid, setGrid] = useState<Cell[][]>(() => cloneGrid(game.grid));
  const [animating, setAnimating] = useState(false);
  const [burst, setBurst] = useState<Burst | null>(null);
  const [reduced] = useState(prefersReducedMotion);
  const lastSeq = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const clearTimers = () => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  };

  useEffect(() => {
    if (moveEvent && moveEvent.seq !== lastSeq.current) {
      lastSeq.current = moveEvent.seq;
      clearTimers();
      const { move, game: finalGame } = moveEvent;

      // The tap lands at once; its dots rotate into their new layout on their own.
      setGrid((g) => applyUpdates(g, [move.tap]));
      setBurst(null);

      const steps = move.steps;
      if (steps.length === 0) {
        setGrid(cloneGrid(finalGame.grid));
        setAnimating(false);
        return;
      }
      setAnimating(true);

      const lead = reduced ? 0 : TAP_LEAD_MS;
      const perStep = reduced
        ? 60
        : Math.max(180, Math.min(420, Math.round(CHAIN_BUDGET_MS / steps.length)));
      // The rest of each step is a pause, so a circle that has just been pushed
      // to four dots can be seen squaring up before it goes off in turn.
      const flyMs = Math.round(perStep * 0.72);
      const color = colorFor(move.playerIndex).main;

      steps.forEach((step, i) => {
        const launchAt = lead + i * perStep;
        const source = step.updates.find(
          (u) => u.r === step.exploded.r && u.c === step.exploded.c,
        );
        const neighbours = step.updates.filter((u) => u !== source);

        timers.current.push(
          setTimeout(() => {
            if (source) setGrid((g) => applyUpdates(g, [source]));
            setBurst({
              r: step.exploded.r,
              c: step.exploded.c,
              color,
              flyMs,
              dirs: neighbours
                .map((n) => directionTo(step.exploded, n))
                .filter((d): d is Dir => d !== null),
            });
          }, launchAt),
        );

        timers.current.push(
          setTimeout(() => {
            setGrid((g) => applyUpdates(g, neighbours));
            setBurst(null);
          }, launchAt + flyMs),
        );
      });

      timers.current.push(
        setTimeout(
          () => {
            setGrid(cloneGrid(finalGame.grid));
            setBurst(null);
            setAnimating(false);
          },
          lead + steps.length * perStep + 40,
        ),
      );
    } else if (!moveEvent) {
      clearTimers();
      setGrid(cloneGrid(game.grid));
      setBurst(null);
      setAnimating(false);
    }
  }, [moveEvent, game, reduced]);

  useEffect(() => clearTimers, []);

  const myTint = myIndex >= 0 ? colorFor(myIndex).tint : undefined;

  return (
    <div
      className="board"
      style={{ gridTemplateColumns: `repeat(${game.size}, 1fr)`, ['--size' as any]: game.size }}
    >
      {grid.map((row, r) =>
        row.map((cell, c) => {
          const clickable =
            canPlay &&
            !animating &&
            (game.phase === 'placement' ? cell.owner === null : cell.owner === myIndex);
          const owner = cell.owner;
          const ownerStatus = owner != null ? game.players[owner]?.status : null;
          const circleColor =
            owner == null ? null : ownerStatus === 'abandoned' ? GREY.main : colorFor(owner).main;
          const bursting = burst?.r === r && burst?.c === c;
          const key = `${r},${c}`;
          return (
            <button
              key={key}
              className={`cell${clickable ? ' clickable' : ''}${bursting ? ' bursting' : ''}`}
              style={clickable && myTint ? { backgroundColor: myTint } : undefined}
              onClick={() => clickable && onCell(r, c)}
              aria-label={
                owner == null
                  ? `Empty square ${r + 1},${c + 1}`
                  : `${game.players[owner]?.name}'s circle with ${cell.dots} dot${cell.dots === 1 ? '' : 's'}`
              }
            >
              {owner != null && cell.dots > 0 && circleColor && (
                <span className="circle" style={{ backgroundColor: circleColor }}>
                  {dotPositions(cell.dots).map((dot, i, all) => (
                    <span
                      key={i}
                      className="dot"
                      style={dotStyle(dot, all.length) as React.CSSProperties}
                    />
                  ))}
                </span>
              )}

              {bursting && (
                <>
                  {/* What is left of the circle that went off. */}
                  <span
                    className="burst-flash"
                    style={{
                      backgroundColor: burst.color,
                      animationDuration: `${Math.round(burst.flyMs * 0.65)}ms`,
                    }}
                  />
                  {burst.dirs.map((dir) => (
                    <span
                      key={dir}
                      className={`projectile ${dir}`}
                      style={{
                        backgroundColor: burst.color,
                        animationDuration: `${burst.flyMs}ms`,
                      }}
                    >
                      <span className="projectile-dot" />
                    </span>
                  ))}
                </>
              )}
            </button>
          );
        }),
      )}
    </div>
  );
}
