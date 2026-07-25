/** Diameter of a dot, as a percentage of the circle it sits in. */
export const DOT_DIAMETER_PCT = 22;

export interface DotSpec {
  /** Degrees clockwise from 12 o'clock. */
  angle: number;
  /** Distance from the circle's centre, as a percentage of the circle. */
  radius: number;
}

// Polar rather than x/y so that a change in dot count animates as a rotation:
// the browser can interpolate the angle, sweeping each dot along an arc into its
// new home. The radii keep every layout 38 units apart between adjacent dots.
const TRIANGLE_R = 21.94;
const SQUARE_R = 26.87;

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
        { angle: -120, radius: TRIANGLE_R },
        { angle: 120, radius: TRIANGLE_R },
        { angle: 0, radius: TRIANGLE_R },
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
      // 5+ only appears transiently mid-chain.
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
export function dotTransform({ angle, radius }: DotSpec): string {
  const reach = (radius / DOT_DIAMETER_PCT) * 100;
  return `rotate(${angle}deg) translateY(-${reach.toFixed(2)}%)`;
}

/**
 * Where a dot sits, plus where it should enter from if it has just been added.
 * The entry is driven by custom properties rather than swapping the animation
 * name, because changing the name on an existing dot would replay it.
 */
export function dotStyle(dot: DotSpec, total: number): Record<string, string> {
  const transform = dotTransform(dot);
  // Reaching two dots reads as the single dot duplicating and the pair pulling
  // apart, so the new one enters full-size from the centre rather than fading
  // in where it lands. Every other count fades in on the spot.
  const splitting = total === 2;
  return {
    transform,
    '--enter-from': splitting ? `rotate(${dot.angle}deg) translateY(0)` : transform,
    '--enter-scale': splitting ? '1' : '0',
    '--enter-opacity': splitting ? '1' : '0',
  };
}
