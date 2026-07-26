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
 * The pause between one turn finishing on screen and the next being allowed to
 * start. Only ever felt when the next move needs no thinking about — a premove,
 * which would otherwise be sent in the very instant the board came to rest and
 * arrive on top of the move that freed it, running two turns into one.
 *
 * Matched to the page's own colour fade, so the pause lasts about as long as
 * the background takes to finish saying whose turn it now is.
 */
export const TURN_GAP_MS = 600;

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
