import { LoggerColor } from '@dvcol/common-utils/common/logger';
import { getActivePinia, setActivePinia } from 'pinia';

import type { MessagePayload } from '~/models/message/message-type.model';

import type { StartupFailure } from '~/stores/app-state.store';
import type { DefineOption } from '~/web/define-component';

import { MessageType } from '~/models/message/message-type.model';

import { ErrorService } from '~/services/error.service';
import { LoadingBarService } from '~/services/loading-bar.service';
import { Logger } from '~/services/logger.service';
import { NavbarService } from '~/services/navbar.service';
import { NotificationService } from '~/services/notification.service';
import { RouterService } from '~/services/router.service';
import { TraktService } from '~/services/trakt.service';

import { useAppStateStore } from '~/stores/app-state.store';
import { useActivityStore } from '~/stores/data/activity.store';
import { useCalendarStore } from '~/stores/data/calendar.store';
import { useHistoryStore } from '~/stores/data/history.store';
import { useImageStore } from '~/stores/data/image.store';
import { useListStore } from '~/stores/data/list.store';
import { useListsStore } from '~/stores/data/lists.store';
import { useMovieStore } from '~/stores/data/movie.store';
import { useReleasesStore } from '~/stores/data/releases.store';
import { useSearchStore } from '~/stores/data/search.store';
import { useShowStore } from '~/stores/data/show.store';
import { useSimklStore } from '~/stores/data/simkl.store';
import { useWatchingStore } from '~/stores/data/watching.store';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useBadgeStore } from '~/stores/settings/badge.store';
import { useContextMenuStore } from '~/stores/settings/context-menu.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useLinksStore } from '~/stores/settings/links.store';
import { useLogStore } from '~/stores/settings/log.store';
import { useUserSettingsStore } from '~/stores/settings/user.store';
import { checkWebStorage, storage } from '~/utils/browser/browser-storage.utils';
import { i18nTearDown, initLocalI18n } from '~/utils/i18n.utils';

const onVersionUpdate = async (signal?: AbortSignal) => {
  const versionUpdate = await storage.local.get<MessagePayload<typeof MessageType.VersionUpdate>>(MessageType.VersionUpdate);
  if (signal?.aborted || !versionUpdate) return;

  NotificationService.release(versionUpdate);
  await storage.local.remove(MessageType.VersionUpdate);
};

const STARTUP_TIMEOUT = 45000;

/** Pinia actions activate their own store. Keep the current view active when calling an earlier view's action. */
function keepActiveView<T>(action: () => T) {
  const active = getActivePinia();
  try {
    return action();
  } finally {
    setActivePinia(active);
  }
}

/** A replacement element can own the active Pinia after any await. */
const restoreSettings = async (signal: AbortSignal, auth: ReturnType<typeof useAuthSettingsStore>) => {
  checkWebStorage();
  await useLogStore().initLogStore(signal);
  if (signal.aborted) return;

  await keepActiveView(() => auth.initAuthStore(signal));
  if (signal.aborted) return;
  if (auth !== useAuthSettingsStore()) throw new Error('The active view changed during startup');
  await useUserSettingsStore().initUserStore(signal);
  if (signal.aborted) return;

  await Promise.all([
    // init custom links
    useLinksStore().initLinksStore(),
    // init extension settings
    useExtensionSettingsStore().initExtensionSettingsStore(signal),
  ]);
};

const startServices = async (options: DefineOption['view'], signal: AbortSignal) => {
  await initLocalI18n().promise;
  if (signal.aborted) return;

  await useActivityStore().initActivityStore(signal);
  if (signal.aborted) return;

  useImageStore()
    .initImageStore(undefined, signal)
    .catch(() => Logger.warn('Unable to initialize posters'));

  await Promise.all([
    useListsStore().initListsStore(signal),
    useListStore().initListStore(signal),
    useCalendarStore().initCalendarStore(),
    useReleasesStore().initReleasesStore(),
    useHistoryStore().initHistoryStore(signal),
    useSearchStore().initSearchStore(signal),
    useShowStore().initShowStore(signal),
    useMovieStore().initMovieStore(signal),
    useContextMenuStore().initContextMenuStore(),
    useWatchingStore().initWatchingStore(signal),
    useSimklStore().initSimklStore(),
  ]);
  if (signal.aborted) return;

  // requires calendarStore to be init
  await useBadgeStore().initBadgeStore(signal);
  if (signal.aborted) return;

  useAppStateStore()
    .setAppReady(true, options)
    .catch(() => Logger.warn('Unable to signal application readiness'));

  Logger.info(...Logger.colorize(LoggerColor.Success, Logger.timestamp, 'All services initialized!'));

  onVersionUpdate(signal).catch(() => Logger.warn('Unable to read the version notice'));
  TraktService.evict.clean().catch(() => Logger.warn('Unable to clean the application cache'));
};

/** Bound startup, including storage implementations that never settle. A teardown never opens recovery in a replacement view. */
export const initServices = async (options: DefineOption['view'] = {}, lifetime?: AbortSignal) => {
  if (lifetime?.aborted) return;
  const app = useAppStateStore();
  const auth = useAuthSettingsStore();
  const startup = new AbortController();
  const cancel = () => startup.abort();
  lifetime?.addEventListener('abort', cancel, { once: true });
  const stopped = new Promise<void>(resolve => {
    startup.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  // A full sign-in can require separate 15 second token and profile requests.
  const timer = setTimeout(cancel, STARTUP_TIMEOUT);
  let readingSettings = true;
  let failure: StartupFailure;
  try {
    const start = restoreSettings(startup.signal, auth).then(() => {
      if (startup.signal.aborted) return;
      readingSettings = false;
      return startServices(options, startup.signal);
    });
    await Promise.race([start, stopped]);
    if (!startup.signal.aborted || lifetime?.aborted) return;
    failure = 'timeout';
  } catch (error) {
    if (lifetime?.aborted) return;
    const blocked = error instanceof DOMException && ['SecurityError', 'NotAllowedError', 'InvalidStateError'].includes(error.name);
    failure = 'failed';
    if (readingSettings || blocked) failure = error instanceof SyntaxError ? 'invalid' : 'unavailable';
  } finally {
    clearTimeout(timer);
  }
  cancel();
  lifetime?.removeEventListener('abort', cancel);
  keepActiveView(() => {
    app.failStartup(failure);
    auth.failRestore();
  });
};

export const destroyServices = async () => {
  /** Release shared listeners before another element can mount during the readiness reset. */
  const reset = useAppStateStore().setAppReady(false);

  useLogStore().destroyLogStore();
  useAuthSettingsStore().destroyAuthStore();
  useActivityStore().destroyActivityStore();
  useImageStore().destroyImageStore();
  useWatchingStore().destroyWatchingStore();

  LoadingBarService.destroy();
  NotificationService.destroy();
  NavbarService.destroy();
  RouterService.destroy();
  ErrorService.clear();

  i18nTearDown();
  Logger.info(...Logger.colorize(LoggerColor.Info, Logger.timestamp, 'All services destroyed!'));
  await reset;
};
