import { useEffect, useState } from "react";
import { colorFor } from "../../../shared/colors";
import { dotPositions, dotStyle } from "../dots";

export interface MiniCell {
  /**
   * Index into PLAYER_COLORS, or null for an empty square. These illustrations
   * have no players behind them — just a colour and its rival.
   */
  color: number | null;
  dots: number;
  /** Ringed as a move lined up for later, the way the real board marks one. */
  premove?: boolean;
  /**
   * Not part of the map — a hole rather than a square. Drawn as nothing at all,
   * exactly as the real board draws one, so a silhouette preview reads the same
   * way the board it is previewing will.
   */
  void?: boolean;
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
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export default function MiniBoard({
  frames,
  interval = 1400,
  label,
  className,
  decorative = false,
}: {
  /** Defined at module scope by callers so the identity stays stable. */
  frames: MiniFrame[];
  interval?: number;
  label: string;
  /** A modifier alongside `.mini-board`, for callers that want another size. */
  className?: string;
  /**
   * Nothing here that the words beside it do not already say. Used by the map
   * picker, where the tile carries the shape's name in text right underneath —
   * announcing the grid as well would read the same answer out twice.
   */
  decorative?: boolean;
}) {
  const [reduced] = useState(prefersReducedMotion);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (reduced || frames.length < 2) return;
    const timer = setInterval(() => setIndex((i) => (i + 1) % frames.length), interval);
    return () => clearInterval(timer);
  }, [frames, interval, reduced]);

  // With reduced motion we show the end state rather than looping.
  // The frames can be swapped for a shorter set while the index is part way
  // through the old one, so it wraps rather than reading off the end.
  const grid = (reduced ? frames[frames.length - 1] : frames[index % Math.max(1, frames.length)]) ?? [];

  // `minmax(0, 1fr)` rather than `1fr`, whose hidden `auto` floor is the
  // cells' min-content width. A square cell takes that from its height, so
  // Safari held the columns at the old size when a map preview went from five
  // squares across to seven, and the grid ran out of its tile.
  return (
    <div
      className={`mini-board${className ? ` ${className}` : ""}`}
      style={{ gridTemplateColumns: `repeat(${grid[0]?.length ?? 0}, minmax(0, 1fr))` }}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
    >
      {grid.map((row, r) =>
        row.map((c, i) => (
          // A hole still takes up its slot in the grid — leaving it out would
          // shift every row below it — but has no tile and nothing inside.
          <div key={`${r}-${i}`} className={`mini-cell${c.void ? " void" : ""}`}>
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
                style={{ "--pre": colorFor(c.color).main } as React.CSSProperties}
              />
            )}
          </div>
        )),
      )}
    </div>
  );
}
