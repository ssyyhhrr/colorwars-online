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
    case 1:
      return [{ angle: 0, radius: 0 }];
    case 2:
      return [
        { angle: -90, radius: 19 },
        { angle: 90, radius: 19 },
      ];
    // Equilateral: 120° apart, apex up.
    case 3:
      return [
        { angle: 0, radius: TRIANGLE_R },
        { angle: 120, radius: TRIANGLE_R },
        { angle: 240, radius: TRIANGLE_R },
      ];
    // The square corners are ordered so each of the three existing dots turns
    // anticlockwise into the nearest corner (0→-45, 120→45, 240→135), leaving
    // the bottom-left corner for the newly added fourth dot.
    case 4:
      return [
        { angle: -45, radius: SQUARE_R },
        { angle: 45, radius: SQUARE_R },
        { angle: 135, radius: SQUARE_R },
        { angle: 225, radius: SQUARE_R },
      ];
    default:
      // 5+ only appears transiently mid-chain.
      return [
        { angle: -45, radius: SQUARE_R },
        { angle: 45, radius: SQUARE_R },
        { angle: 135, radius: SQUARE_R },
        { angle: 225, radius: SQUARE_R },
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
