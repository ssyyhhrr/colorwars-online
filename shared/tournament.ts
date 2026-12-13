import type { GameState } from "./types";

/** What the host may choose from, beside "Single game". */
export const TOURNAMENT_ROUNDS = [3, 5, 7] as const;

/** How a single game reads wherever the setting has to be named. */
export const SINGLE_GAME_LABEL = "Single game";

/**
 * Points by finishing place, 1-based and top-heavy. Anything past the end of the
 * table scores nothing, so this is read through `pointsForPlace` rather than
 * indexed directly.
 *
 * A fixed table rather than a function of the player count: winning a round is
 * worth nearly twice surviving to second, and that shape does not shift as the
 * field shrinks between rounds.
 */
export const PLACE_POINTS = [5, 3, 2, 1];

/** How long the leaderboard sits before the next round deals itself. */
export const ROUND_INTERVAL_MS = 12_000;

export function pointsForPlace(place: number): number {
  return PLACE_POINTS[place - 1] ?? 0;
}

export function tournamentLabel(rounds: number | null): string {
  return rounds === null ? SINGLE_GAME_LABEL : `${rounds} rounds`;
}

export function isRoundCount(v: unknown): v is number {
  return typeof v === "number" && (TOURNAMENT_ROUNDS as readonly number[]).includes(v);
}

/**
 * Every team's finishing place in this round, 1-based, or 0 for a team whose
 * place is not settled yet. Indexed by team, which is by seat in free-for-all;
 * in team mode a caller maps a team's place onto each of its members, so every
 * member of a side banks the same points.
 *
 * Read off `GameState.knockouts`, which is a list of groups: everything in one
 * group went out at the same moment and shares a place, and the group takes the
 * best of the places it spans — one chain can empty two players' last circles in
 * the same pass and there is no real order between them, so neither is punished
 * for the order a loop happened to visit the board in. Seats not in any group
 * are still in it — except once the game has ended, when whoever is left shares
 * 1st.
 */
export function placesInRound(state: GameState): number[] {
  const places = new Array<number>(state.teams.length).fill(0);
  let remaining = state.teams.length;
  for (const group of state.knockouts) {
    const place = remaining - group.length + 1;
    for (const seat of group) places[seat] = place;
    remaining -= group.length;
  }
  // Whoever never went out. Only settled once the round is over — before that
  // their place is still being played for. `remaining` can be more than one when
  // several seats survive an ending nobody won.
  if (state.phase === "ended") {
    for (let i = 0; i < places.length; i++) if (places[i] === 0) places[i] = 1;
  }
  return places;
}
