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
 * @param steps how many waves the chain ran to — `MoveOutcome.steps.length`.
 */
export function moveShowMs(steps: number): number {
  return SQUARE_UP_MS + (steps === 0 ? 0 : steps * (SQUARE_UP_MS + FLIGHT_MS) + SETTLE_MS);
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
