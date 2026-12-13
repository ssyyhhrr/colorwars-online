import { at } from "./at";

export interface PlayerColor {
  name: string;
  /** Circle fill. */
  main: string;
  /** Page background shown when it is this player's turn. */
  page: string;
  /** Cell highlight behind this player's clickable circles. */
  tint: string;
}

/**
 * Every colour a player can hold, in the order they are handed out. Shared
 * rather than kept on the client because a colour is something players pick in
 * the lobby now, and the room is what keeps them apart — so the server has to
 * know what the choices are. There are exactly as many as there are seats.
 */
export const PLAYER_COLORS: PlayerColor[] = [
  { name: "Coral", main: "#f2756a", page: "#efb6ae", tint: "#f9d9d4" },
  { name: "Sky", main: "#4fb3e8", page: "#a9d9f2", tint: "#d7ecf9" },
  { name: "Mint", main: "#4fc482", page: "#abe0c2", tint: "#d8f1e3" },
  { name: "Amber", main: "#eda94b", page: "#efd3a4", tint: "#f8e9cd" },
  { name: "Lavender", main: "#9c86e0", page: "#cec4ee", tint: "#e6e1f7" },
  { name: "Rose", main: "#ec84b2", page: "#f0c1d7", tint: "#f8dfeb" },
  { name: "Teal", main: "#3ec6bd", page: "#a5e1dd", tint: "#d5f1ef" },
  { name: "Periwinkle", main: "#7c96e6", page: "#bfccf1", tint: "#dfe6f8" },
];

export const GREY = { main: "#9aa0a6", page: "#cfd2d5", tint: "#e4e6e8" };

export const NEUTRAL_PAGE = "#e9e6da";

/** Takes a player's colour, not their seat — the two stopped matching once colours could be chosen. */
export function colorFor(color: number): PlayerColor {
  return at(PLAYER_COLORS, color % PLAYER_COLORS.length);
}

export function isColorIndex(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < PLAYER_COLORS.length;
}

/**
 * What a new arrival is given: the first colour nobody else holds. There are as
 * many colours as seats and a full room turns people away, so one is always
 * free — the fallback is only there to leave no hole in the type.
 */
export function firstFreeColor(taken: Iterable<number>): number {
  const used = new Set(taken);
  for (let i = 0; i < PLAYER_COLORS.length; i++) {
    if (!used.has(i)) return i;
  }
  return 0;
}
