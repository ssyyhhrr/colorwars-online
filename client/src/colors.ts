export interface PlayerColor {
  name: string;
  /** Circle fill. */
  main: string;
  /** Page background shown when it is this player's turn. */
  page: string;
  /** Cell highlight behind this player's clickable circles. */
  tint: string;
}

export const PLAYER_COLORS: PlayerColor[] = [
  { name: 'Coral', main: '#f2756a', page: '#efb6ae', tint: '#f9d9d4' },
  { name: 'Sky', main: '#4fb3e8', page: '#a9d9f2', tint: '#d7ecf9' },
  { name: 'Mint', main: '#4fc482', page: '#abe0c2', tint: '#d8f1e3' },
  { name: 'Amber', main: '#eda94b', page: '#efd3a4', tint: '#f8e9cd' },
  { name: 'Lavender', main: '#9c86e0', page: '#cec4ee', tint: '#e6e1f7' },
  { name: 'Rose', main: '#ec84b2', page: '#f0c1d7', tint: '#f8dfeb' },
  { name: 'Teal', main: '#3ec6bd', page: '#a5e1dd', tint: '#d5f1ef' },
  { name: 'Periwinkle', main: '#7c96e6', page: '#bfccf1', tint: '#dfe6f8' },
];

export const GREY = { main: '#9aa0a6', page: '#cfd2d5', tint: '#e4e6e8' };

export const NEUTRAL_PAGE = '#e9e6da';

export function colorFor(seat: number): PlayerColor {
  return PLAYER_COLORS[seat % PLAYER_COLORS.length];
}
