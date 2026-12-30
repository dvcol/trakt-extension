import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, ref } from 'vue';

import type { SettingsAuth, UserSetting } from '~/models/trakt-service.model';

import { isAccount } from '~/models/account.model';
import { loginResponse, type LoginResponse } from '~/models/login/login-auth-response';
import { Logger } from '~/services/logger.service';
import { authPrefix, changeAuth, type Grant, restoreAuth, sameGrant, SignInRequired } from '~/services/trakt/grant-store';
import { clearProfileCache } from '~/services/trakt/profile-cache';
import { commitLogin, readAccounts, readSelection, selectProfile } from '~/services/trakt/profile-store';
import { TraktService } from '~/services/trakt.service';
import { useRouterStore, useRouterStoreRefs } from '~/stores/router.store';
import { defaultUser, useUserSettingsStore } from '~/stores/settings/user.store';
import { isStorageRecord, readAccountKey } from '~/utils/browser/browser-storage.utils';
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
} as const;

export const useAuthSettingsStore = defineStore(AuthStoreConstants.Store, () => {
  const user = ref<string>(defaultUser);
  const loading = ref<boolean>(false);

  const auths = reactive<SettingsAuths>({});
  const auth = computed(() => auths[user.value]);

  let generation = 0;
  let selection = 0;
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

  const updateSnapshot = (account: string, value?: SettingsAuth) => {
    if (value) auths[account] = value;
    else delete auths[account];
  };

  let renewal: { generation: number; task: Promise<void> } | undefined;
  let rotations = 0;

  /** A sibling can finish a local exchange while a read waits for cache or quota. Adopting another tab's grant costs no exchange. */
  const trackRenewal = () => {
    const start = rotations;
    return () => start !== rotations;
  };

  let rejected: { account: string; grant: Grant } | undefined;

  /** A rejected access token can still be within its local lifetime. Preserve that fact for Retry. */
  const pauseSession = async (grant: Grant, error: unknown) => {
    if (!isAuthenticated.value || !sameGrant(auth.value?.trakt, grant)) return;
    rejected = { account: user.value, grant };
    recovery.value = error instanceof SignInRequired ? 'sign-in' : 'retry';
    await TraktService.importAuthentication({ ...auth.value, trakt: undefined });
  };

  /** A late retry can fail after another read has already started replacing the same grant. */
  const rejectRead = (grant: Grant, error: unknown) => {
    if (renewal?.generation === generation) return;
    return pauseSession(grant, error);
  };

  /** All readers of the current grant share the same renewal. */
  const renewSession = async (grant: Grant) => {
    if (!isAuthenticated.value || !sameGrant(auth.value?.trakt, grant)) return;
    if (renewal?.generation === generation) return renewal.task;
    const owner = user.value;
    const current = sessionOwner();
    const renew = async () => {
      try {
        let exchanged = false;
        const saved = await restoreAuth(
          owner,
          token => {
            exchanged = true;
            return TraktService.renewGrant(token);
          },
          { rejected: grant },
        );
        if (!current()) return;
        if (!saved?.trakt) throw new SignInRequired();
        await TraktService.importAuthentication(saved);
        if (!current()) return;
        if (exchanged) rotations += 1;
        updateSnapshot(owner, saved);
      } catch (error) {
        if (current()) await pauseSession(grant, error);
        throw error;
      }
    };
    const task = renew();
    renewal = { generation, task };
    try {
      return await task;
    } finally {
      if (renewal?.task === task) renewal = undefined;
    }
  };

  /** Restore only the initiating profile. A newer selection or teardown owns subsequent UI updates. */
  const importAuth = async (signal?: AbortSignal) => {
    const owner = user.value;
    const previous = auth.value?.trakt?.access_token;
    generation += 1;
    const request = generation;
    const current = sessionOwner(signal);
    const profiles = useUserSettingsStore();
    let refreshProfile = false;

    loading.value = true;
    restoring.value = true;
    try {
      TraktService.changeUser(owner);
      await TraktService.importAuthentication();
      if (!current()) return;
      const denied = rejected?.account === owner ? rejected.grant : undefined;
      const saved = owner === defaultUser ? undefined : await restoreAuth(owner, TraktService.renewGrant, { rejected: denied, signal });
      if (!current()) return;
      await TraktService.importAuthentication(saved);
      if (!current()) return;
      updateSnapshot(owner, saved);
      rejected = undefined;
      recovery.value = undefined;
      refreshProfile = !!saved?.trakt?.access_token && previous !== saved.trakt.access_token;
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

    // A known account can resume as soon as its grant is installed. Fresh sign-ins still need identification.
    if (refreshProfile && current()) {
      profiles.fetchUserSettings(TraktService.isStaging, current).catch(() => Logger.warn('Unable to refresh the profile'));
    }
  };

  const unreadableAccounts = new Set<string>();
  const fallbackUser = () => Object.keys(auths).find(account => auths[account]?.trakt?.access_token) ?? defaultUser;

  const activate = (account: string, signal?: AbortSignal) => {
    restoring.value = true;
    user.value = account;
    return importAuth(signal);
  };

  /** Publish the new account only after the selection survives a restart. */
  const setCurrentUser = async (account = fallbackUser()) => {
    selection += 1;
    const request = selection;
    loading.value = true;
    try {
      await selectProfile(account === defaultUser ? undefined : account, () => request === selection);
      if (request !== selection) throw new DOMException('Selection superseded', 'AbortError');
      await activate(account);
    } finally {
      if (request === selection) loading.value = false;
    }
  };

  /** Restoring an existing choice should never overwrite a later choice in another view. */
  const syncRestoreUser = async (signal?: AbortSignal) => {
    const request = selection;
    const account = await readSelection(signal);
    if (signal?.aborted || request !== selection) return;
    if (account !== undefined && (!isAccount(account) || unreadableAccounts.has(account))) {
      throw new SyntaxError('Unreadable selected profile');
    }
    return activate(account ?? fallbackUser(), signal);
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
      if (!replacing && changes.simkl !== undefined) {
        if (account === user.value && current()) TraktService.changeCompanion(saved?.simkl);
        await clearProfileCache('simkl', account);
      }
      if (replacing && current()) {
        TraktService.changeUser(account);
        await TraktService.importAuthentication(saved);
        if (current()) {
          rejected = undefined;
          recovery.value = undefined;
        }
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
  const beginLogin = (signal?: AbortSignal, owner?: string): SaveLogin => {
    const start = selection;
    const ownsSession = sessionOwner(signal);
    const profiles = useUserSettingsStore();
    const ownsLogin = () => start === selection && ownsSession();
    return async (trakt, profile) => {
      const account = profile.user?.username;
      if (!isAccount(account)) {
        throw new Error('Missing Trakt profile');
      }
      if (!ownsLogin()) throw new DOMException('Sign-in cancelled', 'AbortError');
      const saved = await commitLogin({ account, profile, trakt, current: ownsLogin, owner });
      if (!ownsLogin()) throw new DOMException('Sign-in cancelled', 'AbortError');
      selection += 1;
      profiles.userSettings[account] = profile;
      updateSnapshot(account, saved);
      await activate(account, signal);
    };
  };

  const { waitReady, setReady, resetReady } = useWaitReady();

  const { setRouteParam } = useRouterStore();
  const { routeParam } = useRouterStoreRefs();

  const syncRestoreAuths = async (signal?: AbortSignal) => {
    const _auths = await readAccounts(signal);

    if (signal?.aborted) return;
    if (!isStorageRecord(_auths)) throw new SyntaxError('Unreadable saved profiles');
    unreadableAccounts.clear();
    Object.entries(_auths).forEach(([key, value]) => {
      const account = readAccountKey(key, authPrefix);
      if (!account || account === defaultUser) return;
      if (!isStorageRecord(value) || (value.trakt != null && !isStorageRecord(value.trakt))) {
        unreadableAccounts.add(account);
        return;
      }
      auths[account] = value;
    });
  };

  const loginNewUser = async (query: LoginResponse, signal?: AbortSignal) => {
    const previousSelection = selection;
    try {
      loading.value = true;
      if (query.type === 'denied') {
        await TraktService.discardLogin(query.state, signal);
      } else if (query.type === 'simkl') {
        Logger.debug('Logging in with Simkl');
        await syncRestoreUser(signal);
        if (signal?.aborted) return;
        if (user.value === defaultUser) {
          Logger.error('Cannot login with Simkl, user is not set');
          return;
        }
        await TraktService.simkl.login(query.code);
        return;
      } else {
        Logger.debug('Logging in with Trakt.tv');
        await TraktService.login(query.callback, signal);
        return;
      }
    } catch {
      Logger.error(`Failed to sign in with ${query.type === 'simkl' ? 'Simkl' : 'Trakt.tv'}`);
      if (query.type === 'simkl') return;
    } finally {
      loading.value = false;
    }
    if (selection === previousSelection && !signal?.aborted) await syncRestoreUser(signal);
  };

  let unsub: (() => void) | undefined;
  const restoreAccounts = async (signal?: AbortSignal) => {
    await syncRestoreAuths(signal);
    if (signal?.aborted) return;

    const query = loginResponse(routeParam.value);
    if (routeParam.value) setRouteParam(undefined);

    if (query) {
      await loginNewUser(query, signal);
    } else {
      await syncRestoreUser(signal);
    }

    if (signal?.aborted) return;
    unsub = TraktService.listen();

    setReady();
  };

  const failRestore = () => {
    generation += 1;
    selection += 1;
    restoring.value = false;
    loading.value = false;
    recovery.value = 'retry';
    setReady();
  };

  const initAuthStore = async (signal?: AbortSignal) => {
    try {
      await restoreAccounts(signal);
    } catch (error) {
      if (signal?.aborted) return;
      failRestore();
      throw error;
    }
  };

  const destroyAuthStore = () => {
    selection += 1;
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
    trackRenewal,
    renewSession,
    rejectRead,
    authenticated,
    isAuthenticated,
    isSimklAuthenticated,
    initAuthStore,
    failRestore,
    destroyAuthStore,
    waitAuthReady: waitReady,
    loading,
    recovery,
    importAuth,
    setCurrentUser,
  };
});

export const useAuthSettingsStoreRefs = () => storeToRefs(useAuthSettingsStore());
