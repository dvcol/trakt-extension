import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, storeToRefs, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { createRouter, createMemoryHistory } from 'vue-router';

import { progressToListItem } from './progress.store';
import { useSearchStore } from './search.store';

import { computeNewArray, getTags, useListScroll } from '~/components/common/list/use-list-scroll';
import { usePanelItem } from '~/components/common/panel/use-panel-item';
import MoviePanelDetails from '~/components/views/panel/movie/MoviePanelDetails.vue';
import SearchComponent from '~/components/views/search/SearchComponent.vue';
import searchLabels from '~/i18n/en/search/search.json';
import { FILM } from '~/regression/fixtures';
import { useBadgeStore } from '~/stores/settings/badge.store';
import { resolveLinkUrl, useLinksStore } from '~/stores/settings/links.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { search, upNext, sendMessage } = vi.hoisted(() => ({ search: vi.fn(), upNext: vi.fn(), sendMessage: vi.fn() }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { search, progress: { upNext } } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn(), debug: vi.fn(), warn: vi.fn() } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user: ref('fixture'), isAuthenticated: ref(true) }) }));
vi.mock('~/components/common/panel/PanelLinks.vue', () => ({
  default: { name: 'PanelLinks', props: ['alias'], template: '<span data-alias>{{alias}}</span>' },
}));
vi.mock('~/components/common/panel/PanelAlias.vue', () => ({ default: { name: 'PanelAlias', template: '<span />' } }));
vi.mock('~/components/common/typography/TextField.vue', () => ({ default: { name: 'TextField', template: '<span />' } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({ getMovie: () => ref() }) }));
vi.mock('~/components/common/list/ListItem.vue', () => ({ default: { name: 'ListItem' } }));
vi.mock('~/components/common/list/ListButtons.vue', () => ({ default: { name: 'ListButtons' } }));
vi.mock('~/components/common/buttons/FloatingButton.vue', () => ({ default: { name: 'FloatingButton' } }));
vi.mock('~/stores/data/watching.store', () => ({ useWatchingStoreRefs: () => ({ isWatching: ref(false) }) }));
vi.mock('~/stores/app-state.store', () => ({ useAppStateStoreRefs: () => ({ footerOpen: ref(false), floating: ref(false), reverse: ref(false) }) }));
vi.mock('~/utils/window.utils', () => ({ watchMedia: () => ref(false) }));
vi.mock('~/stores/settings/extension.store', () => ({
  useExtensionSettingsStore: () => ({ getImageSettings: () => ({}) }),
  useExtensionSettingsStoreRefs: () => ({ isProgressEnabled: ref(true) }),
}));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));
vi.mock('~/stores/data/calendar.store', () => ({ fetchCalendarData: vi.fn() }));
vi.mock('~/utils/browser/browser-message.utils', () => ({ sendMessage }));
vi.mock('~/styles/colors.style', () => ({ BrandColors: { traktDark: '#990000' }, Colors: { white: '#fff' } }));
vi.mock('~/services/router.service', () => ({}));
vi.mock('~/utils/i18n.utils', () => ({
  useI18n: (scope: string) => (key: string) => Object.entries(searchLabels).find(([name]) => name === `${scope}__${key}`)?.[1].message ?? key,
}));

const progress = {
  episodeId: 501,
  showId: 731,
  showTitle: 'North',
  episodeTitle: 'Pilot',
  seasonNumber: 0,
  episodeNumber: 0,
  type: 'episode',
} as const;
const movie = { type: 'movie', movie: { title: 'Amber', ids: { trakt: 101 } } };
const show = { title: 'North', ids: { trakt: 303 } };
const episode = { title: 'Pilot', season: 0, number: 0, ids: { trakt: 101 } };
const special = { type: 'episode', show, episode };
const pagination = { page: 2, pageCount: 4, limit: 10, itemCount: 40 };
const labels = (item: ReturnType<typeof progressToListItem>) => item.tags?.map(tag => tag.label);
const routerForList = async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { name: 'search', path: '/', component: {} },
      { name: 'search-movie', path: '/movie/:movieId', component: {} },
      { name: 'search-episode', path: '/episode/:showId/:seasonNumber/:episodeNumber', component: {} },
    ],
  });
  await router.push('/');
  return router;
};

describe('episode rows', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    localStorage.clear();
  });

  it.each([
    ['series_premiere', 'primary'],
    ['season_premiere', 'primary'],
    ['mid_season_premiere', 'info'],
    ['series_finale', 'error'],
    ['season_finale', 'error'],
    ['mid_season_finale', 'info'],
  ])('keeps the provider label and color for %s', (kind, color) => {
    expect.assertions(1);
    const tags = getTags({ episode: { ...episode, episode_type: kind } }, { type: 'episode' });
    expect(tags).toContainEqual({ label: kind, i18n: ['common', 'tag'], type: color, bordered: false });
  });

  it.each([
    [1, 'series_premiere'],
    [2, 'season_premiere'],
  ] as const)('labels the first episode of season %i without provider metadata', (season, label) => {
    expect.assertions(1);
    const tags = getTags({ episode: { ...episode, season, number: 1 } }, { type: 'episode' });
    expect(tags?.map(tag => tag.label)).toContain(label);
  });

  describe.each(['episodeNumber', 'seasonNumber'] as const)('#281 Up Next %s', field => {
    it.each([
      undefined,
      '',
      ' ',
      '-1',
      '0.5',
      '1e2',
      'NaN',
      '9007199254740992',
      '9007199254740991.1',
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ])('omits an incomplete tag for %j', async invalid => {
      expect.assertions(7);
      const row = progressToListItem({ ...progress, [field]: invalid }, 0);
      expect(row.id).toBe(501);
      expect(row.meta?.ids.episode?.trakt).toBe(501);
      expect(row.title).toBe('Pilot');
      expect(row.content).toBe('North');
      expect(row.meta?.number?.[field === 'episodeNumber' ? 'episode' : 'season']).toBeUndefined();
      expect(labels(row)).toStrictEqual([]);
      const router = await routerForList();
      await usePanelItem(router).onItemClick({ item: row });
      expect(router.currentRoute.value.path).toBe('/');
    });
  });

  it.each([
    { seasonNumber: 0, episodeNumber: 0, caption: 'season 00 episode 00', path: '/episode/731/0/0' },
    { seasonNumber: 2, episodeNumber: 12, caption: 'season 02 episode 12', path: '/episode/731/2/12' },
  ])('#281 keeps $caption and its route', async ({ seasonNumber, episodeNumber, caption, path }) => {
    expect.assertions(3);
    const item = progressToListItem({ ...progress, seasonNumber, episodeNumber }, 1);
    expect(labels(item)).toContain(caption);
    expect(item.meta?.number).toStrictEqual({ season: Number(seasonNumber), episode: Number(episodeNumber) });
    const router = await routerForList();
    await usePanelItem(router).onItemClick({ item });
    expect(router.currentRoute.value.path).toBe(path);
  });

  it('#281 counts both Progress entries and only numbers the complete one', async () => {
    expect.assertions(2);
    await storage.sync.set('settings.badge', { enableBadge: true, badgeMode: 'progress' });
    upNext.mockResolvedValueOnce([{ ...progress, showTitle: 'South', seasonNumber: undefined }, progress]);
    await useBadgeStore().initBadgeStore();
    await vi.advanceTimersByTimeAsync(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0].payload).toMatchObject({ text: '2', title: 'Progress\n\nshow  |  South\nshow  |  North - s00e00' });
  });

  it('#285 omits links missing an index and fills all zero and ID placeholders on a complete row', () => {
    expect.assertions(2);
    vi.spyOn(useLinksStore(), 'getLinks').mockReturnValue([
      { id: 'first', label: 'watch', url: 'https://example.test/{{trakt}}/{{season}}/{{episode}}/{{episode}}', scopes: ['episode'] },
    ]);
    const missing = progressToListItem({ ...progress, episodeNumber: undefined }, 0);
    expect(missing.tags).toStrictEqual([]);
    const item = progressToListItem({ ...progress, episodeId: 4 }, 1);
    expect(item.tags?.find(t => t.label === 'watch')?.url).toBe('https://example.test/4/00/00/00');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5])('does not render a tag from an invalid shared coordinate %s', number => {
    expect.assertions(2);
    expect(getTags({ episode: { ...episode, number } }, { type: 'episode' })).toStrictEqual([]);
    expect(getTags({ season: { ids: { trakt: 202 }, number } }, { type: 'season' })).toStrictEqual([]);
  });

  it.each([
    { reason: 'missing number', value: { ...special, episode: { ...episode, number: undefined } } },
    { reason: 'missing season', value: { ...special, episode: { ...episode, season: undefined } } },
    { reason: 'fractional season', value: { ...special, episode: { ...episode, season: 1.5 } } },
    { reason: 'negative episode', value: { ...special, episode: { ...episode, number: -1 } } },
    { reason: 'missing parent', value: { ...special, show: undefined } },
    { reason: 'missing show ID', value: { ...special, show: { title: 'North' } } },
    { reason: 'missing episode ID', value: { ...special, episode: { ...episode, ids: {} } } },
    { reason: 'missing movie ID', value: { ...movie, movie: { title: 'B' } } },
    { reason: 'missing item', value: null },
    { reason: 'unsupported type', value: { ...movie, type: 'other' } },
  ])('#275 preserves valid rows around a $reason hit and across pages', async ({ value }) => {
    expect.assertions(7);
    const store = useSearchStore();
    store.types = ['episode', 'movie'];
    const rows = useListScroll(storeToRefs(store).searchResults);
    search
      .mockResolvedValueOnce({ data: [value, movie, value], pagination: { ...pagination, page: 1 } })
      .mockResolvedValueOnce({ data: [value, special, value], pagination });
    await store.fetchSearchResults({}, 'north');
    expect(rows.value.map(row => row.title)).toStrictEqual(['Amber']);
    const router = await routerForList();
    const panel = usePanelItem(router);
    await panel.onItemClick({ item: rows.value[0] });
    expect(router.currentRoute.value.path).toBe('/movie/101');
    await store.fetchSearchResults({ page: 2 }, 'north');
    expect(store.pagination).toStrictEqual(pagination);
    expect(rows.value.map(row => row.title)).toStrictEqual(['Amber', 'Pilot']);
    expect(new Set(rows.value.map(row => row.key)).size).toBe(2);
    expect(rows.value[1].meta?.number).toStrictEqual({ season: 0, episode: 0 });
    await panel.onItemClick({ item: rows.value[1] });
    expect(router.currentRoute.value.path).toBe('/episode/303/0/0');
  });

  it('#275 uses the declared media type after an invalid page', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    store.types = ['episode', 'person', 'show'];
    const rows = useListScroll(storeToRefs(store).searchResults);
    search.mockResolvedValueOnce({ data: [{}, null], pagination: { ...pagination, page: 1 } }).mockResolvedValueOnce({
      data: [
        { type: 'show', show, person: { name: 'wrong', ids: { trakt: 55 } } },
        { type: 'person', person: { name: 'Ada', ids: { trakt: 80 } } },
        { ...special, episode: { ...episode, season: 2, number: 12 } },
      ],
    });
    await store.fetchSearchResults({}, 'missing');
    expect(rows.value).toStrictEqual([]);
    expect(store.pagination).toStrictEqual({ ...pagination, page: 1 });
    await store.fetchSearchResults({}, 'north');
    expect(rows.value.map(row => [row.title, row.id])).toStrictEqual([
      ['North', 303],
      ['Ada', 80],
      ['Pilot', 101],
    ]);
  });

  it('#453 offers retry after a failed search and shows the empty state only on success', async () => {
    expect.assertions(10);
    const store = useSearchStore();
    store.search = 'north';
    search.mockRejectedValueOnce(new Error('503'));
    await expect(store.fetchSearchResults()).rejects.toThrow('503');
    const router = await routerForList();
    const view = mount(SearchComponent, { global: { plugins: [pinia, router], stubs: { NVirtualList: true } } });
    try {
      await vi.advanceTimersByTimeAsync(6000);
      expect(view.get('[role="alert"]').text()).toContain('Couldn’t load search results.');
      expect(view.findComponent({ name: 'ListScroll' }).exists()).toBeFalsy();
      const held = Promise.withResolvers<{ data: never[] }>();
      search.mockReturnValueOnce(held.promise);
      const retry = view.get('button');
      expect(retry.text()).toBe('Try again');
      await retry.trigger('click');
      await retry.trigger('click');
      await vi.advanceTimersByTimeAsync(500);
      expect(view.get('[role="status"]').text()).toContain('Retrying search…');
      expect(search).toHaveBeenCalledTimes(2);
      held.resolve({ data: [] });
      await vi.advanceTimersByTimeAsync(1);
      expect(view.find('[role="alert"]').exists()).toBeFalsy();
      expect(view.find('[role="status"]').exists()).toBeFalsy();
      expect(view.findComponent({ name: 'ListEmpty' }).exists()).toBeTruthy();
      store.search = '';
      await vi.advanceTimersByTimeAsync(1);
      expect(view.text()).toContain('Search for a title or a person.');
    } finally {
      view.unmount();
    }
  });

  it('#275 reaches a valid second page even when every first-page hit was skipped', async () => {
    expect.assertions(5);
    const store = useSearchStore();
    store.search = 'north';
    search
      .mockResolvedValueOnce({ data: [null, {}], pagination: { page: 1, pageCount: 2, limit: 2, itemCount: 4 } })
      .mockResolvedValueOnce({ data: [movie], pagination: { page: 2, pageCount: 2, limit: 2, itemCount: 4 } });
    await store.fetchSearchResults();
    const router = await routerForList();
    const view = mount(SearchComponent, { global: { plugins: [pinia, router], stubs: { NVirtualList: true } } });
    try {
      expect(store.searchResults).toStrictEqual([]);
      expect(view.get('button').text()).toContain('load_more');
      await view.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(search).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: 'north', pagination: expect.objectContaining({ page: 2 }) }),
        expect.any(AbortSignal),
      );
      expect(store.searchResults.map(row => row.movie?.title)).toStrictEqual(['Amber']);
      expect(store.pagination.page).toBe(2);
    } finally {
      view.unmount();
    }
  });

  it('#281 shows the series and coordinates in the badge even without media IDs', async () => {
    expect.assertions(2);
    await storage.sync.set('settings.badge', { enableBadge: true, badgeMode: 'progress' });
    upNext.mockResolvedValueOnce([
      { ...progress, showId: undefined },
      { ...progress, showTitle: 'South', episodeTitle: 'Intro', episodeId: undefined },
    ]);
    await useBadgeStore().initBadgeStore();
    await vi.advanceTimersByTimeAsync(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0].payload).toMatchObject({ text: '2', title: 'Progress\n\nshow  |  North - s00e00\nshow  |  South - s00e00' });
  });

  it('#285 uses the movie alias even when the entry ID names another movie', () => {
    expect.assertions(1);
    const links = useLinksStore();
    vi.spyOn(links, 'getLinks').mockReturnValue([
      { id: 'first', label: 'watch', url: 'https://example.test/{{trakt}}/{{alias}}', scopes: ['movie'] },
    ]);
    links.getAliasRef('movie', ref('101')).value = 'right';
    links.getAliasRef('movie', ref('501')).value = 'other';
    const [item] = computeNewArray([{ id: 501, type: 'movie', movie: movie.movie }]);
    expect(item.tags?.[0]?.url).toBe('https://example.test/101/right');
  });

  it('#285 uses the display title when an Up Next row lacks a show ID', () => {
    expect.assertions(2);
    vi.spyOn(useLinksStore(), 'getLinks').mockReturnValue([
      { id: 'first', label: 'watch', url: 'https://example.test/{{alias}}', scopes: ['episode'] },
    ]);
    const item = progressToListItem({ ...progress, showId: undefined }, 0);
    expect(item.tags?.find(t => t.label === 'watch')?.url).toBe('https://example.test/North');
    expect(item.getProgressQuery).toBeUndefined();
  });

  it('#275 keeps search usable with an unencodable slug even when a link requests it', async () => {
    expect.assertions(2);
    vi.spyOn(useLinksStore(), 'getLinks').mockReturnValue([
      { id: 'first', label: 'by ID', url: 'https://example.test/{{trakt}}', scopes: ['movie'] },
      { id: 'second', label: 'by slug', url: 'https://example.test/{{slug}}', scopes: ['movie'] },
    ]);
    const store = useSearchStore();
    const rows = useListScroll(storeToRefs(store).searchResults);
    search.mockResolvedValueOnce({ data: [{ type: 'movie', movie: { title: 'Broken', ids: { trakt: 202, slug: '\ud800' } } }, movie] });
    await store.fetchSearchResults({}, 'north');
    expect(rows.value[0].tags?.map(tag => tag.url)).toStrictEqual(['https://example.test/202']);
    expect(rows.value[1].tags?.[0].url).toBe('https://example.test/101');
  });

  it('#285 resolves repeated panel tokens, escapes titles and omits invalid coordinates', () => {
    expect.assertions(3);
    const url = 'https://example.test/{{title}}/{{episode}}/{{episode}}';
    expect(resolveLinkUrl(url, { title: 'North & South 🎬', episode: 0 })).toBe('https://example.test/North%20%26%20South%20%F0%9F%8E%AC/00/00');
    expect(resolveLinkUrl(url, { title: 'North' })).toBeUndefined();
    expect(resolveLinkUrl(url, { title: 'North', episode: Number.NaN })).toBeUndefined();
  });

  it('#275 prevents a previous page from appending to the next query', async () => {
    expect.assertions(7);
    const store = useSearchStore();
    const first = { ...pagination, page: 1 };
    const pending = Promise.withResolvers<unknown>();
    search.mockResolvedValueOnce({ data: [movie], pagination: first }).mockReturnValueOnce(pending.promise);
    store.search = 'north';
    await store.fetchSearchResults();
    store.search = 'south';
    await expect(store.fetchSearchResults({ page: 2 })).resolves.toBeFalsy();
    const fresh = store.fetchSearchResults();
    expect(store.loading).toBeTruthy();
    await expect(store.fetchSearchResults({ page: 2 })).resolves.toBeFalsy();
    expect(search).toHaveBeenCalledTimes(2);
    pending.resolve({ data: [special], pagination: first });
    await fresh;
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.searchResults.map(row => row.type)).toStrictEqual(['episode']);
    await expect(store.fetchSearchResults({ page: 3 })).resolves.toBeFalsy();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('#275 ignores a failed Load more request in the view after the store reports it, and can retry', async () => {
    expect.assertions(5);
    const store = useSearchStore();
    store.search = 'north';
    search
      .mockResolvedValueOnce({ data: [null], pagination: { page: 1, pageCount: 2 } })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ data: [movie], pagination: { page: 2, pageCount: 2 } });
    await store.fetchSearchResults();
    const router = await routerForList();
    const errorHandler = vi.fn();
    const view = mount(SearchComponent, { global: { plugins: [pinia, router], config: { errorHandler }, stubs: { NVirtualList: true } } });
    try {
      await view.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(errorHandler).not.toHaveBeenCalled();
      expect(store.loading).toBeFalsy();
      expect(store.pagination.page).toBe(1);
      await view.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(search).toHaveBeenCalledTimes(3);
      expect(store.searchResults[0].movie?.title).toBe('Amber');
    } finally {
      view.unmount();
    }
  });

  it('#285 falls back to the show title after clearing a custom alias', () => {
    expect.assertions(2);
    const links = useLinksStore();
    vi.spyOn(links, 'getLinks').mockReturnValue([{ id: 'first', label: 'watch', url: 'https://example.test/{{alias}}', scopes: ['episode'] }]);
    const alias = links.getAliasRef('show', ref('731'));
    alias.value = 'Fixture';
    const link = () => progressToListItem(progress, 0).tags?.find(t => t.label === 'watch')?.url;
    expect(link()).toBe('https://example.test/Fixture');
    alias.value = '';
    expect(link()).toBe('https://example.test/North');
  });

  it('#286 uses the movie alias in the panel even when a show has the same ID', async () => {
    expect.assertions(2);
    const links = useLinksStore();
    const id = ref(String(FILM.ids.trakt));
    links.getAliasRef('show', id).value = 'A show';
    const alias = links.getAliasRef('movie', id);
    alias.value = 'A film';
    const panel = mount(MoviePanelDetails, { props: { movie: FILM }, global: { plugins: [pinia] } });
    try {
      expect(panel.get('[data-alias]').text()).toBe('A film');
      alias.value = '';
      await vi.advanceTimersByTimeAsync(1);
      expect(panel.get('[data-alias]').text()).toBe(FILM.title);
    } finally {
      panel.unmount();
    }
  });
});
