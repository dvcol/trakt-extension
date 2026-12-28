import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, watch } from 'vue';

import type { PersonalStats } from '~/models/personal-page.model';

import type { UserSetting } from '~/models/trakt-service.model';

import { Logger } from '~/services/logger.service';
import { clearProfile, profilePrefix, profileKey, readProfiles, writeProfile } from '~/services/trakt/profile-store';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore, useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

import { readAccountKey } from '~/utils/browser/browser-storage.utils';

type UserSettings = Record<string, UserSetting>;
type UserStats = Record<string, PersonalStats>;

type LoadingDictionary = Record<string, boolean>;
type LoadingDictionaries = {
  settings?: boolean;
  stats?: LoadingDictionary;
};

export const defaultUser = 'default';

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
    if (!account || account === defaultUser || account in Object.prototype) throw new Error('Account is not set');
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

  const fetchUserSettings = async (isStaging: boolean = TraktService.isStaging, current = useAuthSettingsStore().sessionOwner()) => {
    const owner = user.value;
    if (loading.settings) {
      Logger.warn('User settings are already loading', { user: user.value });
    }

    Logger.debug('Fetching user settings', { user: user.value });

    loading.settings = true;
    try {
      const _settings = await TraktService.getUserSettings();
      if (!current() || !_settings?.user?.username) return;
      return await setUserSetting({ ..._settings, isStaging }, owner, current);
    } catch {
      Logger.error('Failed to refresh user settings');
    } finally {
      loading.settings = false;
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
      if (typeof username !== 'string' || !username || username === defaultUser || username in Object.prototype) return;
      if (username !== slot) {
        if (settings.user?.name !== slot || !auths.value?.[username]) return;
        if (restored[profileKey(username)]?.user?.username === username) return;
      }
      if (!userSettings[username]) userSettings[username] = settings;
    });
    // Old releases also keyed some grants by display name. Resolve that identity from Trakt.
    if (isAuthenticated.value && !userSetting.value && restored[profileKey(user.value)]) {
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
      if (_user === defaultUser || !_isAuthenticated) return;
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
    fetchUserStats,
    initUserStore,
  };
});

export const useUserSettingsStoreRefs = () => storeToRefs(useUserSettingsStore());
