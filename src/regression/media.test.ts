import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

import { expectedOutcome, FILM } from './fixtures';

import type { Pinia } from 'pinia';

import PanelMovieStatistics from '~/components/common/panel/PanelMovieStatistics.vue';
import { useImageStore } from '~/stores/data/image.store';

const { posters, loadRatings, fetchRating } = vi.hoisted(() => ({ posters: vi.fn(), loadRatings: vi.fn(), fetchRating: vi.fn() }));
vi.mock('~/services/trakt.service', () => ({
  TraktService: {
    posters: { movie: posters },
    tmdbConfiguration: async () => ({ images: { secure_base_url: 'https://images.example.test/', poster_sizes: ['w300'], still_sizes: ['w300'] } }),
  },
}));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/stores/data/ratings.store', () => ({
  useRatingsStore: () => ({ loadRatings, fetchRating, getRatings: vi.fn(), getRating: vi.fn(), getLoading: vi.fn() }),
}));
vi.mock('~/stores/data/simkl.store', () => ({
  useSimklStore: () => ({ getMovie: () => ref(), getMovieLoading: () => ref(false) }),
}));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStoreRefs: () => ({ enableRatings: ref(true) }) }));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { trakt: { item: () => '' } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/components/common/panel/PanelStatistics.vue', () => ({ default: { name: 'PanelStatistics' } }));
vi.mock('~/components/common/panel/PanelTrailers.vue', () => ({ default: { name: 'PanelTrailers' } }));

const POSTER = { posters: [{ file_path: '/mock.jpg', vote_average: 8 }] };
const REQUEST = { query: { type: 'movie', id: 501 }, size: 'original' } as const;
const POSTER_URL = 'https://images.example.test/original/mock.jpg';

describe('movie posters and statistics', () => {
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
  });

  afterEach(async () => {
    // Image dictionaries survive disposal of the Pinia instance.
    const cleared = useImageStore().clearState();
    await vi.advanceTimersByTimeAsync(1000);
    await cleared;
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
    localStorage.clear();
  });

  it('shares one successful poster request between concurrent readers', async () => {
    expect.assertions(2);
    const images = useImageStore();
    await images.initImageStore();
    posters.mockResolvedValue(POSTER);
    const results = await Promise.all([images.getImageUrl(REQUEST), images.getImageUrl(REQUEST)]);
    expect(posters).toHaveBeenCalledTimes(1);
    expect(results).toMatchObject([{ poster: POSTER_URL }, { poster: POSTER_URL }]);
  });

  it.each(['offline', 'missing'])('#234 fetches a poster again after an initial %s response', async failure => {
    expect.assertions(2);
    const images = useImageStore();
    await images.initImageStore();
    const response = failure === 'offline' ? new Error('offline') : new Response(null, { status: 404 });
    posters.mockRejectedValueOnce(response).mockResolvedValueOnce(POSTER);
    const read = async (force: boolean) => {
      try {
        return await images.getImageUrl({ ...REQUEST, force });
      } catch (error) {
        if (error !== response) throw error;
        return 'offline';
      }
    };
    const initial = failure === 'offline' ? 'offline' : undefined;
    await expect(read(false)).resolves.toBe(initial);
    const image = await read(true);
    expect({ requests: posters.mock.calls.length, image }).toStrictEqual(
      expectedOutcome({ baseline: { requests: 1, image: initial }, target: { requests: 2, image: { poster: POSTER_URL, backdrop: undefined } } }),
    );
  });

  it.each(['before', 'after'])('#242 loads both ratings when the movie arrives %s mounting', async timing => {
    expect.assertions(2);
    const wrapper = shallowMount(PanelMovieStatistics, { props: { movie: timing === 'before' ? FILM : undefined } });
    try {
      if (timing === 'after') await wrapper.setProps({ movie: FILM });
      await nextTick();
      await vi.advanceTimersByTimeAsync(1000);
      expect(wrapper.props('movie')?.ids.trakt).toBe(42);
      expect([loadRatings.mock.calls.length, fetchRating.mock.calls.length]).toStrictEqual(
        expectedOutcome({ baseline: timing === 'before' ? [0, 0] : [1, 1], target: [1, 1] }),
      );
    } finally {
      wrapper.unmount();
    }
  });
});
