import { useEffect, useState } from 'react';
import { colorFor } from '../colors';
import { dotPositions, dotStyle } from '../dots';

export interface MiniCell {
  owner: number | null;
  dots: number;
}

/** One frame is a small grid; the board loops through them to animate a rule. */
export type MiniFrame = MiniCell[][];

/** Shorthands so the frame tables below stay readable. */
export const e: MiniCell = { owner: null, dots: 0 };
export const cell = (owner: number, dots: number): MiniCell => ({ owner, dots });

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export default function MiniBoard({
  frames,
  interval = 1400,
  label,
}: {
  /** Defined at module scope by callers so the identity stays stable. */
  frames: MiniFrame[];
  interval?: number;
  label: string;
}) {
  const [reduced] = useState(prefersReducedMotion);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (reduced || frames.length < 2) return;
    const timer = setInterval(() => setIndex((i) => (i + 1) % frames.length), interval);
    return () => clearInterval(timer);
  }, [frames, interval, reduced]);

  // With reduced motion we show the end state rather than looping.
  const grid = reduced ? frames[frames.length - 1] : frames[index];

  return (
    <div
      className="mini-board"
      style={{ gridTemplateColumns: `repeat(${grid[0].length}, 1fr)` }}
      role="img"
      aria-label={label}
    >
      {grid.map((row, r) =>
        row.map((c, i) => (
          <div key={`${r}-${i}`} className="mini-cell">
            {c.owner !== null && c.dots > 0 && (
              <span className="mini-circle" style={{ backgroundColor: colorFor(c.owner).main }}>
                {dotPositions(c.dots).map((dot, d, all) => (
                  <span
                    key={d}
                    className="mini-dot"
                    style={dotStyle(dot, all.length) as React.CSSProperties}
                  />
                ))}
              </span>
            )}
          </div>
        )),
      )}
    </div>
  );
}
