import { catalogUrl, validateMessages } from '../../scripts/catalog';

import type { I18nFunction, Locale } from '~/models/i18n.model';

import { useI18nStore } from '~/stores/i18n.store';
import { chromeI18n, useI18nTranslate } from '~/utils/browser/browser-i18n.utils';
import { readWithDeadline } from '~/utils/read-deadline';

let pending: { controller: AbortController; promise: Promise<void> } | undefined;
let stopHotReload: (() => void) | undefined;

/** Discard an unsuccessful stream before releasing the deadline or starting another request. */
async function requestCatalog(url: URL, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) await response.body?.cancel();
  return response;
}

/** Retry a transient gateway failure once within the same deadline. Respect explicit server backoff. */
async function fetchLocale(lang: string, signal: AbortSignal) {
  const url = catalogUrl(lang, import.meta.url);
  let response = await requestCatalog(url, signal);
  if ([502, 503, 504].includes(response.status) && !response.headers.has('Retry-After') && !signal.aborted) {
    response = await requestCatalog(url, signal);
  }
  if (!response.ok) throw new Error(`Locale request failed with HTTP ${response.status}`);
  const locale: unknown = await response.json();
  validateMessages(locale);
  return locale;
}

/** Missing translations can fall back to their keys. Bound the wait so a stalled body cannot block startup. */
async function loadLocale(store: ReturnType<typeof useI18nStore>, signal: AbortSignal) {
  const { lang } = store;
  try {
    const locale = await readWithDeadline(request => fetchLocale(lang, request), signal, 5000);
    /** A late action would reactivate the previous element's Pinia. */
    if (!signal.aborted) store.addLocale(locale, lang);
  } catch (error) {
    if (!signal.aborted) console.error(`Failed to fetch locale '${lang}'`, error);
  } finally {
    if (!signal.aborted) pending = undefined;
  }
}

/** Only startup owns the request. Mounting more components during an outage must not start more downloads. */
export const initLocalI18n = () => {
  if (chromeI18n || stopHotReload || pending) return pending?.promise;
  const store = useI18nStore();
  if (import.meta.env.DEV && import.meta.hot) {
    console.debug('Listening to i18n HMR changes');
    const update = (data: { lang: string; locale: Locale }[]) => {
      data?.forEach(({ lang, locale }) => store.addLocale(locale, lang, true));
    };
    import.meta.hot.on('update:i18n', update);
    stopHotReload = () => import.meta.hot?.off('update:i18n', update);
    import.meta.hot.send('fetch:i18n');
  } else if (!store.locales?.[store.lang]) {
    const controller = new AbortController();
    pending = { controller, promise: loadLocale(store, controller.signal) };
  }

  return pending?.promise;
};

/**
 * Setup i18n function to either use chrome i18n resolver or a local store (for web use).
 * @param roots modules names
 * @see chrome.i18n.getMessage
 */
export const useI18n = (...roots: string[]): I18nFunction => {
  if (!chromeI18n) {
    const store = useI18nStore();
    return (value, ...modules) => store.i18n(value, ...(modules?.length ? modules : roots));
  }

  return useI18nTranslate(...roots);
};

export const i18nTearDown = () => {
  pending?.controller.abort();
  pending = undefined;
  stopHotReload?.();
  stopHotReload = undefined;
};
