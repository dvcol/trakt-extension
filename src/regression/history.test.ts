import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, storeToRefs } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref, shallowRef } from 'vue';

import { deferred, expectedOutcome, MOVIE } from './fixtures';

import type { Pinia } from 'pinia';
import type { Ref } from 'vue';

import ListButton from '~/components/common/list/ListButton.vue';
import ListButtonWatched from '~/components/common/list/ListButtonWatched.vue';
import { computeNewArray, useListScroll } from '~/components/common/list/use-list-scroll';
import { DefaultLists } from '~/models/list.model';
import { useItemCollected, useItemPlayed } from '~/stores/composable/use-item-played';
import { useHistoryStore } from '~/stores/data/history.store';
import { useMovieStore } from '~/stores/data/movie.store';
import { useShowStore } from '~/stores/data/show.store';
import { useWatchingStore } from '~/stores/data/watching.store';

let user: Ref<string>;
const { history, removeHistory, watched, collected, failure, watching, showWatched, showCollected } = vi.hoisted(() => ({
  history: vi.fn(),
  removeHistory: vi.fn(),
  watched: vi.fn(),
  collected: vi.fn(),
  failure: vi.fn(),
  watching: vi.fn(),
  showWatched: vi.fn(),
  showCollected: vi.fn(),
}));
vi.mock('~/services/trakt.service', () => ({
  TraktService: {
    history,
    remove: { history: removeHistory },
    checkin: { watching },
    progress: { movie: { watched, collection: collected }, show: { watched: showWatched, collection: showCollected } },
  },
}));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success: vi.fn() } } }));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(true), user }),
}));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ activeList: ref(DefaultLists.Watchlist) }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));
vi.mock('~/components/common/panel/use-panel-item', () => ({}));

const LATEST = { id: 501, movie: MOVIE, type: 'movie', watched_at: '2026-03-01T04:05:06Z' };
const EARLIER = { ...LATEST, id: 502, watched_at: '2026-02-01T04:05:06Z' };

/** Model a completed episode with the timestamp field returned by each endpoint. */
function episodeProgress(kind: 'watched' | 'collection', season: number) {
  const timestamp = kind === 'watched' ? 'last_watched_at' : 'collected_at';
  const episode = { number: 1, completed: true, [timestamp]: LATEST.watched_at };
  return {
    seasons: [{ number: season, completed: 1, aired: 1, episodes: [episode] }],
    [kind === 'watched' ? 'last_watched_at' : 'last_collected_at']: LATEST.watched_at,
  };
}

describe('history and progress', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    user = ref('viewer');
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    history.mockResolvedValue({ data: [] });
    watched.mockResolvedValue([]);
    collected.mockResolvedValue([]);
    await useHistoryStore().initHistoryStore();
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
    localStorage.clear();
  });

  it.each([
    { playId: 501, index: 0 },
    { playId: 502, index: 1 },
  ])('#192 targets only play $playId when removing a rewatch from its row', async ({ playId, index }) => {
    expect.assertions(4);
    const store = useHistoryStore();
    history.mockResolvedValueOnce({ data: [LATEST, EARLIER] });
    await store.fetchHistory();
    await nextTick();
    const rows = useListScroll(storeToRefs(store).filteredHistory, 'watched_at').value;
    expect(rows.map(row => row.id)).toStrictEqual([501, 502]);
    const item = rows[index];
    const wrapper = shallowMount(ListButtonWatched, { props: { item, disableFetch: true } });
    try {
      const button = wrapper.getComponent(ListButton);
      expect(button.props('colored')).toBeTruthy();
      button.vm.$emit('onClick');
      const [click] = wrapper.emitted<[{ request: Promise<void> }]>('onClick') ?? [];
      await click[0].request;
      expect(failure).not.toHaveBeenCalled();
      expect(removeHistory.mock.calls).toStrictEqual(
        expectedOutcome({
          baseline: [[{ movies: [{ ids: { trakt: 42 } }] }]],
          target: [[{ ids: [playId] }]],
        }),
      );
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    { rowId: 501, mediaId: 42, matches: true },
    { rowId: 42, mediaId: 99, matches: false },
    { rowId: 42, mediaId: 42, matches: true },
  ])('#204 matches the current movie against media $mediaId on row $rowId', async ({ rowId, mediaId, matches }) => {
    expect.assertions(2);
    const store = useWatchingStore();
    watching.mockResolvedValueOnce({ type: 'movie', movie: MOVIE, expires_at: '2026-12-27T13:00:00Z' });
    const movie = { ...MOVIE, ids: { ...MOVIE.ids, trakt: mediaId } };
    const [item] = computeNewArray([{ id: rowId, movie }]);
    try {
      await store.initWatchingStore();
      await nextTick();
      expect(store.isWatching).toBeTruthy();
      expect(store.isWatchingListItem(item)).toBe(expectedOutcome({ baseline: rowId === 42, target: matches }));
    } finally {
      store.destroyWatchingStore();
    }
  });

  it('#231 keeps the most recent watched timestamp while loading older pages', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    history.mockResolvedValueOnce({ data: [LATEST] }).mockResolvedValueOnce({ data: [EARLIER] });
    await store.fetchHistory();
    const lastPlay = store.getMovieHistory(42);
    expect(lastPlay.value?.watched_at).toBe(LATEST.watched_at);
    await store.fetchHistory({ page: 2 });
    await nextTick();
    expect(store.history.map(row => row.id)).toStrictEqual([501, 502]);
    expect(lastPlay.value?.watched_at).toBe(expectedOutcome({ baseline: EARLIER.watched_at, target: LATEST.watched_at }));
  });

  it.each([true, false])('#230 replaces the requested history range with an earlier read pending = %s', async overlapping => {
    expect.assertions(2);
    const store = useHistoryStore();
    const held = deferred<{ data: (typeof LATEST)[] }>();
    history.mockReturnValueOnce(held.promise).mockResolvedValueOnce({ data: [] });
    const first = store.fetchHistory();
    const range = { start: new Date('2026-04-01T00:00:00Z'), end: new Date('2026-04-03T00:00:00Z') };
    const change = overlapping ? store.setHistoryRange(range) : first.then(() => store.setHistoryRange(range));
    held.resolve({ data: [LATEST] });
    await Promise.all([change, first]);
    expect(store.historyStart).toStrictEqual(range.start);
    const requests = history.mock.calls.map(([query]) => query.start_at);
    const expected = { requests: [undefined, range.start.toISOString()], rows: [] };
    expect({ requests, rows: store.history.map(row => row.id) }).toStrictEqual(
      expectedOutcome({ baseline: overlapping ? { requests: [undefined], rows: [501] } : expected, target: expected }),
    );
  });

  it('#230 ignores a history page that arrives after clearing the profile', async () => {
    expect.assertions(2);
    const store = useHistoryStore();
    const held = deferred<{ data: (typeof LATEST)[] }>();
    history.mockReturnValueOnce(held.promise);
    const request = store.fetchHistory();
    store.clearState();
    held.resolve({ data: [LATEST] });
    await request;
    expect(store.loading).toBeFalsy();
    expect(store.history.map(row => row.id)).toStrictEqual(expectedOutcome({ baseline: [501], target: [] }));
  });

  describe.each([
    { kind: 'watched', service: watched, fetch: () => useMovieStore().fetchMovieWatched, lookup: () => useMovieStore().getMovieWatched(42).value },
    {
      kind: 'collected',
      service: collected,
      fetch: () => useMovieStore().fetchMovieCollected,
      lookup: () => useMovieStore().getMovieCollected(42).value,
    },
  ])('$kind snapshot', ({ service, fetch, lookup }) => {
    const snapshot = [{ movie: MOVIE, last_watched_at: LATEST.watched_at, collected_at: LATEST.watched_at }];

    it('#232 ignores movie progress from a previous profile after a switch', async () => {
      expect.assertions(3);
      await useMovieStore().initMovieStore();
      const load = fetch();
      const held = deferred<typeof snapshot>();
      service.mockReturnValueOnce(held.promise).mockResolvedValueOnce([]);
      const first = load();
      user.value = 'second';
      try {
        await nextTick();
        await load();
        expect(service).toHaveBeenCalledTimes(2);
        expect(lookup()).toBeUndefined();
      } finally {
        held.resolve(snapshot);
        await first;
      }
      expect(lookup()?.movie.ids.trakt).toBe(expectedOutcome({ baseline: 42, target: undefined }));
    });

    it('#233 removes a movie absent from a successful full replacement', async () => {
      expect.assertions(2);
      const load = fetch();
      service.mockResolvedValueOnce(snapshot).mockResolvedValueOnce([]);
      await load();
      expect(lookup()?.movie.ids.trakt).toBe(42);
      await load();
      expect(lookup()?.movie.ids.trakt).toBe(expectedOutcome({ baseline: 42, target: undefined }));
    });

    it('#233 retains confirmed state if a forced refresh fails', async () => {
      expect.assertions(2);
      const load = fetch();
      service.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('offline'));
      await load();
      await expect(load(true)).rejects.toThrow('offline');
      expect(lookup()?.movie.ids.trakt).toBe(expectedOutcome({ baseline: undefined, target: 42 }));
    });
  });
  it.each(['watched', 'collection'] as const)('#232 ignores late show %s from a previous profile', async kind => {
    expect.assertions(3);
    const store = useShowStore();
    store.initShowStore();
    const load = kind === 'watched' ? store.fetchShowProgress : store.fetchShowCollectionProgress;
    const lookup = kind === 'watched' ? store.getShowWatchedProgress : store.getShowCollectionProgress;
    const service = kind === 'watched' ? showWatched : showCollected;
    const held = deferred<ReturnType<typeof episodeProgress>>();
    service.mockReturnValueOnce(held.promise).mockResolvedValueOnce({ seasons: [] });
    const first = load('42');
    user.value = 'second';
    try {
      await nextTick();
      await load('42');
      expect(service).toHaveBeenCalledTimes(2);
      expect(lookup(42)?.seasons).toHaveLength(0);
    } finally {
      held.resolve(episodeProgress(kind, 1));
      await first;
    }
    expect(lookup(42)?.seasons).toHaveLength(expectedOutcome({ baseline: 1, target: 0 }));
  });

  /** Build a real list item from a show and episode before displaying its progress. */
  async function episodeStatus(season: number) {
    showWatched.mockResolvedValueOnce(episodeProgress('watched', season));
    showCollected.mockResolvedValueOnce(episodeProgress('collection', season));
    const store = useShowStore();
    await store.fetchShowProgress('42');
    await store.fetchShowCollectionProgress('42');
    const show = { title: 'North', year: 2020, ids: { trakt: 42, slug: 'north', imdb: 'tt0000003', tvdb: 31, tmdb: 32 } };
    const episode = { title: 'Pilot', season, number: 1, ids: { trakt: 421, imdb: 'tt0000043', tvdb: 43, tmdb: 44 } };
    const [row] = computeNewArray([{ id: 421, show, episode }]);
    const item = shallowRef(row);
    const { played } = useItemPlayed(item);
    const collection = useItemCollected(item);
    return { played: played.value, member: Boolean(collection.collected.value), date: collection.date.value };
  }

  it.each([0, 1])('#243 shows watched and collected episodes for season %i', async season => {
    expect.assertions(1);
    const { played, member } = await episodeStatus(season);
    expect({ played, member }).toStrictEqual(
      expectedOutcome({
        baseline: { played: season === 1, member: season === 1 },
        target: { played: true, member: true },
      }),
    );
  });

  it('#244 exposes a local collection timestamp for a collected episode', async () => {
    expect.assertions(2);
    const { member, date } = await episodeStatus(1);
    expect(member).toBeTruthy();
    expect(date).toBe(expectedOutcome({ baseline: undefined, target: new Date(LATEST.watched_at).toLocaleString() }));
  });

  it('exposes a local collection timestamp for a collected movie', async () => {
    expect.assertions(1);
    collected.mockResolvedValueOnce([{ movie: MOVIE, collected_at: LATEST.watched_at }]);
    await useMovieStore().fetchMovieCollected();
    const [row] = computeNewArray([{ id: 42, movie: MOVIE }]);
    expect(useItemCollected(shallowRef(row)).date.value).toBe(new Date(LATEST.watched_at).toLocaleString());
  });
});
