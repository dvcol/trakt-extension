import type { I18nFunction, Locale, Locales } from '~/models/i18n.model';

import { useI18nStore } from '~/stores/i18n.store';
import { useRouterStore } from '~/stores/router.store';
import { chromeI18n, useI18nTranslate } from '~/utils/browser/browser-i18n.utils';

let promise: Promise<Locales | void> | undefined;
let stopHotReload: (() => void) | undefined;
export const initLocalI18n = () => {
  const store = useI18nStore();
  const router = useRouterStore();
  if (stopHotReload || promise) return { store, router, promise };
  if (import.meta.hot) {
    console.debug('Listening to i18n HMR changes');
    const update = (data: { lang: string; locale: Locale }[]) => {
      data?.forEach(({ lang, locale }) => store.addLocale(locale, lang, true));
    };
    import.meta.hot.on('update:i18n', update);
    stopHotReload = () => import.meta.hot?.off('update:i18n', update);
    import.meta.hot.send('fetch:i18n');
  } else if (!store.locales?.[store.lang]) {
    const path = `${router.baseUrl ?? './'}_locales/${store.lang}/messages.json`;
    const loading: Promise<Locales | void> = fetch(new URL(path, new URL(import.meta.url).origin))
      .then(r => r.json())
      .then((locale: Locale) => {
        /** A late action would reactivate the previous element's Pinia. */
        if (promise === loading) return store.addLocale(locale);
      })
      .catch(err => console.error(`Failed to fetch locale '${store.lang}'`, err));
    promise = loading;
  }

  return { store, router, promise };
};

/**
 * Setup i18n function to either use chrome i18n resolver or a local store (for web use).
 * @param roots modules names
 * @see chrome.i18n.getMessage
 */
export const useI18n = (...roots: string[]): I18nFunction => {
  if (!chromeI18n) {
    const { store } = initLocalI18n();
    return (value, ...modules) => store.i18n(value, ...(modules?.length ? modules : roots));
  }

  return useI18nTranslate(...roots);
};

export const i18nTearDown = () => {
  promise = undefined;
  stopHotReload?.();
  stopHotReload = undefined;
};
