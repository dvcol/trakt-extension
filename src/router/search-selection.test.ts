import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, effectScope, ref } from 'vue';

import { routeKey } from './launch';

import type { Tab } from '@dvcol/web-extension-utils/chrome/models';

import { ContextMenusHooks } from '~/models/context/context-menu-hooks.model';
import { ContextMenuId } from '~/models/context/context-menu.model';
import { Logger } from '~/services/logger.service';
import { RouterService } from '~/services/router.service';
import { useSearchStore } from '~/stores/data/search.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { opener, panel, tab, search, session, listeners, entries } = vi.hoisted(() => {
  const watchers = new Set<(changes: Record<string, chrome.storage.StorageChange>) => void>();
  const values = new Map<string, unknown>();
  const area = {
    get: vi.fn(async (key: string) => ({ [key]: values.get(key) })),
    set: vi.fn(async (update: Record<string, unknown>) => {
      Object.entries(update).forEach(([key, newValue]) => {
        values.set(key, newValue);
        watchers.forEach(listener => listener({ [key]: { newValue } }));
      });
    }),
    remove: vi.fn(async (key: string) => {
      values.delete(key);
    }),
    onChanged: { addListener: watchers.add.bind(watchers), removeListener: watchers.delete.bind(watchers) },
  };
  return {
    opener: { popup: vi.fn(), enabled: true },
    panel: vi.fn(),
    tab: vi.fn(),
    search: vi.fn(),
    session: area,
    listeners: watchers,
    entries: values,
  };
});
vi.mock('@dvcol/web-extension-utils/chrome/storage', async importOriginal => ({
  ...(await importOriginal<typeof import('@dvcol/web-extension-utils/chrome/storage')>()),
  sessionStorage: session,
}));
vi.mock('@dvcol/web-extension-utils/chrome/action', () => ({
  get openPopup() {
    return opener.enabled ? opener.popup : undefined;
  },
}));
vi.mock('@dvcol/web-extension-utils/chrome/side-panel', () => ({ openPanel: panel }));
vi.mock('@dvcol/web-extension-utils/chrome/tabs', () => ({ createTab: tab }));
vi.mock('@dvcol/web-extension-utils/chrome/runtime', () => ({
  get runtime() {
    return globalThis.chrome?.runtime;
  },
  get chromeRuntimeId() {
    return globalThis.chrome?.runtime?.id;
  },
}));
vi.mock('~/router/routes', () => ({ routes: ['calendar', 'history', 'search', 'login'].map(name => ({ name, path: `/${name}`, component: {} })) }));
const restoreRoute = ref(true);
const authenticated = ref(true);
let context: number;
const contexts = vi.fn(async () => [{ contextId: String(context) }]);
const waitAppReady = ref(Promise.resolve(true));
vi.mock('~/stores/app-state.store', () => ({ useAppStateStoreRefs: () => ({ waitAppReady, startupFailure: ref(undefined) }) }));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({
    user: ref('viewer'),
    isAuthenticated: authenticated,
    recovery: ref(undefined),
    waitAuthReady: ref(Promise.resolve(true)),
  }),
}));
vi.mock('~/stores/settings/extension.store', () => ({
  useExtensionSettingsStoreRefs: () => ({ restoreRoute, restorePanel: ref(true), defaultTab: ref('calendar') }),
  useExtensionSettingsStore: () => ({ initExtensionSettingsStore: async () => true }),
}));
vi.mock('~/services/trakt.service', () => ({ TraktService: { search } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));

type Surface = 'popup' | 'panel' | 'option';
const previous = { name: 'history' };
const title = 'Arrival / 100% + 夜';
const stored = { value: 'Today', date: Date.now() };
const stops = new Set<() => void>();

function open(surface: Surface, selectionText = title, windowId = 0) {
  const menuItemId = surface === 'panel' ? ContextMenuId.OpenInSideTraktPanel : ContextMenuId.OpenInSideTrakt;
  return ContextMenusHooks[menuItemId]({ selectionText, menuItemId, editable: false, pageUrl: 'https://example.test/' }, { windowId } as Tab);
}

/** Mount the same router singleton and abort its client subscriptions on element teardown. */
async function start(surface: Surface | 'web', hold = false) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const scope = effectScope();
  const startup = new AbortController();
  const view = surface === 'web' ? { web: true } : { [surface]: true, web: false };
  const options = { view, baseUrl: '/', signal: startup.signal };
  const key = routeKey('viewer', options);
  await storage.local.set(key, previous);
  const app = createApp(() => null);
  const container = document.createElement('div');
  app.use(pinia);
  const gate = Promise.withResolvers<boolean>();
  waitAppReady.value = gate.promise;
  const router = scope.run(() => RouterService.init(options));
  if (!router) throw new Error('Router scope stopped during setup');
  const store = useSearchStore();
  const stop = () => {
    if (!stops.delete(stop)) return;
    context += 1;
    // The element aborts its subscriptions before destroyServices clears the router singleton.
    startup.abort();
    RouterService.destroy();
    app.unmount();
    scope.stop();
    disposePinia(pinia);
    window.history.replaceState(null, '', '/#/');
  };
  stops.add(stop);
  app.use(router);
  app.mount(container);
  async function ready() {
    await store.initSearchStore(startup.signal);
    gate.resolve(true);
    await vi.advanceTimersByTimeAsync(10);
  }
  await vi.advanceTimersByTimeAsync(2);
  if (!hold) await ready();
  return { store, router, options, key, stop, ready };
}

describe('chrome selection delivery', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    context = 1;
    authenticated.value = true;
    vi.stubGlobal('chrome', {
      runtime: { id: 'fixture', getContexts: contexts, getURL: (path: string) => `chrome-extension://test/${path}` },
      windows: { getCurrent: async () => ({ id: 0 }) },
      tabs: { getCurrent: async () => ({ id: 23 }) },
    });
    opener.enabled = true;
    tab.mockResolvedValue({ id: 23 });
    search.mockResolvedValue({ data: [] });
    restoreRoute.value = true;
    await storage.local.set('data.search.last', stored);
  });
  afterEach(() => {
    stops.forEach(stop => stop());
    listeners.clear();
    entries.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    contexts.mockReset();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('#247 navigates and remounts on the web without a Chrome subscription', async () => {
    expect.assertions(7);
    vi.stubGlobal('chrome', undefined);
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const subscribe = vi.spyOn(session.onChanged, 'addListener');
    const first = await start('web');
    await first.router.push('/calendar');
    expect(window.location.hash).toBe('#/calendar');
    first.stop();
    const next = await start('web');
    await next.router.push('/search');
    expect(window.location.hash).toBe('#/search');
    expect(next.router).not.toBe(first.router);
    expect(subscribe).not.toHaveBeenCalled();
    expect(contexts).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it.each(['popup', 'panel'] as const)('#247 keeps one active subscription across repeated %s setup and disposal', async surface => {
    expect.assertions(7);
    const first = await start(surface);
    expect(RouterService.init(first.options)).toBe(first.router);
    expect(listeners.size).toBe(1);
    first.stop();
    RouterService.destroy();
    expect(listeners.size).toBe(0);
    const next = await start(surface);
    expect(listeners.size).toBe(1);
    const push = vi.spyOn(next.router, 'push');
    await open(surface);
    await vi.advanceTimersByTimeAsync(10);
    expect(push).toHaveBeenCalledTimes(1);
    expect(next.store.search).toBe(title);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('#247 reports a failed Chrome subscription and keeps hash navigation working', async () => {
    expect.assertions(3);
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(session.onChanged, 'addListener').mockImplementationOnce(() => {
      throw new Error('Subscription failed');
    });
    const panelView = await start('panel');
    await panelView.router.push('/calendar');
    expect(window.location.hash).toBe('#/calendar');
    expect(report).toHaveBeenCalledExactlyOnceWith('Unable to receive search selections.');
    expect(listeners.size).toBe(0);
  });

  describe.each(['popup', 'panel', 'option'] as const)('%s', surface => {
    it.each([true, false])('#228 delivers a cold launch once through hydration with restoration %s', async restore => {
      expect.assertions(9);
      restoreRoute.value = restore;
      opener.enabled = surface !== 'option';
      const opening = open(surface);
      const calls = { popup: opener.popup, panel, option: tab };
      const options = surface === 'option' ? { url: 'chrome-extension://test/views/options/index.html', windowId: 0 } : { windowId: 0 };
      expect(calls[surface]).toHaveBeenCalledExactlyOnceWith(options);
      await opening;
      const first = await start(surface, true);
      expect(search).not.toHaveBeenCalled();
      expect(entries.size).toBe(0);
      await first.ready();
      expect({ route: first.router.currentRoute.value.fullPath, input: first.store.search, recents: [...first.store.history] }).toStrictEqual({
        route: '/search',
        input: title,
        recents: [title],
      });
      expect(search).toHaveBeenCalledTimes(1);
      await expect(storage.local.get(first.key)).resolves.toStrictEqual(previous);
      await expect(storage.local.get('data.search.last')).resolves.toStrictEqual(stored);
      first.stop();
      expect(listeners.size).toBe(0);
      const next = await start(surface);
      expect({ route: next.router.currentRoute.value.name, input: next.store.search }).toStrictEqual({
        route: restore ? 'history' : 'calendar',
        input: 'Today',
      });
    });
  });
  it('#228 routes two identical menu clicks independently in the already open panel', async () => {
    expect.assertions(5);
    const current = await start('panel');
    await open('popup', 'Wrong view');
    await open('panel', 'Wrong window', 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(current.store.search).toBe('Today');
    await open('panel');
    await vi.advanceTimersByTimeAsync(10);
    await open('panel');
    await vi.advanceTimersByTimeAsync(10);
    expect(current.router.currentRoute.value.fullPath).toBe('/search');
    expect(search).toHaveBeenCalledTimes(2);
    expect([...current.store.history]).toStrictEqual([title]);
    expect(current.store.search).toBe(title);
  });
  it('#228 discards an abandoned selection', async () => {
    expect.assertions(3);
    await open('popup');
    await vi.advanceTimersByTimeAsync(60000);
    const current = await start('popup');
    expect(current.router.currentRoute.value.name).toBe('history');
    expect(entries.size).toBe(0);
    expect(search).not.toHaveBeenCalled();
  });
  it('#228 surfaces browser and session failures without replacing the saved destination', async () => {
    expect.assertions(4);
    panel.mockRejectedValueOnce(new Error('panel unavailable'));
    await expect(open('panel')).rejects.toThrow('panel unavailable');
    expect(session.set).not.toHaveBeenCalled();
    session.set.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(open('popup')).rejects.toThrow('storage unavailable');
    expect(entries.size).toBe(0);
  });
  it('#228 consumes clicks queued before the view starts in their original order', async () => {
    expect.assertions(3);
    await Promise.all([open('popup', 'First'), open('popup', 'Second')]);
    const current = await start('popup');
    expect(current.store.search).toBe('Second');
    expect([...current.store.history]).toStrictEqual(['Second', 'First']);
    expect(search.mock.calls.map(([request]) => request.query)).toStrictEqual(['First', 'Second']);
  });

  it.each(['popup', 'panel'] as const)('#228 rejects a late delivery after the %s was closed and immediately reopened', async surface => {
    expect.assertions(4);
    const target = await start(surface);
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const set = session.set.getMockImplementation()!;
    session.set.mockImplementationOnce(async data => {
      entered.resolve();
      await held.promise;
      await set(data);
    });
    const opening = open(surface);
    await entered.promise;
    target.stop();
    held.resolve();
    await opening;
    await vi.advanceTimersByTimeAsync(500);
    const next = await start(surface);
    expect(next.router.currentRoute.value.fullPath).toBe('/history');
    expect(next.store.search).toBe('Today');
    expect(entries.size).toBe(0);
    expect(search).not.toHaveBeenCalled();
  });

  it.each(['popup', 'panel'] as const)('#228 preserves click order when %s responses finish in reverse', async surface => {
    expect.assertions(3);
    const target = await start(surface);
    const held = Promise.withResolvers<void>();
    const call = surface === 'popup' ? opener.popup : panel;
    call.mockReturnValueOnce(held.promise);
    const first = open(surface, 'First');
    const second = open(surface, 'Second');
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10);
    held.resolve();
    await Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(10);
    expect(target.store.search).toBe('Second');
    expect(search.mock.calls.map(([request]) => request.query)).toStrictEqual(['First', 'Second']);
  });

  it('#228 resumes the selection after sign-in in the same document', async () => {
    expect.assertions(5);
    authenticated.value = false;
    await open('panel');
    const { store, router, key } = await start('panel');
    expect(router.currentRoute.value.name).toBe('login');
    const { redirect } = router.currentRoute.value.query;
    authenticated.value = true;
    await router.replace(String(redirect));
    await vi.advanceTimersByTimeAsync(10);
    expect(store.search).toBe(title);
    expect(search).toHaveBeenCalledTimes(1);
    await expect(storage.local.get(key)).resolves.toStrictEqual(previous);
    await expect(storage.local.get('data.search.last')).resolves.toStrictEqual(stored);
  });

  it('#228 continues with the next selection if a navigation fails', async () => {
    expect.assertions(3);
    const current = await start('popup');
    let fail = true;
    current.router.beforeResolve(to => {
      if (fail && to.name === 'search') {
        fail = false;
        throw new Error('one missed render');
      }
    });
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await Promise.all([open('popup', 'First'), open('popup', 'Second')]);
    await vi.advanceTimersByTimeAsync(10);
    expect(current.store.search).toBe('Second');
    expect(search).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('Failed to open the selected text.');
  });

  it('#228 claims a second click while waiting for the first route to hydrate', async () => {
    expect.assertions(4);
    const current = await start('panel', true);
    await open('panel', 'First');
    await vi.advanceTimersByTimeAsync(10);
    await open('panel', 'Second');
    await vi.advanceTimersByTimeAsync(65000);
    expect(search).not.toHaveBeenCalled();
    expect(entries.size).toBe(0);
    await current.ready();
    expect(current.store.search).toBe('Second');
    expect(search.mock.calls.map(([request]) => request.query)).toStrictEqual(['First', 'Second']);
  });
  describe('windowless Chrome contexts', () => {
    const held = new Map<string, string>();
    const tabContext = vi.fn(async (): Promise<{ id: number } | undefined> => undefined);

    beforeEach(() => {
      contexts.mockResolvedValue([]);
      vi.stubGlobal('chrome', { ...chrome, tabs: { getCurrent: tabContext } });
      vi.stubGlobal('navigator', {
        locks: {
          async request(name: string, _options: object, callback: () => Promise<unknown>) {
            held.set(name, String(context));
            try {
              return await callback();
            } finally {
              held.delete(name);
            }
          },
          query: async () => ({ held: Array.from(held, ([name, clientId]) => ({ name, clientId })) }),
        },
      });
    });

    afterEach(() => {
      held.clear();
    });

    it.each(['popup', 'panel'] as const)('#480 binds cold and warm %s selections to the owning window', async surface => {
      expect.assertions(6);
      const other = `search.selection.${surface}.7.view`;
      held.set(other, 'another-window');
      const opening = Promise.allSettled([open(surface, 'First')]);
      const target = await start(surface);
      await vi.advanceTimersByTimeAsync(5100);
      expect((await opening)[0].status).toBe('fulfilled');
      await open(surface, 'Second');
      await vi.advanceTimersByTimeAsync(10);
      expect(target.store.search).toBe('Second');
      expect(search.mock.calls.map(([request]) => request.query)).toStrictEqual(['First', 'Second']);
      expect(entries.size).toBe(0);
      target.stop();
      await vi.advanceTimersByTimeAsync(1);
      expect([...held.keys()]).toStrictEqual([other]);
      expect(listeners.size).toBe(0);
    });

    it('#480 discards a late selection after a side panel closes and reopens in the same window', async () => {
      expect.assertions(4);
      const original = await start('panel');
      const pending = Promise.withResolvers<void>();
      panel.mockReturnValueOnce(pending.promise);
      const opening = Promise.allSettled([open('panel')]);
      await vi.advanceTimersByTimeAsync(1);
      original.stop();
      await vi.advanceTimersByTimeAsync(1);
      const replacement = await start('panel');
      pending.resolve();
      await vi.advanceTimersByTimeAsync(5100);
      expect((await opening)[0].status).toBe('fulfilled');
      expect(replacement.store.search).toBe('Today');
      expect(search).not.toHaveBeenCalled();
      expect(entries.size).toBe(0);
    });

    it('#480 drops the click if the original panel disappears during registration', async () => {
      expect.assertions(3);
      const pendingTab = Promise.withResolvers<undefined>();
      tabContext.mockReturnValueOnce(pendingTab.promise);
      contexts.mockImplementation(async () => [{ contextId: String(context), windowId: -1 }]);
      const first = await start('panel');
      const opened = open('panel');
      await vi.advanceTimersByTimeAsync(1);
      first.stop();
      pendingTab.resolve(undefined);
      const next = await start('panel');
      await vi.advanceTimersByTimeAsync(55);
      await opened;
      expect(next.store.search).toBe('Today');
      expect(search).not.toHaveBeenCalled();
      expect(entries.size).toBe(0);
    });

    it('#480 keeps the panel available for a later click after a failed announcement', async () => {
      expect.assertions(4);
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      session.set.mockRejectedValueOnce(new Error('Session write failed'));
      const current = await start('panel');
      const opened = Promise.allSettled([open('panel')]);
      await vi.advanceTimersByTimeAsync(5100);
      expect((await opened)[0].status).toBe('fulfilled');
      expect(report).toHaveBeenCalledExactlyOnceWith('Failed to announce the search destination.');
      expect(current.store.search).toBe(title);
      expect(search).toHaveBeenCalledTimes(1);
    });

    it('#480 ignores the popup HTML opened in an ordinary tab', async () => {
      expect.assertions(2);
      tabContext.mockResolvedValueOnce({ id: 5 });
      await start('popup');
      expect(held.size).toBe(0);
      expect(listeners.size).toBe(0);
    });
  });

  it('#228 waits for Chrome to attach a new side panel and uses the active context', async () => {
    expect.assertions(3);
    contexts.mockResolvedValueOnce([]);
    const launch = open('panel');
    await vi.advanceTimersByTimeAsync(60);
    await launch;
    const target = await start('panel');
    expect(contexts).toHaveBeenCalledWith({ windowIds: [0], contextTypes: ['SIDE_PANEL'] });
    expect(target.store.search).toBe(title);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('#228 bounds a stalled open and continues with a later click', async () => {
    expect.assertions(3);
    const target = await start('popup');
    opener.popup.mockReturnValueOnce(Promise.withResolvers<void>().promise);
    const openings = Promise.allSettled([open('popup', 'First'), open('popup', 'Second')]);
    await vi.advanceTimersByTimeAsync(5100);
    const [first] = await openings;
    expect(first).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(target.store.search).toBe('Second');
    expect(search).toHaveBeenCalledTimes(1);
  });
  it.each(['popup', 'panel'] as const)('#228 cannot retarget a replacement %s during a late opener acknowledgement', async surface => {
    expect.assertions(4);
    const original = await start(surface);
    const held = Promise.withResolvers<void>();
    const call = surface === 'popup' ? opener.popup : panel;
    call.mockReturnValueOnce(held.promise);
    const opening = open(surface);
    await vi.advanceTimersByTimeAsync(5);
    original.stop();
    await vi.advanceTimersByTimeAsync(250);
    const replacement = await start(surface);
    held.resolve();
    await opening;
    await vi.advanceTimersByTimeAsync(10);
    expect(replacement.router.currentRoute.value.name).toBe('history');
    expect(replacement.store.search).toBe('Today');
    expect(entries.size).toBe(0);
    expect(search).not.toHaveBeenCalled();
  });
  describe.each(['popup', 'panel'] as const)('cold %s', surface => {
    it.each([0, 1250])('#228 waits for the document when Chrome acknowledges the click after %i ms', async delay => {
      expect.assertions(3);
      let attached = false;
      contexts.mockImplementation(async () => (attached ? [{ contextId: String(context) }] : []));
      const held = Promise.withResolvers<void>();
      const call = surface === 'popup' ? opener.popup : panel;
      call.mockReturnValueOnce(held.promise);
      const opening = Promise.allSettled([open(surface)]);
      await vi.advanceTimersByTimeAsync(delay);
      held.resolve();
      await vi.advanceTimersByTimeAsync(1250 - delay);
      attached = true;
      await vi.advanceTimersByTimeAsync(100);
      const [result] = await opening;
      expect(result.status).toBe('fulfilled');
      const target = await start(surface);
      expect(target.store.search).toBe(title);
      expect(search).toHaveBeenCalledTimes(1);
    });
  });
  it.each(['popup', 'panel'] as const)(
    '#228 cannot reuse a cold %s selection when the first document closes before acknowledgement',
    async surface => {
      expect.assertions(3);
      const held = Promise.withResolvers<void>();
      const call = surface === 'popup' ? opener.popup : panel;
      call.mockReturnValueOnce(held.promise);
      let attached = false;
      contexts.mockImplementation(async () => (attached ? [{ contextId: String(context) }] : []));
      const opening = open(surface);
      await vi.advanceTimersByTimeAsync(60);
      attached = true;
      const original = await start(surface);
      await vi.advanceTimersByTimeAsync(180);
      original.stop();
      attached = false;
      await vi.advanceTimersByTimeAsync(150);
      attached = true;
      const replacement = await start(surface);
      held.resolve();
      await opening;
      await vi.advanceTimersByTimeAsync(100);
      expect(replacement.router.currentRoute.value.name).toBe('history');
      expect(replacement.store.search).toBe('Today');
      expect(search).not.toHaveBeenCalled();
    },
  );
  it.each(['popup', 'panel'] as const)('#228 honors the first %s registration even if a slow browser lookup misses it', async surface => {
    expect.assertions(4);
    const held = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<{ contextId: string }[]>();
    const call = surface === 'popup' ? opener.popup : panel;
    call.mockReturnValueOnce(held.promise);
    contexts.mockReturnValueOnce(lookup.promise);
    const opening = open(surface);
    await vi.advanceTimersByTimeAsync(60);
    const original = await start(surface);
    await vi.advanceTimersByTimeAsync(180);
    original.stop();
    await vi.advanceTimersByTimeAsync(150);
    const replacement = await start(surface);
    held.resolve();
    await vi.advanceTimersByTimeAsync(100);
    lookup.resolve([]);
    await vi.advanceTimersByTimeAsync(100);
    await opening;
    expect(replacement.router.currentRoute.value.name).toBe('history');
    expect(replacement.store.search).toBe('Today');
    expect(entries.size).toBe(0);
    expect(search).not.toHaveBeenCalled();
  });
  it.each(['popup', 'panel'] as const)('#228 prefers a delayed snapshot of a mounted %s to its replacement registration', async surface => {
    expect.assertions(3);
    const original = await start(surface);
    const originalId = String(context);
    const lookup = Promise.withResolvers<{ contextId: string }[]>();
    contexts.mockReturnValueOnce(lookup.promise);
    const opening = open(surface);
    await vi.advanceTimersByTimeAsync(60);
    original.stop();
    await vi.advanceTimersByTimeAsync(150);
    const replacement = await start(surface);
    lookup.resolve([{ contextId: originalId }]);
    await opening;
    await vi.advanceTimersByTimeAsync(100);
    expect(replacement.router.currentRoute.value.name).toBe('history');
    expect(replacement.store.search).toBe('Today');
    expect(search).not.toHaveBeenCalled();
  });
});
