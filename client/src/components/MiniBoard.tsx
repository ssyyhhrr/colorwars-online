import { useEffect, useState } from 'react';
import { colorFor } from '../../../shared/colors';
import { dotPositions, dotStyle } from '../dots';

export interface MiniCell {
  /**
   * Index into PLAYER_COLORS, or null for an empty square. These illustrations
   * have no players behind them — just a colour and its rival.
   */
  color: number | null;
  dots: number;
  /** Ringed as a move lined up for later, the way the real board marks one. */
  premove?: boolean;
}

/** One frame is a small grid; the board loops through them to animate a rule. */
export type MiniFrame = MiniCell[][];

/** Shorthands so the frame tables below stay readable. */
export const e: MiniCell = { color: null, dots: 0 };
export const cell = (color: number, dots: number): MiniCell => ({ color, dots });
/** The same circle, with a move lined up on it. */
export const lined = (color: number, dots: number): MiniCell => ({
  color,
  dots,
  premove: true,
});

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
            {c.color !== null && c.dots > 0 && (
              <span className="mini-circle" style={{ backgroundColor: colorFor(c.color).main }}>
                {dotPositions(c.dots).map((dot, d, all) => (
                  <span
                    key={d}
                    className="mini-dot"
                    style={dotStyle(dot, all.length) as React.CSSProperties}
                  />
                ))}
              </span>
            )}

            {/* After the circle, as on the real board: at this size the ring
                comes down onto the rim, and reads as an outline around it. */}
            {c.premove && c.color !== null && (
              <span
                className="mini-premove"
                style={{ '--pre': colorFor(c.color).main } as React.CSSProperties}
              />
            )}
          </div>
        )),
      )}
    </div>
  );
}
