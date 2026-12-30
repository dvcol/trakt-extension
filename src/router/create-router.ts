import { getActivePinia } from 'pinia';
import { watch } from 'vue';

import { createRouter as createVueRouter, createWebHashHistory, isNavigationFailure, NavigationFailureType, START_LOCATION } from 'vue-router';

import { loginDestination, resumeLogin, routeKey } from './launch';
import { savedRoute, type SavedRoute } from './saved-route';

import type { RouteLocationNormalized, Router } from 'vue-router';
import type { DefineOption } from '~/web/define-component';

import { Route } from '~/models/router.model';
import { routes } from '~/router/routes';
import { observeSelections, selectionRoute } from '~/services/search-selection';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useSearchStore } from '~/stores/data/search.store';
import { useRouterStore } from '~/stores/router.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStore, useExtensionSettingsStoreRefs } from '~/stores/settings/extension.store';
import { missingChunk } from '~/web/load-shell';

/** An unmounted element can leave its readiness promise pending forever. */
async function waitForGate(ready: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return ready;
  if (signal.aborted) return false;
  let cancel: (() => void) | undefined;
  const removed = new Promise<boolean>(resolve => {
    cancel = () => resolve(false);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return (await Promise.race([ready, removed])) && !signal.aborted;
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

export type RouterOptions = DefineOption & { signal?: AbortSignal };
export const createRouter = ({ baseName = '', baseUrl = import.meta.env.BASE_URL, view, signal }: RouterOptions): Router => {
  const { restoreRoute, restorePanel, defaultTab } = useExtensionSettingsStoreRefs();
  const { initExtensionSettingsStore } = useExtensionSettingsStore();

  const navigation = useRouterStore();
  const { setBaseName, setBaseUrl, routeParam, restoreLastRoute, setLastRoute } = navigation;

  setBaseName(baseName);
  setBaseUrl(baseUrl);

  const _routes = routes.map(r => ({ ...r, path: `${baseName}${r.path}` }));
  // Resolve startup inside the navigation guard, before loading a screen or changing history.
  const entry = { render: () => null };
  const entryRoutes = [
    { name: 'root', path: `${baseName}/`, alias: baseName ? ['/'] : [], component: entry },
    { name: 'root-eager', path: `${baseName}/:pathMatch(.*)`, component: entry },
  ];

  /**
   * With a <base> tag, Vue Router rewrites the document URL on every navigation.
   * Use the cleaned URL for standalone pages and the configured base for embeds.
   */
  const pwaPage = view?.web && view.option;
  const extensionPage = view?.web === false && /^\/views\/(?:options|popup|panel)\/index\.html$/u.test(window.location.pathname);
  const router = createVueRouter({
    history: createWebHashHistory(pwaPage || extensionPage ? undefined : baseUrl),
    routes: [...entryRoutes, ..._routes],
  });
  signal?.addEventListener('abort', () => router.options.history.destroy(), { once: true });

  const callback = resumeLogin(router, !!routeParam?.code && !routeParam.simkl);
  const keyFor = (account: string) => routeKey(account, { view, baseUrl, baseName });
  const fallback = () => {
    const target = savedRoute({ name: defaultTab.value });
    if (target && router.hasRoute(target.name)) return target;
    return { name: Route.Calendar };
  };
  const { waitAppReady, startupFailure } = useAppStateStoreRefs();
  const { isAuthenticated, waitAuthReady, recovery, user } = useAuthSettingsStoreRefs();
  const loginRoute = (path: string) => ({ name: Route.Login, query: { redirect: loginDestination(router, path) } });
  // A foreground request can lose its session while the current route stays mounted.
  const stopRecovery = watch(recovery, reason => {
    const from = router.currentRoute.value;
    if (!reason || !from.name || from.name === Route.Login || signal?.aborted || startupFailure.value) return;
    router.replace(loginRoute(from.fullPath)).catch(() => {
      if (!signal?.aborted) console.warn('Could not show session recovery.');
    });
  });
  signal?.addEventListener('abort', stopRecovery, { once: true });
  let pendingRoot = false;
  let latest: RouteLocationNormalized | undefined;
  let restored: { root: RouteLocationNormalized; owner: string; base?: string; destination: SavedRoute } | undefined;
  let restoringPath: string | undefined;
  const owners = new WeakMap<RouteLocationNormalized, string>();

  if (view?.web) {
    // Retry only navigation. Reloading the document could interrupt an edit or replay a provider callback.
    const clearRetry = () => {
      navigation.retryRoute = undefined;
    };
    const stop = watch([user, isAuthenticated], clearRetry, { flush: 'sync' });
    const unregister = router.onError((error, to) => {
      if (!missingChunk(error)) {
        console.error(error);
        return;
      }
      if (signal?.aborted || latest !== to || owners.get(to) !== user.value) return;
      if (to.name === Route.Login) {
        const redirect = loginDestination(router, to.query.redirect);
        navigation.retryRoute = router.resolve({ name: Route.Login, query: { redirect } }).fullPath;
        return;
      }
      navigation.retryRoute = loginDestination(router, to.fullPath) ?? router.resolve(fallback()).fullPath;
    });
    signal?.addEventListener(
      'abort',
      () => {
        stop();
        unregister();
        clearRetry();
      },
      { once: true },
    );
  }

  router.beforeEach(async (to, from) => {
    navigation.retryRoute = undefined;
    latest = to;
    if (to.name === 'root' && from === START_LOCATION) pendingRoot = true;
    if (signal?.aborted) return false;
    if (!to.path.startsWith(baseName) && to.name !== 'root') return false;
    if (!(await waitForGate(waitAuthReady.value, signal))) return false;
    if (!(await waitForGate(waitAppReady.value, signal))) return false;
    if (startupFailure.value || signal?.aborted || latest !== to) return false;

    const owner = user.value;
    owners.set(to, owner);
    if (to.name === 'root-eager') return fallback();
    if (to.name === 'root') {
      if (from !== START_LOCATION) return fallback();
      if (callback) return callback;
      if (!isAuthenticated.value) return { name: Route.Login };
      try {
        await waitForGate(initExtensionSettingsStore(signal), signal);
      } catch {
        if (signal?.aborted || latest !== to || startupFailure.value) return false;
        console.warn('Could not restore navigation preferences.');
        return fallback();
      }
      if (signal?.aborted || latest !== to || startupFailure.value) return false;
      if (!restoreRoute.value || owner !== user.value || !isAuthenticated.value) return fallback();
      const saved = await restoreLastRoute(signal, keyFor(owner));
      if (signal?.aborted || latest !== to) return false;
      if (!restoreRoute.value || owner !== user.value || !isAuthenticated.value) return fallback();
      if (!saved || !router.hasRoute(saved.name)) return fallback();
      const { base } = router.resolve(saved).meta;
      restored = { root: to, owner, destination: saved };
      if (typeof base !== 'string') return saved;
      restored.base = base;
      return { name: base, query: saved.query };
    }

    if (!isAuthenticated.value && to.name !== Route.Login) {
      return loginRoute(to.fullPath);
    }
  });

  // A lazy component can take longer to load than a profile switch or session expiry.
  router.beforeResolve((to, from) => {
    if (signal?.aborted || startupFailure.value || latest !== to) return false;
    if (restored && restored.root === to.redirectedFrom && (!restoreRoute.value || restored.owner !== user.value)) {
      restored = undefined;
      return fallback();
    }
    if (owners.get(to) !== user.value) return from === START_LOCATION ? fallback() : false;
    if (to.fullPath === restoringPath && to.meta.panel) {
      if (!restoreRoute.value) return fallback();
      if (!restorePanel.value) return false;
    }
    if (!isAuthenticated.value && to.name !== Route.Login) return loginRoute(to.fullPath);
  });

  async function openAutomatic(destination: SavedRoute, replace = false) {
    restoringPath = router.resolve(destination).fullPath;
    try {
      await router.push({ ...destination, replace });
    } catch {
      if (!signal?.aborted) console.warn('Could not resume navigation.');
    } finally {
      restoringPath = undefined;
    }
  }

  const pinia = getActivePinia();
  let selectedAtLogin: string[] = [];

  router.afterEach(async (to, from, failure) => {
    if (signal?.aborted || startupFailure.value) return;
    if (failure) {
      // A rejected user choice can displace an unresolved bare launch before any page is mounted.
      if (pendingRoot && from === START_LOCATION && latest === to && isNavigationFailure(failure, NavigationFailureType.aborted)) {
        if (to.redirectedFrom?.name === 'root' && to.name !== fallback().name) {
          pendingRoot = false;
          await openAutomatic(fallback(), true);
        } else if (!to.redirectedFrom && to.name !== 'root') {
          await router.replace({ name: 'root' }).catch(() => console.warn('Could not resume navigation.'));
        }
      }
      return;
    }
    pendingRoot = false;
    const selection = to.redirectedFrom?.name === selectionRoute ? to.redirectedFrom.query.search : undefined;
    if (to.name === Route.Login && typeof selection === 'string') {
      selectedAtLogin.push(selection);
      return;
    }
    const resumeSelections = from.name === Route.Login && from.query.redirect === to.fullPath ? selectedAtLogin : [];
    selectedAtLogin = [];
    if (!isAuthenticated.value || to.name === Route.Login) return;
    const owner = owners.get(to);
    if (!owner || owner !== user.value) return;
    // A selected title belongs only to the opened view, including a sign-in completed in that same view.
    if (to.name === Route.Search && (typeof selection === 'string' || resumeSelections.length)) {
      to.meta.selectedText = true;
      const store = useSearchStore(pinia);
      resumeSelections.forEach(text => store.selectText(text));
      if (typeof selection === 'string') store.selectText(selection);
      return;
    }
    // Only completed direct choices can replace a saved destination. Filter automatic redirects as well.
    if (to.redirectedFrom) {
      const panel = restored;
      restored = undefined;
      if (panel && panel.root === to.redirectedFrom && panel.base === to.name && panel.owner === owner && restoreRoute.value && restorePanel.value) {
        await openAutomatic(panel.destination);
      }
      return;
    }
    if (to.fullPath === restoringPath) return;
    try {
      await setLastRoute(to, keyFor(owner));
    } catch {
      console.warn('Could not save the last route.');
    }
  });

  if (view && !view.web && signal) {
    // A redirect delivers the text to a completed navigation without putting it into history or the saved route.
    router.addRoute({ name: selectionRoute, path: `${baseName}/open-selection`, redirect: { name: Route.Search, query: {} } });
    observeSelections({ view, signal }, async text => {
      await router.push({ name: selectionRoute, query: { search: text }, force: true });
    }).catch(() => {
      if (!signal.aborted) console.error('Unable to receive search selections.');
    });
  }

  return router;
};
