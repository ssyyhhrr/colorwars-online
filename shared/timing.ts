/** How long the board spends showing a move. */

/** Dots turning into a square before a circle bursts. */
export const SQUARE_UP_MS = 340;
/** Corners crossing into the neighbouring squares. */
export const FLIGHT_MS = 300;

/**
 * A last breath before the board is handed over. The dots delivered by the
 * final blast settle during the squaring-up beat that every step already
 * carries, so this only needs to cover the rounding.
 */
export const SETTLE_MS = 60;

/**
 * The held moment a firing power-up owns the board, in chaos mode.
 *
 * Its own constant and its own term because an effect beat has no projectile
 * flight: nothing crosses the board, the board simply changes and is held long
 * enough to be read. Charged to nobody's clock, since `moveShowMs` is the very
 * window the server holds the next player's clock over. If a chain that
 * collects four drops feels sluggish this is the number to cut, and it is the
 * only one — all three consumers read it through `moveShowMs`.
 */
export const EFFECT_MS = 520;

/**
 * How long a move takes to play out, from the tap landing to the board being
 * live again for whoever is next. The one definition of it, and the only thing
 * anything else should be asking:
 *
 *   - the board refuses every input for exactly this long, by hand or by
 *     premove, so a move is never played onto a board still showing the one
 *     before it;
 *   - the server refuses moves for exactly this long too, so that holds for a
 *     modified client as well as a well-behaved one;
 *   - and the server holds the next player's clock for exactly this long, so
 *     nobody is charged for time they were not allowed to move through.
 *
 * Those three used to be three different numbers, which is why the constants
 * are shared rather than the client's own business.
 *
 * A move that explodes nothing still takes the squaring-up beat: the dots
 * swing round into their new layout, and that is the whole of what that turn
 * looks like.
 *
 * @param waves how many waves the chain ran to — the steps that are not effect
 *   beats, `steps.filter((s) => !s.effect).length`.
 * @param effects how many power-ups fired inside it, each of which holds the
 *   board for a beat of its own. Defaults to none, so every call site written
 *   before chaos mode still gets the answer it always got.
 */
export function moveShowMs(waves: number, effects = 0): number {
  return (
    SQUARE_UP_MS +
    (waves === 0 ? 0 : waves * (SQUARE_UP_MS + FLIGHT_MS) + SETTLE_MS) +
    effects * EFFECT_MS
  );
}

/** The wheel that decides who goes first, spun at the start of a game. */
export const REVEAL_SPIN_MS = 1700;
/** How long the winning name is left up once the wheel has landed. */
export const REVEAL_HOLD_MS = 1200;
/**
 * The whole draw, wheel and all. No board is playable until it is over, so the
 * server holds the clocks off for exactly this long — the first player must not
 * watch their time run down behind an animation they cannot move through.
 */
export const REVEAL_TOTAL_MS = REVEAL_SPIN_MS + REVEAL_HOLD_MS;
