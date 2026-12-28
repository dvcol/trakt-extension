import { z } from 'zod';

const instant = z.iso.datetime({ offset: true });

/** Trakt timestamps represent instants. Reject local strings and dates that would roll into another month. */
export function parseInstant(value: unknown) {
  if (typeof value !== 'string') return;
  const result = instant.safeParse(value);
  if (!result.success) return;
  const time = new Date(result.data);
  if (Number.isFinite(time.getTime())) return time;
}

/** Compare actual instants, keeping precision beyond the milliseconds stored by Date. */
export function compareInstants(left: string, right: string) {
  const difference = Date.parse(left) - Date.parse(right);
  if (difference !== 0) return difference;
  const fraction = (timestamp: string) => timestamp.match(/\.(\d+)/u)?.[1].replace(/0+$/u, '') ?? '';
  const next = fraction(left);
  const previous = fraction(right);
  if (next === previous) return 0;
  return next > previous ? 1 : -1;
}
