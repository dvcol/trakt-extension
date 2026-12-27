import type { TraktMovieExtended } from '@dvcol/trakt-http-client/models';

/** Compare exact outcomes so a new exception or a different failure cannot pass as a known bug. */
export function expectedOutcome<Baseline, Target>({ baseline, target }: { baseline: Baseline; target: Target }) {
  return import.meta.env.TRAKT_REGRESSION_TARGET === '1' ? target : baseline;
}

/** Release a single pending operation at a chosen point in a test. */
export function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((onSuccess, onFailure) => {
    resolve = onSuccess;
    reject = onFailure;
  });
  return { promise, resolve, reject };
}

export const MOVIE = { title: 'Moonrise', year: 2026, ids: { trakt: 42, slug: 'moonrise-2026', imdb: 'tt0000042', tmdb: 420 } };

/** Identify the synthetic principal that reached the transport, even when requests share a URL. */
export function requestProfile([resource, options]: Parameters<typeof fetch>) {
  const request = new Request(resource, options);
  const authorization = request.headers.get('authorization');
  if (authorization === 'Bearer first') return 'first';
  if (authorization === 'Bearer second') return 'second';
  throw new Error('Missing or unexpected fixture authorization');
}

export const FILM: TraktMovieExtended = {
  ...MOVIE,
  tagline: '',
  overview: '',
  released: '2026-03-01',
  runtime: 92,
  country: 'us',
  updated_at: '2026-03-01T04:05:06Z',
  trailer: '',
  homepage: '',
  status: 'released',
  rating: 7,
  votes: 5,
  comment_count: 0,
  language: 'en',
  available_translations: [],
  genres: [],
  certification: 'PG',
  images: { fanart: [], poster: [], logo: [], clearart: [], banner: [], thumb: [] },
};
