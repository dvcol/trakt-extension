import { TraktRatingType } from '@dvcol/trakt-http-client/models';
import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import PanelShowStatistics from './PanelShowStatistics.vue';
import PanelStatistics from './PanelStatistics.vue';

import { useRatingsStore } from '~/stores/data/ratings.store';
import { useShowStore } from '~/stores/data/show.store';

const { episodeRatings, seasonRatings, show, seasons, episode } = vi.hoisted(() => ({
  episodeRatings: vi.fn(),
  seasonRatings: vi.fn(),
  show: vi.fn(),
  seasons: vi.fn(),
  episode: vi.fn(),
}));

vi.mock('./PanelStatistics.vue', () => ({ default: { name: 'PanelStatistics', props: ['ratings'] } }));
vi.mock('./PanelTrailers.vue', () => ({ default: { name: 'PanelTrailers' } }));
vi.mock('~/services/trakt.service', () => ({
  TraktService: {
    show: { summary: show, seasons, episode },
    ratings: {
      get: async () => ({ data: [], pagination: { page: 1, pageCount: 1 } }),
      episode: episodeRatings,
      season: seasonRatings,
    },
  },
}));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(true), user: ref('viewer') }),
}));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStoreRefs: () => ({ enableRatings: ref(true) }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const ratings = { trakt: { rating: 8.5, votes: 101 } };
const id = 31;

describe('#243 special season and episode ratings', () => {
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    show.mockResolvedValue({ title: 'North', ids: { trakt: id, slug: 'north' } });
    episodeRatings.mockResolvedValue(ratings);
    seasonRatings.mockResolvedValue(ratings);
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it.each([
    { season: 0, number: 1 },
    { season: 1, number: 0 },
    { season: 1, number: 1 },
    { season: 0, number: undefined },
  ])('links to and reads ratings for season $season, episode $number', async ({ season, number }) => {
    expect.assertions(3);
    const store = useShowStore();
    const mode = number === undefined ? 'season' : 'episode';
    const wrapper = shallowMount(PanelShowStatistics, { props: { mode } });
    try {
      seasons.mockResolvedValue([{ number: season, ids: { trakt: 33 } }]);
      episode.mockResolvedValue({ season, number, ids: { trakt: 42 } });
      await store.fetchShow(String(id));
      await store.fetchShowSeasons(String(id));
      if (number !== undefined) await store.fetchShowEpisode(String(id), season, number);
      await wrapper.setProps({
        show: store.getShow(id),
        season: store.getShowSeasons(id)?.[season],
        episode: number === undefined ? undefined : store.getShowEpisode({ id, season, episode: number }),
      });
      await vi.advanceTimersByTimeAsync(250);
      const scores = wrapper.getComponent(PanelStatistics).props('ratings');
      const path = number === undefined ? '' : `/episodes/${String(number)}`;
      expect(scores?.find(item => item.icon === 'trakt')?.rating.url).toBe(`https://trakt.tv/shows/north/seasons/${String(season)}${path}/stats`);
      expect(episodeRatings.mock.calls).toStrictEqual(number === undefined ? [] : [[id, season, number, undefined]]);
      expect(seasonRatings.mock.calls).toStrictEqual(number === undefined ? [[id, season, undefined]] : []);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    { type: TraktRatingType.Seasons, query: { id } },
    { type: TraktRatingType.Episodes, query: { id, episode: 0 } },
    { type: TraktRatingType.Episodes, query: { id, season: 0 } },
    { type: TraktRatingType.Episodes, query: { id, season: -1, episode: 1 } },
    { type: TraktRatingType.Episodes, query: { id, season: 1, episode: 0.5 } },
  ])('rejects invalid or incomplete coordinates for $type $query', async ({ type, query }) => {
    expect.assertions(2);
    const read = useRatingsStore().fetchRating(type, query);
    await vi.advanceTimersByTimeAsync(250);
    await read;
    expect(episodeRatings).not.toHaveBeenCalled();
    expect(seasonRatings).not.toHaveBeenCalled();
  });

  it('keeps the same episode number in different seasons independent', async () => {
    expect.assertions(2);
    const store = useRatingsStore();
    const type = TraktRatingType.Episodes;
    const special = { id, season: 0, episode: 1 };
    const ordinary = { id, season: 1, episode: 1 };
    const other = { trakt: { rating: 6.5, votes: 70 } };
    episodeRatings.mockResolvedValueOnce(ratings).mockResolvedValueOnce(other);
    const first = store.fetchRating(type, special);
    await vi.advanceTimersByTimeAsync(250);
    await first;
    const next = store.fetchRating(type, ordinary);
    await vi.advanceTimersByTimeAsync(250);
    await next;
    expect(store.getRating(type, special)).toStrictEqual(ratings);
    expect(store.getRating(type, ordinary)).toStrictEqual(other);
  });
});
