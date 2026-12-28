import { dayKey } from './calendar-day.model';

import type { ListScrollSourceItem } from './list-scroll.model';

type EventRow = Pick<ListScrollSourceItem, 'id' | 'type' | 'movie' | 'episode'> & { release_date?: string };

function occurrenceKey(item: EventRow, date: Date, day: string) {
  if (item.type === 'placeholder' || item.type === 'loading') return `${item.type}:${day}`;
  if (item.episode || item.type === 'episode') return `trakt:episode:${item.id}:airing:${date.getTime()}`;
  // Distinct regional releases can share a premiere date. Retain the day of this result as well.
  if (!item.movie && item.release_date) return `tmdb:movie:${item.id}:release:${item.release_date}:${day}`;
  return `trakt:movie:${item.id}:release:${day}`;
}

/** Calendar feeds have no separate event ID. A title can be released or aired more than once. */
export function calendarRows<T extends EventRow>(items: readonly T[], getDate: (item: T) => unknown) {
  type Row = { key: string; item: T; time: number; day: string };
  const events = new Map<string, Row>();
  const empty = new Map<string, Row>();
  items.forEach(item => {
    const date = getDate(item);
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return;
    const day = dayKey(date);
    const key = occurrenceKey(item, date, day);
    const row = { key, item, day, time: date.getTime() };
    if (item.type === 'placeholder' || item.type === 'loading') {
      if (!empty.has(day) || item.type === 'placeholder') empty.set(day, row);
    } else {
      const previous = events.get(key);
      if (!previous || row.time < previous.time) events.set(key, row);
    }
  });
  events.forEach(({ day }) => empty.delete(day));
  empty.forEach(row => events.set(row.key, row));

  return Array.from(events.values()).sort(
    (a, b) => a.time - b.time || Number(Boolean(a.item.episode)) - Number(Boolean(b.item.episode)) || a.key.localeCompare(b.key),
  );
}
