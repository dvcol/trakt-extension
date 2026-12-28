import { z } from 'zod';

import { Route } from '~/models/router.model';

const destination = z.object({ name: z.string(), params: z.unknown().optional(), query: z.unknown().optional() });
const section = z.enum(Route).refine(name => name !== Route.Login);
const panel = z.enum(['movie', 'person', 'show', 'season', 'episode']);
const search = z.object({ search: z.string().regex(/^[^\uD800-\uDFFF]*$/u) });

const coordinate = z
  .string()
  .regex(/^(?:0|[1-9]\d*)$/u)
  .refine(value => Number.isSafeInteger(Number(value)));
const mediaId = z.union([coordinate.refine(value => value !== '0'), z.string().regex(/^(?=.*[a-z])[a-z\d][a-z\d_-]*$/iu)]);
const show = z.object({ showId: mediaId });
const season = show.extend({ seasonNumber: coordinate });
const parameters = {
  movie: z.object({ movieId: mediaId }),
  person: z.object({ personId: mediaId }),
  show,
  season,
  episode: season.extend({ episodeNumber: coordinate }),
};

export type SavedRoute = { name: string; params?: Record<string, string>; query?: { search: string } };

/** Read both legacy Vue locations and compact destinations. Never replay callback or refresh fields. */
export function savedRoute(value: unknown): SavedRoute | undefined {
  const route = destination.safeParse(value);
  if (!route.success) return;
  const { name, params, query } = route.data;
  const [base, child, extra] = name.split('-');
  if (extra !== undefined || !section.safeParse(base).success) return;
  const result: SavedRoute = { name };
  if (child !== undefined) {
    const kind = panel.safeParse(child);
    if (!kind.success) return;
    const parsed = parameters[kind.data].safeParse(params);
    if (!parsed.success) return;
    result.params = parsed.data;
  }
  if (base === Route.Search && query !== undefined) {
    const parsed = search.safeParse(query);
    if (parsed.success) result.query = parsed.data;
  }
  return result;
}
