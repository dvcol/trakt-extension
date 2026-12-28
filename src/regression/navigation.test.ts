import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, effectScope, nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter as createMemoryRouter } from 'vue-router';

import { deferred } from './fixtures';

import type { Pinia } from 'pinia';

import SearchNavbar from '~/components/views/search/SearchNavbar.vue';
import { ContextMenusHooks } from '~/models/context/context-menu-hooks.model';
import { ContextMenuId } from '~/models/context/context-menu.model';
import { RouterStorageKey } from '~/models/router.model';
import { createRouter } from '~/router/create-router';
import { routeKey } from '~/router/launch';
import { useSearchStore } from '~/stores/data/search.store';
import { useRouterStore } from '~/stores/router.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { openPopup, send, queue } = vi.hoisted(() => ({ openPopup: vi.fn(), send: vi.fn(), queue: vi.fn() }));
vi.mock('~/services/search-selection', async importOriginal => ({
  ...(await importOriginal<typeof import('~/services/search-selection')>()),
  queueSelection: queue,
}));
const initExtensionSettingsStore = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const waitForAuth = vi.hoisted(() => vi.fn(() => Promise.resolve(true)));
vi.mock('@dvcol/web-extension-utils/chrome/action', () => ({ openPopup }));
vi.mock('@dvcol/web-extension-utils/chrome/context', () => ({ context: undefined }));
vi.mock('@dvcol/web-extension-utils/chrome/runtime', () => ({ runtime: {}, chromeRuntimeId: 'fixture' }));
vi.mock('@dvcol/web-extension-utils/chrome/side-panel', () => ({ openPanel: vi.fn() }));
vi.mock('@dvcol/web-extension-utils/chrome/tabs', () => ({ createTab: vi.fn() }));
vi.mock('@dvcol/web-extension-utils/chrome/message', () => ({ sendMessageEvent: send, onMessageEvent: vi.fn() }));
vi.mock('~/router/routes', () => ({ routes: ['calendar', 'history', 'search', 'login'].map(name => ({ name, path: `/${name}`, component: {} })) }));
vi.mock('~/stores/app-state.store', () => ({
  useAppStateStoreRefs: () => ({ waitAppReady: ref(Promise.resolve(true)), startupFailure: ref(undefined) }),
}));
const recovery = ref<'retry' | 'sign-in'>();
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({
    waitAuthReady: {
      get value() {
        return waitForAuth();
      },
    },
    user: ref('viewer'),
    isAuthenticated: ref(true),
    recovery,
  }),
}));
vi.mock('~/stores/settings/extension.store', () => ({
  useExtensionSettingsStoreRefs: () => ({ restoreRoute: ref(true), restorePanel: ref(true), defaultTab: ref('search') }),
  useExtensionSettingsStore: () => ({ initExtensionSettingsStore }),
}));
vi.mock('~/services/trakt.service', () => ({ TraktService: { search: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { trakt: { query: () => '' } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const createNavigationApp = () => createApp({ name: 'NavigationTest', setup: () => () => null });

const SELECTION = { selectionText: 'sample movie', menuItemId: 1, editable: false, pageUrl: 'https://example.test/' };
const SEARCH = { name: 'search', query: { search: SELECTION.selectionText } };

describe('navigation and Chrome selections', () => {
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
    localStorage.clear();
    vi.unstubAllGlobals();
    queue.mockReset();
    send.mockReset();
    openPopup.mockReset();
    initExtensionSettingsStore.mockClear();
    waitForAuth.mockReset();
    recovery.value = undefined;
  });

  it('#193 offers recovery on a mounted route and keeps its destination', async () => {
    expect.assertions(2);
    const scope = effectScope();
    const startup = new AbortController();
    const router = scope.run(() => createRouter({ baseUrl: '/', signal: startup.signal }))!;
    try {
      await vi.advanceTimersByTimeAsync(1);
      await router.push('/calendar?day=1');
      recovery.value = 'retry';
      await vi.advanceTimersByTimeAsync(1);
      expect(router.currentRoute.value.name).toBe('login');
      expect(router.currentRoute.value.query).toStrictEqual({ redirect: '/calendar?day=1' });
    } finally {
      startup.abort();
      scope.stop();
    }
  });

  it('#259 ignores delayed route restoration and navigation after removal', async () => {
    expect.assertions(3);
    const startup = new AbortController();
    const route = deferred<undefined>();
    const store = useRouterStore();
    vi.spyOn(store, 'restoreLastRoute').mockReturnValueOnce(route.promise);
    const save = vi.spyOn(store, 'setLastRoute');
    const scope = effectScope();
    const router = scope.run(() => createRouter({ baseUrl: '/', signal: startup.signal }))!;
    try {
      startup.abort();
      route.resolve(undefined);
      await vi.advanceTimersByTimeAsync(1);
      await router.push('/history');
      expect(initExtensionSettingsStore).not.toHaveBeenCalled();
      expect(router.currentRoute.value.path).toBe('/');
      expect(save).not.toHaveBeenCalled();
    } finally {
      scope.stop();
    }
  });

  it('#259 settles navigation when removal interrupts an unresolved gate', async () => {
    expect.assertions(3);
    const startup = new AbortController();
    const route = deferred<undefined>();
    const login = deferred<boolean>();
    waitForAuth.mockReturnValue(login.promise);
    const store = useRouterStore();
    vi.spyOn(store, 'restoreLastRoute').mockReturnValueOnce(route.promise);
    const save = vi.spyOn(store, 'setLastRoute');
    const scope = effectScope();
    const router = scope.run(() => createRouter({ baseUrl: '/', signal: startup.signal }))!;
    try {
      const navigation = router.push('/history');
      await vi.advanceTimersByTimeAsync(1);
      expect(waitForAuth).toHaveBeenCalledExactlyOnceWith();
      startup.abort();
      await vi.advanceTimersByTimeAsync(1);
      await expect(Promise.race([navigation, Promise.resolve('pending')])).resolves.toBeInstanceOf(Error);
      expect(save).not.toHaveBeenCalled();
    } finally {
      startup.abort();
      login.resolve(true);
      route.resolve(undefined);
      scope.stop();
    }
  });

  it.each([
    { name: 'options', path: '/views/options/index.html', view: { option: true, web: false }, baseUrl: '/' },
    { name: 'popup', path: '/views/popup/index.html', view: { popup: true, web: false }, baseUrl: '/' },
    { name: 'panel', path: '/views/panel/index.html', view: { panel: true, web: false }, baseUrl: '/' },
    {
      name: 'PWA',
      initial: '/trakt-extension/index.html',
      path: '/trakt-extension/',
      view: { web: true, popup: true },
      baseUrl: '/trakt-extension/',
    },
    { name: 'embedded popup', initial: '/host/index.html', path: '/host/', view: { popup: true }, baseUrl: '/host/' },
    { name: 'embedded panel', initial: '/host/index.html', path: '/host/', view: { panel: true, web: false }, baseUrl: '/host/' },
    { name: 'embedded app', initial: '/host/index.html', path: '/host/', view: undefined, baseUrl: '/host/' },
  ])('#260 preserves the $name document on navigation after a callback', async ({ path, view, baseUrl, initial }) => {
    expect.assertions(7);
    const previous = window.location.href;
    const { state } = window.history;
    const base = document.createElement('base');
    base.target = '_blank';
    document.head.append(base);
    window.history.replaceState(null, '', `${initial ?? path}?code=fixture#/search`);
    const scope = effectScope();
    const app = createNavigationApp();
    const router = scope.run(() => createRouter({ baseUrl, view }))!;
    try {
      app.use(router).mount(document.createElement('div'));
      await router.isReady();
      await vi.advanceTimersByTimeAsync(1);
      expect(useRouterStore().baseUrl).toBe(baseUrl);
      expect(useRouterStore().routeParam).toStrictEqual({ code: 'fixture' });
      expect(window.location.pathname).toBe(path);
      expect(window.location.search).toBe('');
      await router.push('/history');
      expect(window.location.href).toBe(new URL(`${path}#/history`, previous).href);
      router.back();
      await vi.advanceTimersByTimeAsync(20);
      expect(window.location.href).toBe(new URL(`${path}#/search`, previous).href);
      expect(router.currentRoute.value.path).toBe('/search');
    } finally {
      app.unmount();
      router.options.history.destroy();
      scope.stop();
      base.remove();
      window.history.replaceState(state, '', previous);
    }
  });

  it.each(['/', '/calendar'])('#226 retains an explicit destination when launching at %s', async path => {
    expect.assertions(2);
    const previous = window.location.href;
    const { state } = window.history;
    const scope = effectScope();
    const app = createNavigationApp();
    await storage.local.set(routeKey('viewer', { baseUrl: '/' }), { name: 'history' });
    window.history.replaceState(null, '', `/#${path}`);
    const router = scope.run(() => createRouter({ baseUrl: '/' }))!;
    try {
      expect(router.options.history.location).toBe(path);
      app.use(router).mount(document.createElement('div'));
      await router.isReady();
      await vi.advanceTimersByTimeAsync(1);
      expect(router.currentRoute.value.path).toBe(path === '/' ? '/history' : path);
    } finally {
      app.unmount();
      router.options.history.destroy();
      scope.stop();
      window.history.replaceState(state, '', previous);
    }
  });

  it.each(['movieId', 'search'])('#227 restores the last route after only the %s changed', async field => {
    expect.assertions(2);
    const router = createMemoryRouter({
      history: createMemoryHistory(),
      routes: [
        { name: 'history-movie', path: '/history/movie/:movieId', component: {} },
        { name: 'search', path: '/search', component: {} },
      ],
    });
    const route = (value: string) =>
      router.resolve(field === 'movieId' ? { name: 'history-movie', params: { movieId: value } } : { name: 'search', query: { search: value } });
    const saved = useRouterStore();
    await router.push(route('42'));
    await saved.setLastRoute(router.currentRoute.value);
    await router.push(route('99'));
    await saved.setLastRoute(router.currentRoute.value);
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const restored = await useRouterStore().restoreLastRoute();
    expect(restored?.name).toBe(route('99').name);
    expect(router.resolve(restored ?? '/').fullPath).toBe(route('99').fullPath);
  });

  it.each([true, false])('#228 opens the popup with receiver availability set to %s', async receiver => {
    expect.assertions(4);
    vi.stubGlobal('chrome', { windows: { getCurrent: vi.fn().mockResolvedValue({ id: 8 }) } });
    const missingReceiver = new Error('Could not establish connection. Receiving end does not exist.');
    send.mockImplementationOnce(() => (receiver ? Promise.resolve() : Promise.reject(missingReceiver)));
    const original = { name: 'calendar' };
    await storage.local.set(RouterStorageKey.LastRoute, original);
    const opening = ContextMenusHooks[ContextMenuId.OpenInSideTrakt](SELECTION);
    expect(openPopup).toHaveBeenCalledTimes(1);
    await opening;
    expect(queue).toHaveBeenCalledExactlyOnceWith({ surface: 'popup', windowId: 8 }, { text: SELECTION.selectionText, opened: undefined });
    expect(send).not.toHaveBeenCalled();
    await expect(storage.local.get(RouterStorageKey.LastRoute)).resolves.toStrictEqual(original);
  });

  it.each(['before', 'after'])('#228 applies a search selection routed %s the toolbar mounts', async timing => {
    expect.assertions(2);
    const router = createMemoryRouter({
      history: createMemoryHistory(),
      routes: [{ name: 'search', path: '/search', component: {} }],
    });
    await router.push(timing === 'before' ? SEARCH : { name: 'search' });
    await router.isReady();
    const store = useSearchStore();
    await store.initSearchStore();
    const wrapper = shallowMount(SearchNavbar, { global: { plugins: [router] } });
    try {
      if (timing === 'after') await router.push(SEARCH);
      await nextTick();
      await vi.advanceTimersByTimeAsync(5000);
      expect(router.currentRoute.value.query.search).toBe(SELECTION.selectionText);
      const applied = { text: SELECTION.selectionText, saved: true };
      expect({ text: store.search, saved: store.history.has(SELECTION.selectionText) }).toStrictEqual(applied);
    } finally {
      wrapper.unmount();
    }
  });

  it('#229 adds selected text to search history without replacing the saved route', async () => {
    expect.assertions(1);
    const original = { name: 'calendar' };
    await storage.local.set(RouterStorageKey.LastRoute, original);
    const addSelection = async (selectionText: string) => {
      await ContextMenusHooks[ContextMenuId.AddToSearchHistory]({ ...SELECTION, selectionText });
      await vi.advanceTimersByTimeAsync(5000);
    };
    await addSelection('first movie');
    await addSelection('other movie');
    const route = await storage.local.get(RouterStorageKey.LastRoute);
    const history = await storage.local.get('data.search.history');
    expect({ route, history }).toStrictEqual({ route: original, history: ['other movie', 'first movie'] });
  });
});
