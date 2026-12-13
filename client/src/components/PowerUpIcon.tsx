import type { ReactNode } from "react";
import type { PowerUpKind } from "../../../shared/powerups";

/**
 * The six glyphs, drawn rather than borrowed from the emoji table.
 *
 * Emoji would have been free artwork, but they render differently on every
 * operating system — so "six distinguishable icons" would not hold off Apple's
 * platforms — the thin ones wash out at the ~24px a cell gets on an eleven-wide
 * board, 🔥 already means a win streak in the lobby, and a hole emoji would sit
 * beside the literal holes a cut-out map draws. Custom paths put all four of
 * those in our hands.
 *
 * They are told apart by silhouette and orientation rather than by detail,
 * which is what survives at that size: one vertical hard-angled bolt, four
 * diagonal chevrons, one curved arrow, a flame with a hollow core, a ring with
 * axis ticks, and the only horizontal mark in the set. Two stroke weights, one
 * fill, no gradients.
 *
 * Everything is `currentColor`, so the cell decides the colour — a marker can
 * never read as somebody's circle — and the firing animation can recolour the
 * same glyph without a second copy of it.
 */
const GLYPHS: Record<PowerUpKind, ReactNode> = {
  // One violent charge: hard angles, filled, vertical.
  overload: <path d="M13.9 2.2 6.1 13.4h4.3L9.4 21.8 17.9 10.2h-4.6z" fill="currentColor" />,
  // The diagonal geometry it creates, and the only diagonal mark in the set.
  shockwave: (
    <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.6 4.4H4.4v5.2" />
      <path d="M14.4 4.4h5.2v5.2" />
      <path d="M4.4 14.4v5.2h5.2" />
      <path d="M19.6 14.4v5.2h-5.2" />
    </g>
  ),
  // Something being pulled to you: a curved arrow off the rim into a centre dot.
  mutiny: (
    <g>
      <circle cx="7.6" cy="12" r="3.1" fill="currentColor" />
      <g fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20.8 6.6Q21.8 12 14.8 12" />
        <path d="M17.7 8.3 13.4 12 17.7 15.7" />
      </g>
    </g>
  ),
  // Spread: a single flame with a tongue breaking off its side and a hollow at
  // its core. The hollow is what makes it read as fire rather than water: three
  // plain teardrops, the first drawing, were read as droplets once they were
  // flat ink. The pair to check against `overload` — both vertical, both
  // filled — and they separate on curved-and-hollow against hard-and-solid.
  //
  // The hollow sits well clear of the outline's foot: the ink between its
  // bottom arc (y 18.6) and the flame's (y 20.8) is what closes the hole, and a
  // hairline there is a hole that leaks. At the ~16px a drop's glyph gets on an
  // eleven-wide board those 2.2 units are a pixel and a half, which survives;
  // the 0.7 units this was first drawn with aliased to nothing below about
  // 20px and the hole read as a notch bitten out of the base. The hollow was
  // lifted whole — tip and bottom together — rather than shortened, so it is
  // still a drop rather than a circle.
  wildfire: (
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M12.4 1.8C13 5.4 18.6 8 18.6 14.2A6.6 6.6 0 0 1 5.4 14.2C5.4 11 6.9 8.8 8.6 7.4 8.5 9.6 9.3 11 10.5 11.6 10 8 10.8 4.6 12.4 1.8ZM12 12.4C13 13.8 14.6 14.5 14.6 16A2.6 2.6 0 0 1 9.4 16C9.4 14.5 10.8 13.6 12 12.4Z"
    />
  ),
  // A blast outward. Deliberately not a solid dark disc, which would read as
  // one of the holes a cut-out map draws — check it on a donut board.
  crater: (
    <g>
      <circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" strokeWidth="2.1" />
      <circle cx="12" cy="12" r="1.7" fill="currentColor" />
      <path
        d="M12 2.6v2.3M12 19.1v2.3M2.6 12h2.3M19.1 12h2.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
    </g>
  ),
  // Tremor, and the only horizontal mark in the set.
  quake: (
    <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.4 9.6 6 5.4l3.6 7 4-7 4 7 2.6-3.6" strokeWidth="2.2" />
      <path d="M6.6 18.6 9.6 15.4l2.9 4.6 3-3.6 1.9 2.2" strokeWidth="2" />
    </g>
  ),
};

/**
 * A drop's icon. One component for the board marker and for the how-to-play
 * legend, so the artwork has exactly one definition and what a player learns in
 * the modal is pixel-for-pixel what they are looking for on the board.
 *
 * No accessible name of its own: the cell's `aria-label` carries it, exactly as
 * the modal's close button carries its own.
 */
export default function PowerUpIcon({ kind }: { kind: PowerUpKind }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="power-glyph">
      {GLYPHS[kind]}
    </svg>
  );
}
