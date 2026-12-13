import { cellAt } from "./at";
/**
 * The silhouettes a board can be cut into.
 *
 * A shape is a mask over the ordinary square grid, never a new geometry: some
 * squares simply are not part of the map. `Cell[][]`, the `r`/`c` coordinates,
 * the four-direction chain, the placement diamond and the CSS grid are all
 * exactly what they were — a void neighbour eats a dot the same way the board
 * edge already does, so the chain only needs a skip rather than a rewrite.
 *
 * The mask is derived from the shape's id wherever it is wanted rather than
 * shipped alongside the grid. It never changes after the board is dealt, so a
 * second copy on the wire would only be a second thing to keep true.
 */
export interface MapShape {
  id: string;
  /** How it reads wherever the map has to be named. */
  label: string;
  /**
   * Smallest grid this shape may be dealt on. Below it the silhouette stops
   * reading as itself: a five-wide heart is a square with a one-square notch,
   * a five-wide cross is an octagon, and a five-wide donut's hole is the middle
   * square, which is already a rule.
   */
  minSize: number;
  /** Is (r, c) part of the map on a size×size grid? */
  mask: (size: number, r: number, c: number) => boolean;
}

/**
 * The heart is drawn rather than derived — no short formula gives a shape that
 * reads as a heart at every width it can be dealt at. One table per size, and
 * only the three sizes its ladder can reach.
 *
 * The three drawings are the same family, so the silhouette reads the same
 * however wide the room deals it: a notch between two lobes, then a solid body,
 * then a taper through the odd widths down to a single square tip. Every
 * drawing fills its box — as many rows as the board is wide, each row as long —
 * because `mask` indexes the table directly and a short row reads as nothing.
 */
const HEART: Record<number, string[]> = {
  7: [".##.##.", "#######", "#######", "#######", ".#####.", "..###..", "...#..."],
  9: [
    ".##...##.",
    "####.####",
    "#########",
    "#########",
    "#########",
    ".#######.",
    "..#####..",
    "...###...",
    "....#....",
  ],
  11: [
    ".###...###.",
    "#####.#####",
    "###########",
    "###########",
    "###########",
    "###########",
    ".#########.",
    "..#######..",
    "...#####...",
    "....###....",
    ".....#.....",
  ],
};

export const MAP_SHAPES: MapShape[] = [
  {
    id: "square",
    label: "Square",
    minSize: 5,
    // What every room played before there was a choice, and still the default.
    mask: () => true,
  },
  {
    id: "diamond",
    label: "Diamond",
    minSize: 7,
    mask: (size, r, c) => {
      const m = (size - 1) / 2;
      return Math.abs(r - m) + Math.abs(c - m) <= m;
    },
  },
  {
    id: "circle",
    label: "Circle",
    minSize: 5,
    // The 0.4 is a tuning constant, not a derivation: it is what makes the
    // silhouette read round rather than octagonal from five wide to eleven.
    mask: (size, r, c) => {
      const m = (size - 1) / 2;
      const dr = r - m;
      const dc = c - m;
      return dr * dr + dc * dc <= (m + 0.4) * (m + 0.4);
    },
  },
  {
    id: "cross",
    label: "Cross",
    minSize: 7,
    // Three-wide arms up to nine, five-wide at eleven. Narrow arms on the big
    // board leave eight players too little room to open in — see the
    // shape-safety test, which is what that decision is held to.
    mask: (size, r, c) => {
      const m = (size - 1) / 2;
      const t = size <= 9 ? 1 : 2;
      return Math.abs(r - m) <= t || Math.abs(c - m) <= t;
    },
  },
  {
    id: "donut",
    label: "Donut",
    minSize: 7,
    // A ring two squares wide at every size, rather than a square with a hole
    // in it that grows narrower as the board grows. Every square is on an edge,
    // which is the whole reason it is here: dots drain fast and games are short.
    mask: (size, r, c) => {
      const m = (size - 1) / 2;
      const hole = m - 2;
      return !(Math.abs(r - m) <= hole && Math.abs(c - m) <= hole);
    },
  },
  {
    id: "heart",
    label: "Heart",
    minSize: 7,
    mask: (size, r, c) => {
      const rows = HEART[size];
      if (!rows) throw new Error(`No heart drawn for a ${size}-wide board`);
      return rows[r]?.[c] === "#";
    },
  },
];

export const DEFAULT_SHAPE_ID = "square";

/** The shape with this id, or null. */
export function mapShapeById(id: unknown): MapShape | null {
  if (typeof id !== "string") return null;
  return MAP_SHAPES.find((s) => s.id === id) ?? null;
}

/** The shape a room starts on, and what an unknown id falls back to. */
function defaultShape(): MapShape {
  const shape = mapShapeById(DEFAULT_SHAPE_ID);
  if (!shape) throw new Error(`DEFAULT_SHAPE_ID ${DEFAULT_SHAPE_ID} is not in MAP_SHAPES`);
  return shape;
}

export function mapShapeLabel(id: string): string {
  return (mapShapeById(id) ?? defaultShape()).label;
}

const masks = new Map<string, boolean[][]>();

/**
 * Which squares of a size×size board this shape plays on, memoised per (id,
 * size). This is read once per chain wave and once per render of the board, so
 * it is the hot path — and the answer never changes, so it is computed once.
 *
 * A size below the shape's `minSize` throws rather than quietly returning
 * something: the only way to ask for one is a bug in the size ladder, and a
 * board dealt on a broken mask would be a room nobody could play in.
 */
export function playableMask(id: string, size: number): boolean[][] {
  const key = `${id}:${size}`;
  const cached = masks.get(key);
  if (cached) return cached;
  const shape = mapShapeById(id) ?? defaultShape();
  if (size < shape.minSize) {
    throw new Error(`${shape.label} cannot be dealt on a ${size}-wide board`);
  }
  const built = Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => shape.mask(size, r, c)),
  );
  masks.set(key, built);
  return built;
}

/** Is this square part of the map? Off the board counts as not. */
export function isPlayable(id: string, size: number, r: number, c: number): boolean {
  if (r < 0 || c < 0 || r >= size || c >= size) return false;
  return cellAt(playableMask(id, size), r, c);
}
