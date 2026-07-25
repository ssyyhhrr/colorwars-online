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
    // Equilateral: all three sit on a circle of radius 21.94 about the centre,
    // which puts them 38 apart — the same spacing the 2- and 4-dot layouts use.
    case 3:
      return [
        [50, 28.1],
        [31, 61],
        [69, 61],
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
