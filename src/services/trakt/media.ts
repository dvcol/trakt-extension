import { z } from 'zod';

import type { ProfileClients } from './profile-clients';
import type { LibraryRequest } from './v2-api';

import { dayKey } from '~/models/calendar-day.model';
import { mediaDetails } from '~/models/media-detail.model';
import { episodeIndex } from '~/models/media-summary.model';

type DetailKey = string | number;
type MediaRead<Value> = {
  source: 'movies' | 'people' | 'shows' | 'seasons' | 'episodes';
  id: DetailKey;
  coordinates?: number[];
  schema: z.ZodType<Value>;
  request: LibraryRequest;
  stale?: (data: Value, cachedAt: number) => boolean;
  force?: boolean;
  signal?: AbortSignal;
};

const full = { extended: 'full' } as const;

/** Refresh undated or upcoming titles on the first read of a new local day, including release day. */
function staleDate(date: string | undefined, cachedAt: number) {
  const saved = dayKey(new Date(cachedAt));
  if (saved === dayKey(new Date())) return false;
  if (!date) return true;
  if (date.length === 10) return date >= saved;
  return Date.parse(date) >= cachedAt;
}

/** Use the same validation for provider and storage data. Never put an unvalidated response in the cache. */
async function readMedia<Value>(profile: ProfileClients, query: MediaRead<Value>) {
  const { id, coordinates = [], schema, request, source, force, signal } = query;
  const name = String(id);
  if (!name.trim() || name === '.' || name === '..' || name.includes('/') || !coordinates.every(episodeIndex)) {
    throw new TypeError('Invalid media address');
  }
  if ((typeof id === 'number' || /^\d+$/u.test(name)) && (!Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
    throw new TypeError('Invalid Trakt ID');
  }
  const envelope = z.object({ data: schema });
  const result = await profile.snapshots[source].read({
    key: JSON.stringify([name, ...coordinates]),
    force,
    signal,
    async load(active) {
      const { readPublic } = await import('./v2-api');
      return readPublic(profile, active, request);
    },
    parse: value => envelope.safeParse(value).data,
    stale: (snapshot, cachedAt) => query.stale?.(snapshot.data, cachedAt) ?? false,
    error: `Invalid Trakt ${source} response`,
  });
  return result.data;
}

const media = {
  movie: (profile: ProfileClients, id: DetailKey, force?: boolean, signal?: AbortSignal) =>
    readMedia(profile, {
      source: 'movies',
      id,
      force,
      signal,
      schema: mediaDetails.movie(String(id)),
      request: ({ movies }, options) => movies.summary(String(id), full, options),
      stale: (movie, cachedAt) => staleDate(movie.released, cachedAt),
    }),
  person: (profile: ProfileClients, id: DetailKey, force?: boolean, signal?: AbortSignal) =>
    readMedia(profile, {
      source: 'people',
      id,
      force,
      signal,
      schema: mediaDetails.person(String(id)),
      request: ({ people }, options) => people.summary(String(id), full, options),
    }),
  show: (profile: ProfileClients, id: DetailKey, force?: boolean, signal?: AbortSignal) =>
    readMedia(profile, {
      source: 'shows',
      id,
      force,
      signal,
      schema: mediaDetails.show(String(id)),
      request: ({ shows }, options) => shows.summary(String(id), full, options),
      stale: (show, cachedAt) => staleDate(show.first_aired, cachedAt),
    }),
  seasons: (profile: ProfileClients, id: DetailKey, force?: boolean, signal?: AbortSignal) =>
    readMedia(profile, {
      source: 'seasons',
      id,
      force,
      signal,
      schema: mediaDetails.seasons,
      request: ({ shows }, options) => shows.seasons(String(id), full, options),
      stale: (seasons, cachedAt) => seasons.some(season => staleDate(season.first_aired, cachedAt)),
    }),
  season: (profile: ProfileClients, { id, season }: { id: DetailKey; season: number }, force?: boolean, signal?: AbortSignal) =>
    readMedia(profile, {
      source: 'seasons',
      id,
      force,
      signal,
      coordinates: [season],
      schema: mediaDetails.episodes(season),
      request: ({ shows }, options) => shows.seasonEpisodes(String(id), season, full, options),
      stale: (episodes, cachedAt) => episodes.some(episode => staleDate(episode.first_aired, cachedAt)),
    }),
  episode: (
    profile: ProfileClients,
    { id, season, episode }: { id: DetailKey; season: number; episode: number },
    force?: boolean,
    signal?: AbortSignal,
  ) =>
    readMedia(profile, {
      source: 'episodes',
      id,
      force,
      signal,
      coordinates: [season, episode],
      schema: mediaDetails.episode(season, episode),
      request: ({ shows }, options) => shows.episodeSummary(String(id), season, episode, full, options),
      stale: (item, cachedAt) => staleDate(item.first_aired, cachedAt),
    }),
};

export { media };
