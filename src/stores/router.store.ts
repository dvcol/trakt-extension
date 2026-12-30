import { defineStore, storeToRefs } from 'pinia';
import { ref } from 'vue';

import type { RouteLocationNormalized, RouteLocationResolved } from 'vue-router';
import type { SavedRoute } from '~/router/saved-route';

import { RouterStorageKey } from '~/models/router.model';
import { savedRoute } from '~/router/saved-route';
import { checkWebStorage, storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { equalJson } from '~/utils/json-equal';
import { readWithDeadline } from '~/utils/read-deadline';

const routeDeadline = 3000;

function readRoute(key: string, signal: AbortSignal) {
  return readWithDeadline(() => storage.local.get<unknown>(key), signal, routeDeadline);
}

const parseQuery = (location: Location) => {
  // Only the document query belongs to the provider. A hash can contain its own query.
  const url = new URL(location.href);
  const params = Object.fromEntries(url.searchParams);
  if (url.searchParams.has('code') || url.searchParams.has('error')) {
    if (url.searchParams.getAll('code').length > 1 || url.searchParams.getAll('state').length > 1) {
      delete params.code;
      delete params.state;
    }
    ['code', 'state', 'error', 'error_description', 'error_uri', 'simkl'].forEach(key => url.searchParams.delete(key));
    window.history.replaceState(window.history.state, document.title, url);
  }
  return params;
};

export const useRouterStore = defineStore('router', () => {
  const routeParam = ref<Record<string, string> | undefined>(parseQuery(window.location));
  const initialLocation = ref({ ...window.location });
  const lastRoute = ref<SavedRoute>();
  const retryRoute = ref<string>();

  const setRouteParam = (params?: Record<string, string>) => {
    routeParam.value = params;
  };

  // A completed navigation is durable even if the originating view closes while its save is queued.
  const setLastRoute = async (location: RouteLocationNormalized | RouteLocationResolved, key: string = RouterStorageKey.LastRoute) => {
    const next = savedRoute(location);
    if (!next) return;
    await withStorageLock(key, async () => {
      // Comparing avoids redundant writes. A failed comparison must not discard an explicit destination.
      const current = await readRoute(key, new AbortController().signal).catch(() => {
        checkWebStorage();
        return undefined;
      });
      if (!equalJson(current, next)) await storage.local.set(key, next);
      lastRoute.value = next;
    });
  };

  const restoreLastRoute = async (signal = new AbortController().signal, key: string = RouterStorageKey.LastRoute) => {
    try {
      return await readWithDeadline(
        request =>
          withStorageLock(
            key,
            async () => {
              const route = savedRoute(await readRoute(key, request));
              if (request.aborted) return;
              lastRoute.value = route;
              return route;
            },
            request,
          ),
        signal,
        routeDeadline,
      );
    } catch {
      if (!signal.aborted) console.warn('Could not read the last route.');
    }
  };

  const baseName = ref('');
  const setBaseName = (name: string) => {
    baseName.value = name;
  };

  const baseUrl = ref('');
  const setBaseUrl = (url: string) => {
    baseUrl.value = url;
  };

  return {
    baseName,
    setBaseName,
    baseUrl,
    setBaseUrl,
    initialLocation,
    retryRoute,
    routeParam,
    setRouteParam,
    lastRoute,
    setLastRoute,
    restoreLastRoute,
  };
});

export const useRouterStoreRefs: () => ReturnType<typeof storeToRefs<ReturnType<typeof useRouterStore>>> = () => storeToRefs(useRouterStore());
