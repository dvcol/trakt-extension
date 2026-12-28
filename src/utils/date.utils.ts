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
