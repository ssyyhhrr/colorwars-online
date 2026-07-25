/** Percentage positions of the white dots inside a circle, by dot count. */
export function dotPositions(dots: number): [number, number][] {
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
