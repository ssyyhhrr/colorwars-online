/** Diameter of a dot, as a percentage of the circle it sits in. */
export const DOT_DIAMETER_PCT = 22;

export interface DotSpec {
  /** Degrees clockwise from 12 o'clock. */
  angle: number;
  /** Distance from the circle's centre, as a percentage of the circle. */
  radius: number;
  /** Downward nudge of the whole layout, as a percentage of the circle. */
  offsetY?: number;
}

// Polar rather than x/y so that a change in dot count animates as a rotation:
// the browser can interpolate the angle, sweeping each dot along an arc into its
// new home. The radii keep every layout 38 units apart between adjacent dots.
const TRIANGLE_R = 21.94;
const SQUARE_R = 26.87;

// The triangle sits between two things it cannot have at once. Left on its own
// centroid, all three dots share one radius and so clear the rim by the same
// margin, but an upward triangle reaches a full radius up and only half a
// radius down, leaving the dots a quarter-radius high. Dropped by that full
// quarter-radius it is square top to bottom, but the lower two are then much
// nearer the rim than the apex. Nothing recovers both: equal clearance fixes
// distance-plus-radius for every dot, which pins the topmost ink to the rim and
// forces both lower dots to 6 o'clock. Widening the triangle only makes the
// imbalance worse, since the offset scales with the radius.
//
// So take half the drop, and split the difference: a little high, a little
// uneven, and neither enough to draw the eye.
const TRIANGLE_DROP = TRIANGLE_R / 8;

export function dotPositions(dots: number): DotSpec[] {
  switch (dots) {
    // The angle is invisible at zero radius, but it still has to match the one
    // this dot takes as a pair, otherwise growing the radius and turning the
    // angle at once sweeps it out along a curve instead of straight outwards.
    case 1:
      return [{ angle: -90, radius: 0 }];
    case 2:
      return [
        { angle: -90, radius: 19 },
        { angle: 90, radius: 19 },
      ];
    // Equilateral, 120° apart. The two existing dots take the lower corners —
    // a short dip down and outwards from the horizontal pair — leaving the apex
    // last, so the third dot is the one that appears at the top.
    case 3:
      return [
        { angle: -120, radius: TRIANGLE_R, offsetY: TRIANGLE_DROP },
        { angle: 120, radius: TRIANGLE_R, offsetY: TRIANGLE_DROP },
        { angle: 0, radius: TRIANGLE_R, offsetY: TRIANGLE_DROP },
      ];
    // Each existing dot turns anticlockwise into a corner (-120→-135, 120→45,
    // 0→-45), leaving the bottom-right corner last for the new fourth dot.
    case 4:
      return [
        { angle: -135, radius: SQUARE_R },
        { angle: 45, radius: SQUARE_R },
        { angle: -45, radius: SQUARE_R },
        { angle: 135, radius: SQUARE_R },
      ];
    default:
      // A circle on the board never passes four. Anything higher is a
      // projectile carrying the several dots a multiple burst delivers at once.
      return [
        { angle: -135, radius: SQUARE_R },
        { angle: 45, radius: SQUARE_R },
        { angle: -45, radius: SQUARE_R },
        { angle: 135, radius: SQUARE_R },
        { angle: 0, radius: 0 },
      ];
  }
}

/**
 * Positions a dot by rotating it out from the circle's centre. translateY is a
 * percentage of the dot itself, so it is scaled from the circle-relative radius.
 */
export function dotTransform({ angle, radius, offsetY = 0 }: DotSpec): string {
  return `${drop(offsetY)} rotate(${angle}deg) translateY(-${pct(radius)}%)`;
}

/** Circle-relative percentage restated against the dot's own size. */
function pct(circleRelative: number): string {
  return ((circleRelative / DOT_DIAMETER_PCT) * 100).toFixed(2);
}

/**
 * The leading nudge, which lands before the rotation so it shifts the layout
 * as a whole rather than along each dot's own arm. Always emitted, even at
 * zero, so that every layout is the same list of transforms — otherwise the
 * browser interpolates between counts by decomposing matrices, and the
 * deliberate sweep of each dot into its new place is lost.
 */
function drop(offsetY: number): string {
  return `translateY(${pct(offsetY)}%)`;
}

/**
 * Where a dot sits, plus where it should enter from if it has just been added.
 * The entry is driven by custom properties rather than swapping the animation
 * name, because changing the name on an existing dot would replay it.
 */
export function dotStyle(dot: DotSpec, total: number, fromCentre = false): Record<string, string> {
  const transform = dotTransform(dot);
  // Reaching two dots reads as the single dot duplicating and the pair pulling
  // apart, so the new one enters full-size from the centre rather than fading
  // in where it lands. Every other count fades in on the spot.
  //
  // A dot delivered by a blast does the same, for a different reason: it is
  // already on screen as the projectile's own dot, sitting at the centre of the
  // circle that just landed. Growing it from nothing would be a second birth
  // for something the eye has been following all the way across the board.
  const splitting = total === 2 || fromCentre;
  return {
    transform,
    "--enter-from": splitting
      ? `${drop(dot.offsetY ?? 0)} rotate(${dot.angle}deg) translateY(0%)`
      : transform,
    "--enter-scale": splitting ? "1" : "0",
    "--enter-opacity": splitting ? "1" : "0",
  };
}
