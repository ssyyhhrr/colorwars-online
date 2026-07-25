import { useEffect, useRef, useState } from 'react';
import type { Cell, CellUpdate, GameState } from '../../../shared/types';
import type { MoveEvent } from '../App';
import { GREY, colorFor } from '../colors';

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

function dotPositions(dots: number): [number, number][] {
  switch (dots) {
    case 1:
      return [[50, 50]];
    case 2:
      return [
        [31, 50],
        [69, 50],
      ];
    case 3:
      return [
        [50, 29],
        [31, 67],
        [69, 67],
      ];
    case 4:
      return [
        [31, 31],
        [69, 31],
        [31, 69],
        [69, 69],
      ];
    default:
      // 5+ only appears transiently mid-chain
      return [
        [31, 31],
        [69, 31],
        [31, 69],
        [69, 69],
        [50, 50],
      ];
  }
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
  const [booms, setBooms] = useState<Set<string>>(new Set());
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
      setGrid((g) => applyUpdates(g, [move.tap]));
      const steps = move.steps;
      if (steps.length === 0) {
        setAnimating(false);
        setGrid(cloneGrid(finalGame.grid));
        return;
      }
      setAnimating(true);
      const delay = Math.max(80, Math.min(180, Math.floor(3500 / steps.length)));
      steps.forEach((step, i) => {
        timers.current.push(
          setTimeout(() => {
            setGrid((g) => applyUpdates(g, step.updates));
            const key = `${step.exploded.r},${step.exploded.c}`;
            setBooms((b) => new Set(b).add(key));
            timers.current.push(
              setTimeout(() => {
                setBooms((b) => {
                  const next = new Set(b);
                  next.delete(key);
                  return next;
                });
              }, 320),
            );
          }, 140 + delay * (i + 1)),
        );
      });
      timers.current.push(
        setTimeout(() => {
          setGrid(cloneGrid(finalGame.grid));
          setAnimating(false);
        }, 140 + delay * (steps.length + 1)),
      );
    } else if (!moveEvent) {
      clearTimers();
      setGrid(cloneGrid(game.grid));
      setAnimating(false);
      setBooms(new Set());
    }
  }, [moveEvent, game]);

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
          const key = `${r},${c}`;
          return (
            <button
              key={key}
              className={`cell${clickable ? ' clickable' : ''}${booms.has(key) ? ' boom' : ''}`}
              style={clickable && myTint ? { backgroundColor: myTint } : undefined}
              onClick={() => clickable && onCell(r, c)}
              aria-label={
                owner == null
                  ? `Empty square ${r + 1},${c + 1}`
                  : `${game.players[owner]?.name}'s circle with ${cell.dots} dot${cell.dots === 1 ? '' : 's'}`
              }
            >
              {owner != null && cell.dots > 0 && circleColor && (
                <span
                  className="circle"
                  key={`${owner}-${cell.dots}`}
                  style={{ backgroundColor: circleColor }}
                >
                  {dotPositions(cell.dots).map(([x, y], i) => (
                    <span key={i} className="dot" style={{ left: `${x}%`, top: `${y}%` }} />
                  ))}
                </span>
              )}
            </button>
          );
        }),
      )}
    </div>
  );
}
