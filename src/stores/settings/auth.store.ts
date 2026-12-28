import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, ref } from 'vue';

import type { RecursiveRecord } from '@dvcol/common-utils/common';
import type { SettingsAuth, UserSetting } from '~/models/trakt-service.model';

import { isLoginAuthResponseSuccess } from '~/models/login/login-auth-response';
import { Logger } from '~/services/logger.service';
import { authPrefix, changeAuth, restoreAuth, SignInRequired } from '~/services/trakt/grant-store';
import { TraktService } from '~/services/trakt.service';
import { useRouterStore, useRouterStoreRefs } from '~/stores/router.store';
import { defaultUser, useUserSettingsStore } from '~/stores/settings/user.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { debounce } from '~/utils/debounce.utils';
import { useWaitReady } from '~/utils/store.utils';

export type SaveLogin = (trakt: NonNullable<SettingsAuth['trakt']>, profile: UserSetting) => Promise<void>;

type SettingsAuthenticated = {
  trakt?: boolean;
  simkl?: boolean;
  tmdb?: boolean;
};

type SettingsAuths = Record<string, SettingsAuth>;

const AuthStoreConstants = {
  Store: 'settings.auth',
  SyncLastUser: 'settings.last-user',
} as const;

export const useAuthSettingsStore = defineStore(AuthStoreConstants.Store, () => {
  const user = ref<string>(defaultUser);
  const loading = ref<boolean>(false);

  const auths = reactive<SettingsAuths>({});
  const auth = computed(() => auths[user.value]);

  let generation = 0;
  let loginAttempt = 0;
  const sessionOwner = (signal?: AbortSignal) => {
    const owner = user.value;
    const request = generation;
    return () => !signal?.aborted && request === generation && user.value === owner;
  };
  const recovery = ref<'retry' | 'sign-in'>();
  const restoring = ref(false);

  const authenticated = computed<SettingsAuthenticated>(() => ({
    trakt: !restoring.value && !recovery.value && !!auths[user.value]?.trakt?.access_token,
    simkl: !!auths[user.value]?.simkl?.access_token,
    tmdb: !!auths[user.value]?.tmdb?.accessToken,
  }));
  const isAuthenticated = computed(() => !!authenticated.value.trakt);
  const isSimklAuthenticated = computed(() => !!authenticated.value.simkl);

  /**
   * Save the current user settings to chrome storage
   * @param account
   */
  const syncSetLastUser = debounce((account: string = user.value) => {
    return storage.sync.set(AuthStoreConstants.SyncLastUser, account);
  });

  /**
   * Clear the last user from chrome storage
   */
  const syncClearLastUser = debounce(() => {
    return storage.sync.remove(AuthStoreConstants.SyncLastUser);
  });

  const updateSnapshot = (account: string, value?: SettingsAuth) => {
    if (value) auths[account] = value;
    else delete auths[account];
  };

  /** Restore only the initiating profile. A newer selection or teardown owns subsequent UI updates. */
  const importAuth = async (signal?: AbortSignal) => {
    const owner = user.value;
    const previous = auth.value?.trakt?.access_token;
    generation += 1;
    const request = generation;
    const current = sessionOwner(signal);
    const profiles = useUserSettingsStore();

    loading.value = true;
    restoring.value = true;
    try {
      await TraktService.importAuthentication();
      if (!current()) return;
      const saved = owner === defaultUser ? undefined : await restoreAuth(owner, TraktService.renewGrant);
      if (!current()) return;
      await TraktService.importAuthentication(saved);
      if (!current()) return;
      updateSnapshot(owner, saved);
      recovery.value = undefined;
      if (saved?.trakt?.access_token && previous !== saved.trakt.access_token) await profiles.fetchUserSettings(TraktService.isStaging, current);
    } catch (error) {
      if (!current()) return;
      recovery.value = error instanceof SignInRequired ? 'sign-in' : 'retry';
      Logger.warn('Unable to restore the saved Trakt session', recovery.value);
    } finally {
      if (request === generation) {
        loading.value = false;
        restoring.value = false;
      }
    }
  };

  /**
   * Change the current user
   * @param account
   * @param _import
   */
  const setCurrentUser = (account?: string, _import: boolean = true, signal?: AbortSignal) => {
    if (!account) account = Object.keys(auths).find(_account => _account !== defaultUser);

    user.value = account ?? defaultUser;
    TraktService.changeUser(user.value);
    if (defaultUser === user.value) syncClearLastUser().catch(err => Logger.error('Failed to clear last user', err));
    else syncSetLastUser().catch(err => Logger.error('Failed to set last user', err));
    if (!_import) return;
    return importAuth(signal);
  };

  /**
   * Restore a specific user from chrome storage
   */
  const syncRestoreUser = async (signal?: AbortSignal) => {
    const account = await storage.sync.get<string>(AuthStoreConstants.SyncLastUser);
    if (signal?.aborted) return;
    return setCurrentUser(account, true, signal);
  };

  /** Merge companion credentials with the latest saved session, including another page's rotation. */
  const setAuth = async (changes: SettingsAuth = {}, account = user.value) => {
    const clear = Object.keys(changes).length === 0;
    const replacing = account === user.value && (clear || changes.trakt !== undefined);
    const interrupted = restoring.value;
    if (replacing) {
      generation += 1;
      restoring.value = true;
    }
    const current = sessionOwner();
    try {
      const saved = await changeAuth(account, previous => {
        if (clear) return;
        const next = { ...previous };
        if (changes.trakt !== undefined) next.trakt = changes.trakt;
        if (changes.simkl !== undefined) next.simkl = changes.simkl;
        if (changes.tmdb !== undefined) next.tmdb = changes.tmdb;
        if (next.trakt === null) delete next.trakt;
        if (next.simkl === null) delete next.simkl;
        if (next.tmdb === null) delete next.tmdb;
        return Object.keys(next).length > 0 ? next : undefined;
      });
      if (
        !replacing &&
        current() &&
        account === user.value &&
        isAuthenticated.value &&
        saved?.trakt?.access_token !== auth.value?.trakt?.access_token
      ) {
        await importAuth();
        return;
      }
      updateSnapshot(account, saved);
      if (replacing && current()) {
        await TraktService.importAuthentication(saved);
        if (current()) recovery.value = undefined;
      }
    } catch (error) {
      if (replacing && current() && interrupted) recovery.value ??= 'retry';
      throw error;
    } finally {
      if (replacing && current()) {
        restoring.value = false;
        loading.value = false;
      }
    }
  };

  /** A sign-in belongs to the view and selection that started it, including device polling. */
  const beginLogin = (signal?: AbortSignal): SaveLogin => {
    loginAttempt += 1;
    const attempt = loginAttempt;
    const ownsSession = sessionOwner(signal);
    const profiles = useUserSettingsStore();
    const ownsLogin = () => attempt === loginAttempt && ownsSession();
    return async (trakt, profile) => {
      const account = profile.user?.username;
      if (typeof account !== 'string' || !account.trim() || account !== account.trim() || account === defaultUser || account in Object.prototype) {
        throw new Error('Missing Trakt profile');
      }
      const saved = await changeAuth(account, previous => ({ ...previous, trakt }), ownsLogin);
      if (!ownsLogin()) throw new DOMException('Sign-in cancelled', 'AbortError');
      await profiles.setUserSetting(profile, account);
      if (!ownsLogin()) throw new DOMException('Sign-in cancelled', 'AbortError');
      updateSnapshot(account, saved);
      await setCurrentUser(account);
    };
  };

  const { waitReady, setReady, resetReady } = useWaitReady();

  const { setRouteParam } = useRouterStore();
  const { routeParam } = useRouterStoreRefs();

  const syncRestoreAuths = async () => {
    const _auths = await storage.sync.getAll<SettingsAuths>(authPrefix);

    if (!_auths) return auths;

    Object.entries(_auths).forEach(([key, value]) => {
      if (!value || Object.keys(value).length < 1) return;
      const _account = decodeURIComponent(key.replace(authPrefix, ''));
      if (!_account?.length) return;
      if (!auths[_account]) auths[_account] = {};
      Object.assign(auths[_account], value);
    });

    return auths;
  };

  const loginNewUser = async (query: { code: string; simkl?: boolean }, signal?: AbortSignal) => {
    try {
      loading.value = true;
      if (query.simkl) {
        Logger.debug('Logging in with Simkl');
        await syncRestoreUser(signal);
        if (signal?.aborted) return;
        if (user.value === defaultUser) {
          Logger.error('Cannot login with Simkl, user is not set');
          return;
        }
        await TraktService.simkl.login(query.code);
      } else {
        Logger.debug('Logging in with Trakt.tv');
        await TraktService.login(query.code, signal);
      }
    } catch {
      Logger.error(`Failed to login with ${query.simkl ? 'Simkl' : 'Trakt.tv'}`);
    } finally {
      loading.value = false;
    }
  };

  let unsub: (() => void) | undefined;
  const initAuthStore = async (signal?: AbortSignal) => {
    await syncRestoreAuths();
    if (signal?.aborted) return;

    const query: RecursiveRecord = { ...routeParam.value };
    // if the route has a query param, clear them for next time
    if (routeParam.value) setRouteParam(undefined);

    if (isLoginAuthResponseSuccess(query)) {
      await loginNewUser(query, signal);
    } else {
      await syncRestoreUser(signal);
    }

    if (signal?.aborted) return;
    unsub = TraktService.listen();

    setReady();
  };

  const destroyAuthStore = () => {
    generation += 1;
    resetReady();
    unsub?.();
  };

  return {
    user,
    auth,
    auths,
    setAuth,
    beginLogin,
    sessionOwner,
    authenticated,
    isAuthenticated,
    isSimklAuthenticated,
    initAuthStore,
    destroyAuthStore,
    waitAuthReady: waitReady,
    loading,
    recovery,
    importAuth,
    setCurrentUser,
  };
});

export const useAuthSettingsStoreRefs = () => storeToRefs(useAuthSettingsStore());
