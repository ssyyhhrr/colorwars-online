import type { TimeControl } from './types';

/**
 * What the host may choose from, written the way chess.com writes its blitz
 * controls: the minutes on the clock, and after the bar the seconds a finished
 * move buys back.
 */
export const TIME_CONTROLS: TimeControl[] = [
  { id: '3+0', label: '3 min', initialMs: 3 * 60_000, incrementMs: 0 },
  { id: '3+2', label: '3 | 2', initialMs: 3 * 60_000, incrementMs: 2_000 },
  { id: '5+0', label: '5 min', initialMs: 5 * 60_000, incrementMs: 0 },
  { id: '5+5', label: '5 | 5', initialMs: 5 * 60_000, incrementMs: 5_000 },
  { id: '5+2', label: '5 | 2', initialMs: 5 * 60_000, incrementMs: 2_000 },
];

/** How untimed play reads wherever a control has to be named. */
export const NO_CLOCK_LABEL = 'No clock';

/** The control with this id, or null — which is what untimed play is everywhere. */
export function timeControlById(id: unknown): TimeControl | null {
  if (typeof id !== 'string') return null;
  return TIME_CONTROLS.find((t) => t.id === id) ?? null;
}

export function timeControlLabel(id: string | null): string {
  return timeControlById(id)?.label ?? NO_CLOCK_LABEL;
}
