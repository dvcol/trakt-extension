import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref, shallowRef } from 'vue';

import { useHistoryStore } from './history.store';
import { useMovieStore } from './movie.store';
import { useShowStore } from './show.store';

import { computeNewArray } from '~/components/common/list/use-list-scroll';
import { MOVIE } from '~/regression/fixtures';
import { useItemCollected, useItemPlayed } from '~/stores/composable/use-item-played';

const { history, watched, progress, movieCollection, showCollection } = vi.hoisted(() => ({
  history: vi.fn(),
  watched: vi.fn(),
  progress: vi.fn(),
  movieCollection: vi.fn(),
  showCollection: vi.fn(),
}));
vi.mock('~/services/trakt.service', () => ({
  TraktService: { history, progress: { movie: { watched, collection: movieCollection }, show: { watched: progress, collection: showCollection } } },
}));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(true), user: ref('viewer') }),
}));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));

const show = { title: 'North', year: 2020, ids: { trakt: 31, slug: 'north' } };
const episode = { title: 'Pilot', season: 1, number: 1, ids: { trakt: 42 } };
const film = { type: 'movie' as const, movie: MOVIE, id: 501, watched_at: '2026-03-01T04:05:06Z' };
const pilot = { type: 'episode' as const, show, episode, id: 601, watched_at: '2026-03-02T04:05:06Z' };
const recent = [film, pilot];
const earlier = [
  { ...film, id: 502, watched_at: '2026-02-01T04:05:06Z' },
  { ...pilot, id: 602, watched_at: '2026-02-02T04:05:06Z' },
];

/** Read the same indicators as the list panel and watched button. */
function indicators(entry = pilot) {
  const [movieRow, episodeRow] = computeNewArray([film, entry]);
  return { movieDate: useItemPlayed(shallowRef(movieRow)).date, episodeDate: useItemPlayed(shallowRef(episodeRow)).date };
}

/** Return the selected episode and movie through the same stores used by Calendar and History. */
async function loadCollection(timestamp: unknown, season: number, completed = true) {
  movieCollection.mockResolvedValueOnce([{ movie: MOVIE, collected_at: timestamp }]);
  showCollection.mockResolvedValueOnce({
    last_collected_at: timestamp,
    seasons: [{ number: season, aired: 1, completed: Number(completed), episodes: [{ number: 1, completed, collected_at: timestamp }] }],
  });
  await useMovieStore().fetchMovieCollected(true);
  await useShowStore().fetchShowCollectionProgress('31');
}

describe('history and collection indicators', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    await useHistoryStore().initHistoryStore();
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    localStorage.clear();
  });

  it.each([
    { order: 'newest first', first: recent, second: earlier },
    { order: 'oldest first', first: earlier, second: recent },
  ])('keeps independent dates for a movie and an episode with the same ID, $order', async ({ first, second }) => {
    expect.assertions(7);
    const store = useHistoryStore();
    const { movieDate, episodeDate } = indicators();
    history.mockResolvedValueOnce({ data: first }).mockResolvedValueOnce({ data: second });
    await store.fetchHistory();
    expect(movieDate.value).toBe(new Date(first[0].watched_at).toLocaleString());
    expect(episodeDate.value).toBe(new Date(first[1].watched_at).toLocaleString());
    await store.fetchHistory({ page: 2 });
    await store.fetchHistory({ page: 2 });
    expect(history).toHaveBeenCalledTimes(2);
    expect(store.history.map(row => row.id)).toStrictEqual([...first, ...second].map(row => row.id));
    expect(movieDate.value).toBe(new Date(film.watched_at).toLocaleString());
    expect(episodeDate.value).toBe(new Date(pilot.watched_at).toLocaleString());
    expect(store.getEpisodeHistory(42).value?.id).toBe(601);
  });

  it.each([
    { name: 'offsets', one: '2026-11-01T01:15:00-05:00', two: '2026-11-01T01:45:00-04:00', expected: 501 },
    { name: 'fractional seconds', one: '2026-01-01T00:00:00.12302Z', two: '2026-01-01T00:00:00.12301Z', expected: 501 },
    { name: 'equal instants', one: '2026-01-01T00:00:00.4Z', two: '2026-01-01T01:00:00.400+01:00', expected: 502 },
  ])('orders $name consistently after a replacement in reverse order', async ({ one, two, expected }) => {
    expect.assertions(2);
    const store = useHistoryStore();
    const latest = store.getMovieHistory(42);
    const plays = [
      { ...film, watched_at: one },
      { ...film, id: 502, watched_at: two },
    ];
    history.mockResolvedValueOnce({ data: plays }).mockResolvedValueOnce({ data: [...plays].reverse() });
    await store.fetchHistory();
    expect(latest.value?.id).toBe(expected);
    await store.fetchHistory();
    expect(latest.value?.id).toBe(expected);
  });

  it('updates live lookups after removing an older play, the latest play and clearing History', async () => {
    expect.assertions(6);
    const store = useHistoryStore();
    const movie = store.getMovieHistory(42);
    const series = store.getEpisodeHistory(42);
    history.mockResolvedValueOnce({ data: [...earlier, ...recent] });
    await store.fetchHistory();
    expect(movie.value?.id).toBe(501);
    expect(series.value?.id).toBe(601);
    store.history.splice(0, 1);
    expect(movie.value?.id).toBe(501);
    store.history.pop();
    expect(series.value?.id).toBe(602);
    store.clearState();
    expect(movie.value).toBeUndefined();
    expect(series.value).toBeUndefined();
  });

  it.each([
    { season: 0, number: 1 },
    { season: 1, number: 0 },
    { season: 1, number: 1 },
  ])('prefers explicit Trakt progress over newer History for a movie and S$season E$number', async ({ season, number }) => {
    expect.assertions(2);
    const entry = { ...pilot, episode: { ...episode, season, number } };
    const { movieDate, episodeDate } = indicators(entry);
    const [movie, episodePlay] = earlier;
    history.mockResolvedValueOnce({ data: [film, entry] });
    watched.mockResolvedValueOnce([{ movie: MOVIE, last_watched_at: movie.watched_at }]);
    progress.mockResolvedValueOnce({
      last_watched_at: episodePlay.watched_at,
      seasons: [{ number: season, completed: 1, aired: 1, episodes: [{ number, completed: true, last_watched_at: episodePlay.watched_at }] }],
    });
    await useHistoryStore().fetchHistory();
    await useMovieStore().fetchMovieWatched();
    await useShowStore().fetchShowProgress('31');
    expect(movieDate.value).toBe(new Date(movie.watched_at).toLocaleString());
    expect(episodeDate.value).toBe(new Date(episodePlay.watched_at).toLocaleString());
  });
  it.each([
    { zone: 'America/Los_Angeles', season: 0 },
    { zone: 'Europe/Paris', season: 1 },
  ])('#244 shows the same local collection time after loading and reopening season $season in $zone', async ({ zone, season }) => {
    expect.assertions(6);
    vi.stubEnv('TZ', zone);
    const stamp = '2026-03-01T04:05:06+01:00';
    const local = new Date('2026-03-01T03:05:06Z').toLocaleString();
    const [movieRow, episodeRow] = computeNewArray([film, { ...pilot, episode: { ...episode, season } }]);
    const movie = useItemCollected(shallowRef(movieRow));
    const special = useItemCollected(shallowRef(episodeRow));
    expect(movie.collected.value).toBeFalsy();
    expect(special.collected.value).toBeFalsy();
    await loadCollection(stamp, season);
    expect(movie.date.value).toBe(local);
    expect(special.date.value).toBe(local);
    expect(useItemCollected(shallowRef(movieRow)).date.value).toBe(local);
    expect(useItemCollected(shallowRef(episodeRow)).date.value).toBe(local);
  });

  it.each([undefined, null, '', 'invalid', '2026-02-29T04:05:06Z', '2026-03-01', 42])(
    '#244 keeps known membership without a valid timestamp (%#)',
    async stamp => {
      expect.assertions(4);
      await loadCollection(stamp, 1);
      const [movieRow, episodeRow] = computeNewArray([film, pilot]);
      const movie = useItemCollected(shallowRef(movieRow));
      const special = useItemCollected(shallowRef(episodeRow));
      expect(movie.collected.value).toBeTruthy();
      expect(special.collected.value).toBeTruthy();
      expect(movie.date.value).toBeUndefined();
      expect(special.date.value).toBeUndefined();
    },
  );

  it.each(['1966-09-08T00:00:00Z', '1970-01-01T00:00:00Z'])('#244 keeps the latest season date at or before the Unix epoch (%s)', async stamp => {
    expect.assertions(3);
    const entries = [stamp, '1965-09-08T00:00:00Z'].map((collected_at, index) => ({ number: index + 1, completed: true, collected_at }));
    showCollection.mockResolvedValueOnce({ last_collected_at: stamp, seasons: [{ number: 1, aired: 2, completed: 2, episodes: entries }] });
    const store = useShowStore();
    await store.fetchShowCollectionProgress('31');
    const result = store.getShowCollectionProgress(31);
    const date = new Date(stamp);
    expect(result?.date).toStrictEqual(date);
    expect(result?.seasons[0].date).toStrictEqual(date);
    expect(result?.seasons[0].episodes[0].date).toStrictEqual(date);
  });

  it('#244 drops the label when an episode is no longer collected, even with a stale time', async () => {
    expect.assertions(5);
    const [row] = computeNewArray([pilot]);
    const enabled = ref(true);
    const indicator = useItemCollected(shallowRef(row), enabled);
    await loadCollection(pilot.watched_at, 1);
    expect(indicator.date.value).toBe(new Date(pilot.watched_at).toLocaleString());
    enabled.value = false;
    expect(indicator.collected.value).toBeFalsy();
    expect(indicator.date.value).toBeUndefined();
    enabled.value = true;
    await loadCollection(pilot.watched_at, 1, false);
    expect(indicator.collected.value).toBeFalsy();
    expect(indicator.date.value).toBeUndefined();
  });
});
