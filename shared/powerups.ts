import { at } from "./at";
/**
 * The power-up drops chaos mode scatters over the board.
 *
 * A table plus lookups, modelled on `shared/timeControls.ts` and shared for the
 * same reason both ends need that one: the server draws from this table and
 * writes the kind onto the board, and the client reads its labels, its callout
 * text and its how-to-play legend straight back off it — so the six names exist
 * exactly once.
 *
 * Deliberately no `process.env` in here: this module is imported by the client
 * through Vite. The dev overrides live server-side and are threaded in; see
 * `MoveDeps` in `shared/game.ts`.
 *
 * Deliberately no artwork either. The server imports this and has no business
 * holding markup, so the glyphs live in `client/src/components/PowerUpIcon.tsx`.
 */
export type PowerUpKind = "overload" | "shockwave" | "mutiny" | "wildfire" | "crater" | "quake";

export interface PowerUpSpec {
  kind: PowerUpKind;
  /** "Overload" — the legend heading. */
  label: string;
  /** "OVERLOAD!" — what rises off the chip. */
  callout: string;
  /** One sentence for the how-to-play legend. */
  blurb: string;
  /**
   * Relative draw weight; the six sum to 100. Fixed rather than shifting with
   * the state of the game: odds that move with who is winning are invisible
   * rubber-banding — players feel the game pushing back without ever being told
   * that it does, and it is the hardest version to reason about when something
   * looks wrong. Roughly a quarter of the table is hazards.
   */
  weight: number;
}

export const POWER_UPS: PowerUpSpec[] = [
  {
    kind: "overload",
    label: "Overload",
    callout: "OVERLOAD!",
    blurb: "The square you took fills to four dots and bursts on the spot.",
    weight: 22,
  },
  {
    kind: "shockwave",
    label: "Shockwave",
    callout: "SHOCKWAVE!",
    blurb: "Throws a dot into each of the four diagonal squares, capturing them.",
    weight: 18,
  },
  {
    kind: "mutiny",
    label: "Mutiny",
    callout: "MUTINY!",
    blurb: "The biggest enemy circle anywhere on the board changes hands to you, dots and all.",
    weight: 15,
  },
  {
    kind: "wildfire",
    label: "Wildfire",
    callout: "WILDFIRE!",
    blurb: "Every empty square above, below, left and right becomes a one-dot circle of yours.",
    weight: 18,
  },
  {
    kind: "crater",
    label: "Crater",
    callout: "CRATER!",
    blurb: "Wipes that square and its four neighbours off the board — your own new circle included.",
    weight: 15,
  },
  {
    kind: "quake",
    label: "Quake",
    callout: "QUAKE!",
    blurb: "Every circle on the board loses a dot. Yours too.",
    weight: 12,
  },
];

export const POWER_UP_WEIGHT_TOTAL = POWER_UPS.reduce((n, p) => n + p.weight, 0);

export function powerUpByKind(kind: PowerUpKind): PowerUpSpec {
  // The kind only ever comes off this table or off a board it was written onto
  // from this table, so the fallback is here to leave no hole in the type.
  return POWER_UPS.find((p) => p.kind === kind) ?? at(POWER_UPS, 0);
}

/**
 * Weighted draw over the table. The randomness is the caller's, exactly as the
 * seat shuffle's is: `roll` is a uniform integer in [0, POWER_UP_WEIGHT_TOTAL),
 * so this stays a pure function of its input and a test can name the answer.
 */
export function drawPowerUp(roll: number): PowerUpKind {
  let left = roll;
  for (const p of POWER_UPS) {
    if (left < p.weight) return p.kind;
    left -= p.weight;
  }
  // A roll at or past the total. Not reachable from a well-formed caller, and
  // the last row of the table is a better answer than throwing mid-move.
  return at(POWER_UPS, POWER_UPS.length - 1).kind;
}
