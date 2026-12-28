import { z } from 'zod';

import { releaseDay } from './calendar-day.model';
import { movieSummary, showSummary, episodeSummary } from './media-summary.model';

import { parseInstant } from '~/utils/date.utils';

type CalendarQuery = { start_date: string; days: number; extended?: 'full' };
type CalendarFeed = 'movies' | 'shows';
type CalendarVariant = 'new' | 'premieres' | 'finales';

// Only the nested media carry extended properties. Top-level fields must not override row metadata.
const release = z.object({ released: z.string(), movie: movieSummary });
const airing = z.object({ first_aired: z.string(), show: showSummary, episode: episodeSummary });
type CalendarEvent = (z.infer<typeof release> | z.infer<typeof airing>) & { date: Date; id: number };

/** Apply the same parser to both clients and to restored responses. An invalid envelope is a failed read. */
function parseCalendar(shows: unknown, movies: unknown) {
  if (!Array.isArray(shows) || !Array.isArray(movies)) throw new TypeError('Expected calendar arrays');
  const items: CalendarEvent[] = [];
  shows.forEach(value => {
    const row = airing.safeParse(value);
    if (!row.success) return;
    const date = parseInstant(row.data.first_aired);
    if (date) items.push({ ...row.data, id: row.data.episode.ids.trakt, date });
  });
  movies.forEach(value => {
    const row = release.safeParse(value);
    if (!row.success) return;
    const date = releaseDay(row.data.released);
    if (date) items.push({ ...row.data, id: row.data.movie.ids.trakt, date });
  });
  items.sort((a, b) => a.date.getTime() - b.date.getTime());
  return { items, skipped: shows.length + movies.length - items.length };
}

export { parseCalendar, type CalendarEvent, type CalendarFeed, type CalendarQuery, type CalendarVariant };
