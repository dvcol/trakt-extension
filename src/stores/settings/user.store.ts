import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, watch, onScopeDispose } from 'vue';

import type { PersonalStats } from '~/models/personal-page.model';

import type { UserSetting } from '~/models/trakt-service.model';

import { defaultUser, isAccount } from '~/models/account.model';
import { Logger } from '~/services/logger.service';
import { clearProfile, profilePrefix, profileKey, readProfiles, writeProfile } from '~/services/trakt/profile-store';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore, useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

import { readAccountKey } from '~/utils/browser/browser-storage.utils';
import { readWithDeadline } from '~/utils/read-deadline';

type UserSettings = Record<string, UserSetting>;
type UserStats = Record<string, PersonalStats>;

type LoadingDictionary = Record<string, boolean>;
type LoadingDictionaries = {
  settings?: boolean;
  stats?: LoadingDictionary;
};

export { defaultUser };

const UserStoreConstants = {
  Store: 'settings.user',
};

export const useUserSettingsStore = defineStore(UserStoreConstants.Store, () => {
  const userSettings = reactive<UserSettings>({});
  const userStats = reactive<UserStats>({});

  const loading = reactive<LoadingDictionaries>({});

  const { user, isAuthenticated, auths } = useAuthSettingsStoreRefs();
  const userSetting = computed(() => userSettings[user.value]);
  const userStat = computed(() => userStats[user.value]);

  const userStatLoading = computed(() => loading.stats?.[user.value]);
  const userSettingLoading = computed(() => loading.settings);

  const setUserSetting = async (settings: UserSetting = {}, account: string = settings.user?.username, current?: () => boolean) => {
    if (!isAccount(account)) throw new Error('Account is not set');
    if (!Object.keys(settings).length) {
      await clearProfile(account, () => {
        delete userSettings[account];
        delete userStats[account];
      });
      return settings;
    }
    const next = { ...userSettings[account], ...settings };
    await writeProfile({ account, profile: next, current });
    if (!current || current()) userSettings[account] = next;
    return settings;
  };

  let pending: AbortController | undefined;
  const cancelProfileRead = () => {
    pending?.abort();
    pending = undefined;
    loading.settings = false;
  };
  watch([user, isAuthenticated], cancelProfileRead, { flush: 'sync' });
  onScopeDispose(cancelProfileRead);

  /** A delayed profile response or save must never block the session or replace a newer read. */
  const fetchUserSettings = async (isStaging: boolean = TraktService.isStaging, current = useAuthSettingsStore().sessionOwner()) => {
    if (!isAuthenticated.value || !current()) return;
    const owner = user.value;
    pending?.abort();
    const request = new AbortController();
    pending = request;
    loading.settings = true;
    try {
      return await readWithDeadline(
        async signal => {
          const { profile, requestId } = await TraktService.getUserSettings(signal);
          const active = () => !signal.aborted && pending === request && current();
          if (!active()) return;
          const next = { ...profile, isStaging };
          const refresh = { signal, requestId, auth: { trakt: auths.value[owner]?.trakt } };
          await writeProfile({ account: owner, profile: next, current: active, refresh });
          if (active()) userSettings[owner] = next;
          return next;
        },
        request.signal,
        15_000,
      );
    } catch {
      if (!request.signal.aborted && current()) Logger.warn('Unable to refresh user settings');
    } finally {
      if (pending === request) {
        pending = undefined;
        loading.settings = false;
      }
    }
  };

  const fetchUserStats = async (_user = user.value) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch user stats, user is not authenticated');
      return;
    }
    if (!_user) throw new Error('User is not set');
    if (loading.stats?.[_user]) {
      Logger.warn('User stats are already loading', { user: _user });
      return;
    }

    Logger.debug('Fetching user stats', { user: _user });

    if (!loading.stats) loading.stats = {};
    loading.stats[_user] = true;

    try {
      userStats[_user] = await TraktService.stats.user(_user);
    } catch (err) {
      Logger.error('Failed to fetch user stats', { user: _user, err });
    } finally {
      loading.stats[_user] = false;
    }
  };

  /** A legacy display-name slot can supply a missing profile. Never move a saved grant by guessing from its label. */
  const syncRestoreAllUsers = async (signal?: AbortSignal) => {
    const restored = await readProfiles(signal);
    if (signal?.aborted) return;
    Object.entries(restored).forEach(([key, settings]) => {
      const slot = readAccountKey(key, profilePrefix);
      const username = settings?.user?.username;
      if (!slot || slot === defaultUser || !settings) return;
      if (!isAccount(username)) return;
      if (username !== slot) {
        if (settings.user?.name !== slot || !auths.value?.[username]) return;
        if (restored[profileKey(username)]?.user?.username === username) return;
      }
      if (!userSettings[username]) userSettings[username] = settings;
    });
    // Old releases also keyed some grants by display name. Resolve that identity from Trakt.
    if (isAuthenticated.value && !pending && !userSetting.value && restored[profileKey(user.value)]) {
      fetchUserSettings(TraktService.isStaging, useAuthSettingsStore().sessionOwner(signal)).catch(() =>
        Logger.error('Unable to resolve the saved profile'),
      );
    }
  };

  const initUserStore = async (signal?: AbortSignal) => {
    await syncRestoreAllUsers(signal);
    if (signal?.aborted) return;

    // Propagate user change to http service
    watch([user, isAuthenticated], async ([_user, _isAuthenticated]) => {
      if (_user === defaultUser || !_isAuthenticated || pending) return;
      await fetchUserSettings();
    });
  };

  return {
    userStats,
    userStat,
    userStatLoading,
    userSettings,
    userSetting,
    userSettingLoading,
    setUserSetting,
    fetchUserSettings,
    cancelProfileRead,
    fetchUserStats,
    initUserStore,
  };
});

export const useUserSettingsStoreRefs = () => storeToRefs(useUserSettingsStore());
