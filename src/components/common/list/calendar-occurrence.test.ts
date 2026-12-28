import { shallowMount, flushPromises } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { computeNewArray } from './use-list-scroll';

import PosterComponent from '~/components/common/poster/PosterComponent.vue';
import { MOVIE } from '~/regression/fixtures';
import { getLoadingPlaceholder, getPlaceholder, spaceDate } from '~/stores/composable/use-calendar';

const getImageUrl = vi.hoisted(() => vi.fn(async ({ query }: { query: { id: number } }) => `poster-${query.id}`));
vi.mock('~/stores/data/image.store', () => ({ useImageStore: () => ({ imagesReady: true, getImageUrl }) }));
vi.mock('~/stores/settings/extension.store', () => ({ Brand: { New: 'new' }, useExtensionSettingsStoreRefs: () => ({ brand: ref('old') }) }));
vi.mock('~/components/common/panel/use-panel-item', () => ({}));
vi.mock('~/services/trakt.service', () => ({ TraktService: {} }));
vi.mock('~/services/router.service', () => ({}));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: vi.fn() }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const release = { id: 42, movie: MOVIE, date: new Date(2026, 11, 27) };
const airing = {
  id: 42,
  date: new Date(2026, 11, 27, 10),
  show: { title: 'North', year: 2020, ids: { trakt: 3, slug: 'north', imdb: 'tt0000003', tvdb: 31, tmdb: 32 } },
  episode: { title: 'Pilot', season: 1, number: 1, ids: { trakt: 42, imdb: 'tt0000043', tvdb: 43, tmdb: 44 } },
};
const later = { ...airing, date: new Date(2026, 11, 27, 19) };
const tomorrow = { ...release, date: new Date(2026, 11, 28) };

describe('calendar occurrences', () => {
  it.each(['prepend', 'append'])('combines overlapping pages and day labels on %s', direction => {
    expect.assertions(7);
    const first = [getLoadingPlaceholder(release.date), release, airing, later];
    const second = [airing, { ...release }, getPlaceholder(later.date), tomorrow];
    const pages = direction === 'prepend' ? [...second, ...first] : [...first, ...second];
    const rows = computeNewArray(pages, 'date');
    expect(rows.map(row => row.type)).toStrictEqual(['movie', 'episode', 'episode', 'movie']);
    expect(rows.map(row => row.id)).toStrictEqual([42, 42, 42, 42]);
    expect(rows.map(row => row.index)).toStrictEqual([0, 1, 2, 3]);
    expect(rows.map(row => row.date?.current)).toStrictEqual([release.date, airing.date, later.date, tomorrow.date]);
    expect(new Set(rows.map(row => row.key)).size).toBe(4);
    expect(rows.map(row => row.date?.sameDayAsNext)).toStrictEqual([true, true, false, false]);
    expect(rows.map(row => row.date?.sameDayAsPrevious)).toStrictEqual([false, true, true, false]);
  });

  it('breaks equal-time ties consistently when response order changes', () => {
    expect.assertions(2);
    const twin = { ...airing, id: 43, episode: { ...airing.episode, ids: { ...airing.episode.ids, trakt: 43 } } };
    const film = { ...release, date: airing.date };
    const group = [airing, film, twin];
    const rows = computeNewArray(group, 'date');
    expect(rows.map(row => row.type)).toStrictEqual(['movie', 'episode', 'episode']);
    expect(computeNewArray([...group].reverse(), 'date').map(row => row.key)).toStrictEqual(rows.map(row => row.key));
  });

  it('counts exact duplicates only once before the same rows reach the badge and timeline', () => {
    expect.assertions(2);
    const first = { ...airing, first_aired: airing.date.toISOString() };
    const second = { ...later, first_aired: later.date.toISOString() };
    const film = { ...release, released: '2026-12-27' };
    const rows = spaceDate([first, { ...first }, film, second], { startDate: release.date, endDate: tomorrow.date, days: 2 });
    expect(rows).toHaveLength(4);
    expect(rows.map(row => row.date)).toStrictEqual([release.date, airing.date, later.date, tomorrow.date]);
  });

  it('keeps TMDB and Trakt identities separate even when a re-release is clamped', () => {
    expect.assertions(2);
    const clamped = { id: 42, type: 'movie' as const, date: release.date, release_date: '1996-12-01' };
    const other = { ...clamped, release_date: '2007-03-16' };
    const rows = computeNewArray([release, clamped, other, clamped, { ...clamped, date: tomorrow.date }], 'date');
    expect(new Set(rows.map(row => row.key)).size).toBe(4);
    expect(rows.map(row => row.date?.current)).toStrictEqual([release.date, release.date, release.date, tomorrow.date]);
  });

  it('uses the local day for movie keys and preserves a distinct loading state', () => {
    expect.assertions(3);
    const evening = { ...release, date: later.date };
    const empty = getPlaceholder(release.date);
    const loading = getLoadingPlaceholder(release.date);
    expect(computeNewArray([evening, release], 'date')).toHaveLength(1);
    expect(getPlaceholder(evening.date).id).toBe(empty.id);
    expect(computeNewArray([empty, loading], 'date').map(row => row.id)).toStrictEqual([empty.id]);
  });

  it('keeps search results of different kinds with the same number', () => {
    expect.assertions(2);
    const rows = computeNewArray([release, airing, release]);
    expect(rows.map(row => row.type)).toStrictEqual(['movie', 'episode']);
    expect(rows[0].key).not.toBe(rows[1].key);
  });

  it('changes the poster when a collection media ID matches a different watchlist entry', async () => {
    expect.assertions(3);
    const first = { id: 42, movie: { ...MOVIE, ids: { ...MOVIE.ids, trakt: 71, tmdb: 101 } }, listed_at: release.date };
    const second = { id: 42, movie: { ...MOVIE, ids: { ...MOVIE.ids, trakt: 42, tmdb: 202 } }, collected_at: release.date };
    const [listed] = computeNewArray([first], item => item.listed_at);
    const [collected] = computeNewArray([second], item => item.collected_at);
    expect([listed.type, collected.type]).toStrictEqual(['movie', 'movie']);
    const wrapper = shallowMount(PosterComponent, { props: { item: { ...listed, type: 'movie' } } });
    try {
      await flushPromises();
      expect(getImageUrl.mock.calls.map(([request]) => request.query.id)).toStrictEqual([101]);
      await wrapper.setProps({ item: { ...collected, type: 'movie' } });
      await flushPromises();
      expect(getImageUrl.mock.calls.map(([request]) => request.query.id)).toStrictEqual([101, 202]);
    } finally {
      wrapper.unmount();
      getImageUrl.mockClear();
    }
  });

  it.each(['watched_at', 'listed_at'] as const)('uses the exact entry IDs for %s', field => {
    expect.assertions(2);
    const ids = ['9007199254740992', '9007199254740993'];
    const entries = ids.map(id => ({ id, movie: MOVIE, watched_at: release.date, listed_at: release.date }));
    const rows = computeNewArray([...entries, entries[0]], field);
    expect(rows.map(row => row.id)).toStrictEqual(ids);
    expect(rows.map(row => row.index)).toStrictEqual([0, 1]);
  });
});
