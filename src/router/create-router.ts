import { chromeRuntimeId } from '@dvcol/web-extension-utils/chrome/runtime';
import { watch } from 'vue';

import { createRouter as createVueRouter, createWebHashHistory, START_LOCATION } from 'vue-router';

import type { RouteLocationRaw, Router } from 'vue-router';
import type { DefineOption } from '~/web/define-component';

import { Route } from '~/models/router.model';
import { routes } from '~/router/routes';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useRouterStore } from '~/stores/router.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStore, useExtensionSettingsStoreRefs } from '~/stores/settings/extension.store';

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

  const { setBaseName, setBaseUrl } = useRouterStore();

  setBaseName(baseName);
  setBaseUrl(baseUrl);

  const _routes = routes.map(r => ({ ...r, path: `${baseName}${r.path}` }));
  const _redirects = [
    {
      name: 'root',
      path: `${baseName}/`,
      redirect: { name: defaultTab.value },
    },
    {
      name: 'root-eager',
      path: `${baseName}/:pathMatch(.*)`,
      redirect: { name: defaultTab.value },
    },
  ];

  // Each manifest entry has its own HTML file. Let hash history read the current document after callback cleanup.
  const extensionPage = view?.web === false && /^\/views\/(?:options|popup|panel)\/index\.html$/u.test(window.location.pathname);
  const router = createVueRouter({
    history: createWebHashHistory(extensionPage ? undefined : baseUrl),
    routes: [..._redirects, ..._routes],
  });
  signal?.addEventListener('abort', () => router.options.history.destroy(), { once: true });

  watch(defaultTab, _default => {
    _redirects.forEach(r => {
      router.removeRoute(r.name);
      router.addRoute({
        ...r,
        redirect: { name: _default },
      });
    });
  });

  const { waitAppReady, startupFailure } = useAppStateStoreRefs();
  const { isAuthenticated, waitAuthReady, recovery } = useAuthSettingsStoreRefs();
  // A foreground request can lose its session while the current route stays mounted.
  const stopRecovery = watch(recovery, reason => {
    const from = router.currentRoute.value;
    if (!reason || !from.name || from.name === Route.Login || signal?.aborted || startupFailure.value) return;
    router.replace({ name: Route.Login, query: { redirect: from.fullPath } }).catch(() => {
      if (!signal?.aborted) console.warn('Could not show session recovery.');
    });
  });
  signal?.addEventListener('abort', stopRecovery, { once: true });
  router.beforeResolve(async to => {
    if (signal?.aborted) return false;
    if (!chromeRuntimeId && to.name === Route.Progress) return defaultTab.value;

    if (!to.path.startsWith(baseName)) return;

    if (!(await waitForGate(waitAuthReady.value, signal))) return false;
    if (!(await waitForGate(waitAppReady.value, signal))) return false;

    if (startupFailure.value) return false;

    if (!isAuthenticated.value && to.name !== Route.Login) {
      // redirect the user to the login page
      return { name: Route.Login, query: { redirect: to.name?.toString() } };
    }
  });

  const { restoreLastRoute, setLastRoute } = useRouterStore();

  // Restoring a panel also opens its parent for Back. Neither step is a new choice.
  let restoringPath: string | undefined;
  async function restoreDestination(destination: RouteLocationRaw) {
    restoringPath = router.resolve(destination).fullPath;
    try {
      return await router.push(destination);
    } finally {
      restoringPath = undefined;
    }
  }

  router.afterEach(async (to, from, failure) => {
    if (signal?.aborted || startupFailure.value || failure) return;
    if (to.fullPath === restoringPath || (from === START_LOCATION && to.redirectedFrom)) return;
    try {
      await setLastRoute(to);
    } catch {
      console.warn('Could not save the last route.');
    }
  });

  const restoreNavigation = async () => {
    const saved = await restoreLastRoute(signal);
    if (signal?.aborted) return;
    await initExtensionSettingsStore(signal);
    if (signal?.aborted) return;
    if (!saved || !restoreRoute.value || !router.hasRoute(saved.name)) {
      await restoreDestination({ name: defaultTab.value });
    } else {
      const { base } = router.resolve(saved).meta;
      if (typeof base === 'string') {
        await restoreDestination({ name: base, query: saved.query });
        if (signal?.aborted || !restorePanel.value) return;
      }
      await restoreDestination(saved);
    }
  };
  restoreNavigation().catch(() => {
    if (!signal?.aborted) console.warn('Could not restore the last route.');
  });

  return router;
};
