import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, effectScope, h, KeepAlive, ref } from 'vue';

import { createRouter, type RouterOptions } from './create-router';
import { loginDestination, rememberLogin, resumeLogin, routeKey } from './launch';

import RouteRecovery from '~/components/container/RouteRecovery.vue';
import LoginComponent from '~/components/views/login/LoginComponent.vue';
import { RouterStorageKey } from '~/models/router.model';
import { useRouterStore } from '~/stores/router.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { approve, settings } = vi.hoisted(() => ({ approve: vi.fn(), settings: vi.fn().mockResolvedValue(true) }));
const runtime = vi.hoisted((): { id?: string } => ({}));
vi.mock('@dvcol/web-extension-utils/chrome/runtime', () => ({
  get chromeRuntimeId() {
    return runtime.id;
  },
}));
const user = ref('viewer');
const isAuthenticated = ref(true);
const restoreRoute = ref(true);
const restorePanel = ref(true);
const defaultTab = ref('calendar');
vi.mock('~/stores/app-state.store', () => ({
  useAppStateStoreRefs: () => ({ waitAppReady: ref(Promise.resolve(true)), startupFailure: ref(undefined) }),
}));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({
    waitAuthReady: ref(Promise.resolve(true)),
    user,
    isAuthenticated,
    recovery: ref(undefined),
    loading: ref(false),
  }),
  useAuthSettingsStore: () => ({ importAuth: vi.fn() }),
}));
vi.mock('~/stores/settings/extension.store', () => ({
  useExtensionSettingsStoreRefs: () => ({ restoreRoute, restorePanel, defaultTab }),
  useExtensionSettingsStore: () => ({ initExtensionSettingsStore: settings }),
}));
vi.mock('~/services/trakt.service', () => ({ TraktService: { approve } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: {} }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/stores/composable/use-links', () => ({ useOpenLink: () => vi.fn() }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (value: string) => value }));
vi.mock('~/components/common/background/GridBackground.vue', () => ({ default: { render: () => null } }));
vi.mock('~/components/views/login/LoginCard.vue', () => ({
  default: { emits: ['onSignIn'], template: '<button type="button" @click="$emit(\'onSignIn\')">Continue</button>' },
}));
vi.mock('~/components/views/progress/ProgressComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/calendar/CalendarComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/calendar/CalendarNavbar.vue', () => ({ default: {} }));
vi.mock('~/components/views/search/SearchComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/search/SearchNavbar.vue', () => ({ default: {} }));
vi.mock('~/components/views/panel/show/ShowPanel.vue', () => ({ default: {} }));
vi.mock('~/components/views/history/HistoryComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/history/HistoryNavbar.vue', () => ({ default: {} }));
vi.mock('~/components/views/panel/movie/MoviePanel.vue', () => ({ default: {} }));

const viewerKey = routeKey('viewer', { baseUrl: '/' });
const stops = new Set<() => void>();

function launch(url = '/#/', options: RouterOptions = {}) {
  const previous = window.location.href;
  const { state } = window.history;
  window.history.replaceState(null, '', url);
  const scope = effectScope();
  const startup = new AbortController();
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = scope.run(() => createRouter({ baseUrl: '/', ...options, signal: startup.signal }))!;
  const root = document.createElement('div');
  const app = createApp(() => [
    h(KeepAlive, null, {
      default: () => (router.currentRoute.value.name === 'login' ? h(LoginComponent) : null),
    }),
    h(RouteRecovery),
  ]);
  function stop() {
    if (!stops.delete(stop)) return;
    startup.abort();
    app.unmount();
    scope.stop();
    disposePinia(pinia);
    window.history.replaceState(state, '', previous);
  }
  stops.add(stop);
  app.use(pinia).use(router).mount(root);
  return { router, root, stop, store: useRouterStore(pinia) };
}

async function settle({ router }: ReturnType<typeof launch>) {
  await router.isReady();
  await vi.advanceTimersByTimeAsync(10);
  return router.currentRoute.value.fullPath;
}

describe('launch destinations', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    runtime.id = undefined;
    isAuthenticated.value = true;
    user.value = 'viewer';
    restorePanel.value = true;
    restoreRoute.value = true;
    defaultTab.value = 'calendar';
  });

  afterEach(() => {
    stops.forEach(stop => stop());
    setActivePinia(undefined);
    vi.restoreAllMocks();
    settings.mockReset();
    approve.mockReset();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it.each([
    {
      target: '/search?search=North&refresh=true&code=unused',
      safe: '/search?search=North',
      error: new TypeError('Failed to fetch dynamically imported module: /old.js'),
    },
    { target: '/history/movie/42', safe: '/history/movie/42', error: new TypeError('Importing a module script failed.') },
    { target: '/calendar?day=1&state=unused', safe: '/calendar?day=1', error: new TypeError('error loading dynamically imported module: /old.js') },
    { target: '/search', safe: '/search', error: new Error('Unable to preload CSS for /old.css') },
  ])('#252 offers only the safe destination after repeated import failures on $target', async ({ target, safe, error }) => {
    expect.assertions(7);
    const app = launch('/#/history', { view: { web: true } });
    await settle(app);
    const fail = app.router.beforeResolve(() => {
      throw error;
    });
    await expect(app.router.push(target)).rejects.toBe(error);
    expect(app.store.retryRoute).toBe(safe);
    expect(app.router.currentRoute.value.fullPath).toBe('/history');
    await expect(app.router.push(safe)).rejects.toBe(error);
    expect(app.store.retryRoute).toBe(safe);
    fail();
    await app.router.push(safe);
    expect(app.router.currentRoute.value.fullPath).toBe(safe);
    expect(app.store.retryRoute).toBeUndefined();
  });

  it('#252 retries an initial lazy route without another session or callback', async () => {
    expect.assertions(7);
    const error = new TypeError('Failed to fetch dynamically imported module: /search.js');
    const app = launch('/#/search?search=North&state=discard', { view: { web: true } });
    const pass = app.router.beforeResolve(() => {
      throw error;
    });
    await expect(app.router.isReady()).rejects.toBe(error);
    expect(app.store.retryRoute).toBe('/search?search=North');
    const retry = app.root.querySelector<HTMLAnchorElement>('[role="alert"] a');
    expect(retry?.textContent).toContain('Try again');
    pass();
    retry?.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(app.root.querySelector('[role="alert"]')).toBeNull();
    expect(app.router.currentRoute.value.name).toBe('search');
    expect(app.store.retryRoute).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
  });

  it('#252 falls back to the default tab when a missing panel has invalid parameters', async () => {
    expect.assertions(2);
    const error = new TypeError('Importing a module script failed.');
    const app = launch('/#/history/movie/0', { view: { web: true } });
    app.router.beforeResolve(() => {
      throw error;
    });
    await expect(app.router.isReady()).rejects.toBe(error);
    expect(app.store.retryRoute).toBe('/calendar');
  });

  it('#252 keeps a safe panel redirect through a failed login import and retry', async () => {
    expect.assertions(5);
    isAuthenticated.value = false;
    const error = new TypeError('Importing a module script failed.');
    const app = launch('/#/history/movie/42?refresh=true&state=unused', { view: { web: true } });
    const pass = app.router.beforeResolve(() => {
      throw error;
    });
    await expect(app.router.isReady()).rejects.toBe(error);
    expect(app.store.retryRoute).toBe('/login?redirect=/history/movie/42');
    pass();
    app.root.querySelector<HTMLAnchorElement>('[role="alert"] a')?.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(app.router.currentRoute.value.name).toBe('login');
    isAuthenticated.value = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(app.router.currentRoute.value.fullPath).toBe('/history/movie/42');
    expect(approve).not.toHaveBeenCalled();
  });

  it('#252 forgets a failed import when the account changes', async () => {
    expect.assertions(3);
    const app = launch('/#/calendar', { view: { web: true } });
    await settle(app);
    const error = new TypeError('Importing a module script failed.');
    app.router.addRoute({
      name: 'search',
      path: '/search',
      component: async () => {
        throw error;
      },
    });
    await expect(app.router.push('/search?search=North')).rejects.toBe(error);
    expect(app.store.retryRoute).toBe('/search?search=North');
    user.value = 'second';
    expect(app.store.retryRoute).toBeUndefined();
  });

  it('#252 keeps unrelated errors visible without suggesting a route retry', async () => {
    expect.assertions(3);
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new TypeError('Invalid component state');
    const app = launch('/#/history', { view: { web: true } });
    await settle(app);
    app.router.beforeResolve(() => {
      throw error;
    });
    await expect(app.router.push('/search')).rejects.toBe(error);
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
    expect(app.store.retryRoute).toBeUndefined();
  });

  it.each([
    { previous: 'history', path: '/calendar?day=1' },
    { previous: 'calendar', path: '/history/movie/99' },
    { previous: 'history', path: '/search/show/41/season/0/episode/3?search=C%2B%2B' },
  ])('#226 opens $path even when another tab saved $previous', async ({ previous, path }) => {
    expect.assertions(3);
    await storage.local.set(viewerKey, { name: previous });
    restorePanel.value = false;
    const view = launch(`/#${path}`);
    const restore = vi.spyOn(view.store, 'restoreLastRoute');
    await expect(settle(view)).resolves.toBe(path);
    expect(window.location.hash).toBe(`#${path}`);
    expect(restore).not.toHaveBeenCalled();
  });

  it.each([
    { launchPath: '/views/popup/index.html', view: { popup: true, web: false } },
    { launchPath: '/views/panel/index.html', view: { panel: true, web: false } },
    { launchPath: '/views/options/index.html', view: { option: true, web: false } },
  ])('keeps explicit $launchPath navigation separate from a web destination', async ({ launchPath, view }) => {
    expect.assertions(4);
    await storage.local.set(viewerKey, { name: 'history' });
    runtime.id = 'fixture';
    const app = launch(`${launchPath}#/search?search=Other`, { view });
    await expect(settle(app)).resolves.toBe('/search?search=Other');
    await expect(storage.local.get(viewerKey)).resolves.toStrictEqual({ name: 'history' });
    app.stop();
    const restarted = launch(`${launchPath}#/`, { view });
    await expect(settle(restarted)).resolves.toBe('/search?search=Other');
    expect(window.location.pathname).toBe(launchPath);
  });

  it('does not restore panel or search data for another profile or an unowned legacy slot', async () => {
    expect.assertions(4);
    await storage.local.set(RouterStorageKey.LastRoute, { name: 'search', query: { search: 'Unowned' } });
    const first = launch('/#/history/movie/42');
    await expect(settle(first)).resolves.toBe('/history/movie/42');
    first.stop();
    user.value = 'second';
    const second = launch();
    await expect(settle(second)).resolves.toBe('/calendar');
    await second.router.push('/search?search=Second');
    await vi.advanceTimersByTimeAsync(10);
    second.stop();
    user.value = 'viewer';
    const back = launch();
    await expect(settle(back)).resolves.toBe('/history/movie/42');
    back.stop();
    user.value = 'second';
    await expect(settle(launch())).resolves.toBe('/search?search=Second');
  });

  it('uses the hydrated default only on a bare launch with restoration disabled', async () => {
    expect.assertions(2);
    restoreRoute.value = false;
    defaultTab.value = 'search';
    await storage.local.set(viewerKey, { name: 'history' });
    const app = launch();
    await expect(settle(app)).resolves.toBe('/search');
    await expect(storage.local.get(viewerKey)).resolves.toStrictEqual({ name: 'history' });
  });

  it('keeps a user navigation while the startup setting is still loading', async () => {
    expect.assertions(3);
    const gate = Promise.withResolvers<boolean>();
    settings.mockReturnValueOnce(gate.promise);
    await storage.local.set(viewerKey, { name: 'history' });
    const app = launch();
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(settings).toHaveBeenCalledTimes(1);
      await app.router.push('/search?search=West');
      gate.resolve(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(app.router.currentRoute.value.fullPath).toBe('/search?search=West');
      await expect(storage.local.get(viewerKey)).resolves.toStrictEqual({ name: 'search', query: { search: 'West' } });
    } finally {
      gate.resolve(true);
    }
  });

  it('opens the default when the profile changes during restoration', async () => {
    expect.assertions(3);
    const pending = Promise.withResolvers<{ name: string; query: { search: string } }>();
    const get = vi.spyOn(storage.local, 'get').mockReturnValueOnce(pending.promise);
    const app = launch();
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(get).toHaveBeenCalledExactlyOnceWith(viewerKey);
      user.value = 'second';
      pending.resolve({ name: 'search', query: { search: 'First' } });
      await vi.advanceTimersByTimeAsync(10);
      expect(app.router.currentRoute.value.fullPath).toBe('/calendar');
      await expect(storage.local.get(routeKey('second', { baseUrl: '/' }))).resolves.toBeUndefined();
    } finally {
      pending.resolve({ name: 'search', query: { search: 'First' } });
    }
  });

  it.each(['/', '/#/', '/#/embed', '/#/embed/'])('resumes a bare embedded launch at %s', async url => {
    expect.assertions(1);
    const options = { baseName: '/embed', baseUrl: '/' };
    await storage.local.set(routeKey(user.value, options), { name: 'history' });
    await expect(settle(launch(url, options))).resolves.toBe('/embed/history');
  });

  it('checks restoration preferences again after a delayed read', async () => {
    expect.assertions(2);
    const held = Promise.withResolvers<{ name: string }>();
    const get = vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    const app = launch();
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(get).toHaveBeenCalledExactlyOnceWith(viewerKey);
      restoreRoute.value = false;
      held.resolve({ name: 'history' });
      await expect(settle(app)).resolves.toBe('/calendar');
    } finally {
      held.resolve({ name: 'history' });
    }
  });

  it('uses the default if reading preferences fails after the app is ready', async () => {
    expect.assertions(2);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    settings.mockRejectedValueOnce(new Error('unavailable'));
    await expect(settle(launch())).resolves.toBe('/calendar');
    expect(warn).toHaveBeenCalledExactlyOnceWith('Could not restore navigation preferences.');
  });

  it('resumes a bare launch displaced by a rejected user navigation', async () => {
    expect.assertions(3);
    const gate = Promise.withResolvers<boolean>();
    settings.mockReturnValueOnce(gate.promise);
    await storage.local.set(viewerKey, { name: 'history' });
    const app = launch();
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(settings).toHaveBeenCalledTimes(1);
      app.router.beforeResolve(to => to.name !== 'search');
      await app.router.push('/search?search=Other');
      gate.resolve(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(app.router.currentRoute.value.fullPath).toBe('/history');
      await expect(storage.local.get(viewerKey)).resolves.toStrictEqual({ name: 'history' });
    } finally {
      gate.resolve(true);
    }
  });

  it.each([
    {
      reason: 'profile change',
      change: () => {
        user.value = 'second';
      },
      expected: '/calendar',
    },
    {
      reason: 'session expiry',
      change: () => {
        isAuthenticated.value = false;
      },
      expected: '/login?redirect=/history',
    },
  ])('rechecks a $reason before displaying a slow initial screen', async ({ change, expected }) => {
    expect.assertions(3);
    const destination = { name: 'search', query: { search: 'North' } };
    const secondKey = routeKey('second', { baseUrl: '/' });
    await storage.local.set(secondKey, destination);
    const loading = Promise.withResolvers<void>();
    const app = launch('/#/history');
    app.router.beforeEach(async to => {
      if (to.name === 'history') await loading.promise;
    });
    try {
      await vi.advanceTimersByTimeAsync(2);
      expect(app.router.currentRoute.value.name).toBeUndefined();
      change();
      loading.resolve();
      await expect(settle(app)).resolves.toBe(expected);
      await expect(storage.local.get(secondKey)).resolves.toStrictEqual(destination);
    } finally {
      loading.resolve();
    }
  });

  it('keeps Progress available in an extension view', async () => {
    expect.assertions(1);
    runtime.id = 'fixture';
    const app = launch('/views/panel/index.html#/progress/movie/99', { view: { panel: true, web: false } });
    await expect(settle(app)).resolves.toBe('/progress/movie/99');
  });

  it.each(['/progress', '/progress/movie/99'])('opens %s on web with the app session', async path => {
    expect.assertions(1);
    await expect(settle(launch(`/#${path}`))).resolves.toBe(path);
  });

  it.each([
    { target: 'history', preference: restoreRoute, expected: '/calendar' },
    { target: 'history', preference: restorePanel, expected: '/history' },
    { target: 'history-movie', preference: restoreRoute, expected: '/calendar' },
    { target: 'history-movie', preference: restorePanel, expected: '/history' },
  ])('checks restoration again while loading $target before opening $expected', async ({ target, preference, expected }) => {
    expect.assertions(3);
    const saved = { name: 'history-movie', params: { movieId: '42' } };
    await storage.local.set(viewerKey, saved);
    const app = launch();
    const started = Promise.withResolvers<string>();
    const gate = Promise.withResolvers<void>();
    app.router.beforeEach(async to => {
      if (to.name !== target) return;
      started.resolve(to.name);
      await gate.promise;
    });
    try {
      await expect(started.promise).resolves.toBe(target);
      preference.value = false;
      gate.resolve();
      await vi.advanceTimersByTimeAsync(30);
      expect(app.router.currentRoute.value.fullPath).toBe(expected);
      await expect(storage.local.get(viewerKey)).resolves.toStrictEqual(saved);
    } finally {
      gate.resolve();
    }
  });

  it('displays the default if a guard rejects a saved route on launch', async () => {
    expect.assertions(2);
    await storage.local.set(viewerKey, { name: 'history' });
    const app = launch();
    app.router.beforeResolve(to => to.name !== 'history');
    await vi.advanceTimersByTimeAsync(20);
    expect(app.router.currentRoute.value.fullPath).toBe('/calendar');
    await expect(storage.local.get(viewerKey)).resolves.toStrictEqual({ name: 'history' });
  });

  it('keeps the previous destination on cancelled navigation', async () => {
    expect.assertions(2);
    const app = launch('/#/history');
    await settle(app);
    app.router.beforeResolve(to => to.name !== 'calendar');
    await app.router.push('/calendar');
    await vi.advanceTimersByTimeAsync(1);
    expect(app.router.currentRoute.value.fullPath).toBe('/history');
    await expect(storage.local.get(viewerKey)).resolves.toStrictEqual({ name: 'history' });
  });

  it('restores a parent for Back when a saved episode reopens', async () => {
    expect.assertions(2);
    await storage.local.set(viewerKey, {
      name: 'search-episode',
      params: { showId: '28', seasonNumber: '0', episodeNumber: '9' },
      query: { search: 'Title' },
    });
    const app = launch();
    await expect(settle(app)).resolves.toBe('/search/show/28/season/0/episode/9?search=Title');
    app.router.back();
    await vi.advanceTimersByTimeAsync(30);
    expect(app.router.currentRoute.value.fullPath).toBe('/search?search=Title');
  });

  it.each(['/search/show/28/season/0/episode/9?search=C%2B%2B', '/calendar/movie/99?day=2'])('keeps %s through an in-place sign-in', async path => {
    expect.assertions(4);
    isAuthenticated.value = false;
    const view = launch(`/#${path}`);
    await settle(view);
    expect(view.router.currentRoute.value.name).toBe('login');
    expect(view.router.currentRoute.value.query.redirect).toBe(path);
    isAuthenticated.value = true;
    await vi.advanceTimersByTimeAsync(20);
    expect(view.router.currentRoute.value.fullPath).toBe(path);
    expect(window.location.hash).toBe(`#${path}`);
  });

  it('consumes an explicit destination once across a same-tab callback', async () => {
    expect.assertions(6);
    isAuthenticated.value = false;
    const app = launch('/#/history/movie/99');
    await settle(app);
    app.root.querySelector('button')?.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(approve).toHaveBeenCalledExactlyOnceWith({ signup: false, prompt: true });
    app.stop();
    isAuthenticated.value = true;
    await storage.local.set(viewerKey, { name: 'calendar' });
    const callback = launch('/?code=example&state=example#/');
    await expect(settle(callback)).resolves.toBe('/history/movie/99');
    expect(callback.store.routeParam).toStrictEqual({ code: 'example', state: 'example' });
    expect(window.location.search).toBe('');
    callback.stop();
    const replay = launch('/?code=another#/');
    await expect(settle(replay)).resolves.toBe('/calendar');
    expect(replay.router.currentRoute.value.name).toBe('calendar');
  });

  it('keeps an explicit hash over a saved sign-in return and consumes the stale return', async () => {
    expect.assertions(2);
    const app = launch('/#/calendar');
    await settle(app);
    rememberLogin(app.router, '/history/movie/99');
    app.stop();
    const callback = launch('/?code=fixture#/search?search=Other');
    await expect(settle(callback)).resolves.toBe('/search?search=Other');
    callback.stop();
    await expect(settle(launch('/?code=another#/'))).resolves.toBe('/search?search=Other');
  });

  it.each([
    { path: '/trakt-extension/', response: 'error=access_denied&error_description=cancelled' },
    { path: '/trakt-extension/index.html', response: 'code=fixture' },
  ])('#429 preserves unrelated parameters on $path through startup, navigation and reload', async ({ path, response }) => {
    expect.assertions(7);
    const base = document.createElement('base');
    base.target = '_blank';
    document.head.append(base);
    const options = { view: { web: true, option: true }, baseUrl: '/trakt-extension/' };
    const query = '?source=test&tag=one&tag=two';
    try {
      const app = launch(`${path}${query}&${response}&state=fixture#/search?search=Example`, options);
      await expect(settle(app)).resolves.toBe('/search?search=Example');
      expect(window.location.search).toBe(query);
      expect(window.location.pathname).toBe(path);
      await app.router.push('/history');
      expect(window.location.search).toBe(query);
      const next = window.location.href;
      app.stop();
      const reopened = launch(next, options);
      await expect(settle(reopened)).resolves.toBe('/history');
      expect(window.location.search).toBe(query);
      expect(reopened.store.routeParam).toStrictEqual({ source: 'test', tag: 'two' });
    } finally {
      base.remove();
    }
  });

  it.each([
    { before: '?source=test', after: '' },
    { before: '', after: '&source=test' },
  ])('#429 remembers the PWA destination when the document query changes from "$before" to "$after"', async ({ before, after }) => {
    expect.assertions(2);
    const options = { view: { web: true, option: true }, baseUrl: '/trakt-extension/' };
    const app = launch(`/trakt-extension/${before}#/calendar`, options);
    await settle(app);
    rememberLogin(app.router, '/history/movie/99');
    app.stop();
    const callback = launch(`/trakt-extension/?code=fixture&state=state${after}#/`, options);
    await expect(settle(callback)).resolves.toBe('/history/movie/99');
    expect(resumeLogin(callback.router, true)).toBeUndefined();
  });

  it('does not process a query inside the hash as a provider response', async () => {
    expect.assertions(2);
    const app = launch('/#/search?code=part&search=Title');
    await expect(settle(app)).resolves.toBe('/search?code=part&search=Title');
    expect(app.store.routeParam).toStrictEqual({});
  });

  it.each([
    { delay: 0, url: '/?code=fixture&simkl=true#/' },
    { delay: 900001, url: '/?code=fixture#/' },
    { delay: 0, url: '/#/' },
  ])('discards an abandoned redirect after $delay ms at $url', async ({ delay, url }) => {
    expect.assertions(1);
    const app = launch('/#/calendar');
    await settle(app);
    rememberLogin(app.router, '/history/movie/99');
    app.stop();
    await vi.advanceTimersByTimeAsync(delay);
    await expect(settle(launch(url))).resolves.toBe('/calendar');
  });

  it.each(['/login', '/unknown', '/history/movie/0', '//invalid.test', 'history', 42, null, ['/search']].map(path => ({ path })))(
    'rejects invalid return path $path',
    async ({ path }) => {
      expect.assertions(1);
      const app = launch('/#/calendar');
      await settle(app);
      expect(loginDestination(app.router, path)).toBeUndefined();
    },
  );
});
