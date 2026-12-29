import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';
import { defaultUser, useUserSettingsStore } from './user.store';

import type { AccountProfile } from '~/models/account.model';

import { TraktService } from '~/services/trakt.service';
import { storage } from '~/utils/browser/browser-storage.utils';

vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({}) }));

const selected = 'settings.last-user';
const first = 'first';
const second = 'second';
const firstKey = 'settings.user.first';
const secondKey = 'settings.user.second';
const session = (username: string) => ({ trakt: { access_token: username, refresh_token: username, expires: Date.now() + 3600000 } });

function profile(username: string, name = 'Viewer'): AccountProfile {
  return {
    user: {
      username,
      name,
      ids: { slug: username },
      private: false,
      vip: false,
      vip_ep: false,
      joined_at: '2026-03-01T04:05:06Z',
      location: '',
      about: '',
      gender: '',
      age: 30,
      images: { avatar: { full: '' } },
    },
    account: { timezone: 'UTC', date_format: '', time_24hr: true, cover_image: '' },
    connections: {
      facebook: false,
      twitter: false,
      google: false,
      tumblr: false,
      medium: false,
      slack: false,
      apple: false,
      dropbox: false,
      microsoft: false,
    },
    sharing_text: { watching: '', watched: '', rated: '' },
    limits: { list: { count: 0, item_count: 0 }, watchlist: { item_count: 0 }, favorites: { item_count: 0 }, recommendations: { item_count: 0 } },
  };
}

function holdWrite(key: string) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const write = storage.sync.set;
  vi.spyOn(storage.sync, 'set').mockImplementation(async (...args) => {
    if (args[0] === key) {
      entered.resolve();
      await gate.promise;
    }
    await write(...args);
  });
  return { started: entered.promise, release: gate.resolve };
}

describe('durable account selection and profile settings', () => {
  let pinia: Pinia;
  async function restart() {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const profiles = useUserSettingsStore();
    await profiles.initUserStore();
    return { auth, profiles };
  }
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.spyOn(TraktService, 'getUserSettings').mockRejectedValue(new Error('offline'));
    await storage.sync.set('settings.auth.first', session(first));
    await storage.sync.set('settings.auth.second', session(second));
    await storage.sync.set(selected, first);
    await useAuthSettingsStore().initAuthStore();
  });
  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('#224 reopens the selected account immediately after a switch', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    const wait = holdWrite(selected);
    const switchUser = auth.setCurrentUser(second);
    await wait.started;
    expect(auth.user).toBe(first);
    wait.release();
    await switchUser;
    const reopened = await restart();
    expect(reopened.auth.user).toBe(second);
    expect(TraktService.auth.trakt?.access_token).toBe(second);
  });

  it('#224 keeps the previous account after a failed switch and permits retry', async () => {
    expect.assertions(6);
    const auth = useAuthSettingsStore();
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('storage full'));
    await expect(auth.setCurrentUser(second)).rejects.toThrow('storage full');
    expect(auth.user).toBe(first);
    expect(auth.loading).toBeFalsy();
    expect(TraktService.auth.trakt?.access_token).toBe(first);
    await expect(storage.sync.get(selected)).resolves.toBe(first);
    await auth.setCurrentUser(second);
    await expect(storage.sync.get(selected)).resolves.toBe(second);
  });

  it('#224 serializes a later clear against a pending account switch', async () => {
    expect.assertions(4);
    const auth = useAuthSettingsStore();
    const wait = holdWrite(selected);
    const switching = auth.setCurrentUser(second);
    await wait.started;
    const clear = auth.setCurrentUser(defaultUser);
    wait.release();
    await expect(switching).rejects.toMatchObject({ name: 'AbortError' });
    await clear;
    expect(auth.user).toBe(defaultUser);
    expect(auth.isAuthenticated).toBeFalsy();
    await expect(storage.sync.get(selected)).resolves.toBeUndefined();
  });

  it('#183 saves two users with the same display name without either overwriting the other', async () => {
    expect.assertions(5);
    const profiles = useUserSettingsStore();
    await Promise.all([profiles.setUserSetting(profile(first)), profiles.setUserSetting(profile(second))]);
    await expect(storage.sync.get(firstKey)).resolves.toStrictEqual(profile(first));
    await expect(storage.sync.get(secondKey)).resolves.toStrictEqual(profile(second));
    await expect(storage.sync.get('settings.user.Viewer')).resolves.toBeUndefined();
    const reopened = await restart();
    expect(reopened.profiles.userSetting).toStrictEqual(profile(first));
    expect(reopened.profiles.userSettings[second]).toStrictEqual(profile(second));
  });

  it('#224 serializes an in-flight save and removal without blocking another account', async () => {
    expect.assertions(4);
    const profiles = useUserSettingsStore();
    const wait = holdWrite(firstKey);
    const saving = profiles.setUserSetting(profile(first));
    await wait.started;
    const clearing = profiles.setUserSetting(undefined, first);
    await profiles.setUserSetting(profile(second));
    await expect(storage.sync.get(secondKey)).resolves.toStrictEqual(profile(second));
    wait.release();
    await Promise.all([saving, clearing]);
    expect(profiles.userSettings[first]).toBeUndefined();
    await expect(storage.sync.get(firstKey)).resolves.toBeUndefined();
    const reopened = await restart();
    expect(reopened.profiles.userSettings[first]).toBeUndefined();
  });

  it('#224 reports failed changes without publishing them in memory', async () => {
    expect.assertions(5);
    const profiles = useUserSettingsStore();
    await profiles.setUserSetting(profile(first));
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new Error('storage full'));
    await expect(profiles.setUserSetting(profile(first, 'later'))).rejects.toThrow('storage full');
    expect(profiles.userSetting).toStrictEqual(profile(first));
    vi.spyOn(storage.sync, 'remove').mockRejectedValueOnce(new Error('cannot clear'));
    await expect(profiles.setUserSetting(undefined, first)).rejects.toThrow('cannot clear');
    expect(profiles.userSetting).toStrictEqual(profile(first));
    await expect(storage.sync.get(firstKey)).resolves.toStrictEqual(profile(first));
  });

  it('#183 reads the legacy display slot without overwriting a canonical profile', async () => {
    expect.assertions(3);
    await storage.sync.set('settings.user.Viewer', profile(first));
    const legacy = await restart();
    expect(legacy.profiles.userSetting.user?.username).toBe(first);
    await legacy.profiles.setUserSetting(profile(first, 'later'));
    const refreshed = await restart();
    expect(refreshed.profiles.userSetting.user?.name).toBe('later');
    expect(refreshed.auth.user).toBe(first);
  });

  it('#183 clears an old display slot without losing a second account with that name', async () => {
    expect.assertions(4);
    await storage.sync.set('settings.user.Viewer', profile(first));
    const legacy = await restart();
    await legacy.profiles.setUserSetting(undefined, first);
    await expect(storage.sync.get('settings.user.Viewer')).resolves.toBeUndefined();
    const cleared = await restart();
    expect(cleared.profiles.userSettings[first]).toBeUndefined();
    await storage.sync.set('settings.auth.Viewer', session('Viewer'));
    await storage.sync.set('settings.user.Viewer', profile('Viewer'));
    const other = await restart();
    await other.profiles.setUserSetting(undefined, first);
    await expect(storage.sync.get('settings.user.Viewer')).resolves.toStrictEqual(profile('Viewer'));
    expect(other.profiles.userSettings.Viewer.user?.username).toBe('Viewer');
  });

  it('#224 keeps the original marker if a pending switch is superseded and the new write fails', async () => {
    expect.assertions(4);
    const auth = useAuthSettingsStore();
    const wait = holdWrite(selected);
    const switching = auth.setCurrentUser(second);
    await wait.started;
    vi.spyOn(storage.sync, 'remove').mockRejectedValueOnce(new Error('clear failed'));
    const clearing = auth.setCurrentUser(defaultUser);
    wait.release();
    await expect(switching).rejects.toMatchObject({ name: 'AbortError' });
    await expect(clearing).rejects.toThrow('clear failed');
    expect(auth.user).toBe(first);
    await expect(storage.sync.get(selected)).resolves.toBe(first);
  });

  it.each([secondKey, 'settings.auth.second', selected])('#211 rolls back a login cancelled while writing %s', async key => {
    expect.assertions(7);
    const auth = useAuthSettingsStore();
    const previous = profile(second, 'Original');
    await storage.sync.set(secondKey, previous);
    const grant = await storage.sync.get('settings.auth.second');
    const wait = holdWrite(key);
    const controller = new AbortController();
    const signIn = auth.beginLogin(controller.signal)(session('updated').trakt, profile(second, 'Changed'));
    await wait.started;
    controller.abort();
    wait.release();
    await expect(signIn).rejects.toMatchObject({ name: 'AbortError' });
    expect(auth.user).toBe(first);
    await expect(storage.sync.get(selected)).resolves.toBe(first);
    await expect(storage.sync.get(secondKey)).resolves.toStrictEqual(previous);
    await expect(storage.sync.get('settings.auth.second')).resolves.toStrictEqual(grant);
    const reopened = await restart();
    expect(reopened.auth.user).toBe(first);
    expect(reopened.profiles.userSettings[second]).toStrictEqual(previous);
  });

  it('#224 leaves the previous session intact when the last write of a sign-in fails', async () => {
    expect.assertions(6);
    const auth = useAuthSettingsStore();
    const previous = await storage.sync.get('settings.auth.first');
    const write = storage.sync.set;
    vi.spyOn(storage.sync, 'set').mockImplementation(async (...args) => {
      if (args[0] === selected) throw new Error('marker failed');
      await write(...args);
    });
    await expect(auth.beginLogin()(session('updated').trakt, profile(first))).rejects.toThrow('marker failed');
    expect(auth.auth.trakt?.access_token).toBe(first);
    expect(TraktService.auth.trakt?.access_token).toBe(first);
    await expect(storage.sync.get('settings.auth.first')).resolves.toStrictEqual(previous);
    await expect(storage.sync.get(firstKey)).resolves.toBeUndefined();
    expect(useUserSettingsStore().userSettings[first]).toBeUndefined();
  });

  it('#183 avoids assigning a display-name alias to the other user with that username', async () => {
    expect.assertions(5);
    await storage.sync.set(secondKey, profile(first, second));
    const { profiles } = await restart();
    expect(profiles.userSettings[second]).toBeUndefined();
    expect(profiles.userSettings[first]?.user?.username).toBe(first);
    await profiles.setUserSetting(undefined, second);
    await expect(storage.sync.get(secondKey)).resolves.toStrictEqual(profile(first, second));
    await profiles.setUserSetting(undefined, first);
    await expect(storage.sync.get(secondKey)).resolves.toBeUndefined();
    await expect(storage.sync.get('settings.auth.second')).resolves.toMatchObject({ trakt: { access_token: second } });
  });

  it.each(['Viewer', first])('#224 preserves a new save for %s during cleanup of an old display slot', async username => {
    expect.assertions(3);
    const key = 'settings.user.Viewer';
    await storage.sync.set(key, profile(first));
    const { profiles } = await restart();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { remove } = storage.sync;
    vi.spyOn(storage.sync, 'remove').mockImplementation(async item => {
      if (item === key) {
        entered.resolve();
        await gate.promise;
      }
      await remove(item);
    });
    const clear = profiles.setUserSetting(undefined, first);
    await entered.promise;
    const updated = profile(username, 'Updated');
    const save = profiles.setUserSetting(updated);
    await vi.advanceTimersByTimeAsync(1);
    gate.resolve();
    await Promise.all([save, clear]);
    expect(profiles.userSettings[username]).toStrictEqual(updated);
    await expect(storage.sync.get(`settings.user.${username}`)).resolves.toStrictEqual(updated);
    const reopened = await restart();
    expect(reopened.profiles.userSettings[username]).toStrictEqual(updated);
  });

  it('#183 leaves an orphaned display-name profile unassigned while offline', async () => {
    expect.assertions(4);
    await storage.sync.set(secondKey, profile(first, second));
    await storage.sync.remove('settings.auth.first');
    await storage.sync.set(selected, second);
    const { auth, profiles } = await restart();
    expect(auth.user).toBe(second);
    expect(profiles.userSetting).toBeUndefined();
    expect(profiles.userSettings[first]).toBeUndefined();
    expect(TraktService.getUserSettings).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  });

  it('#211 keeps a cancelled sign-in out of a second view opened during the final write', async () => {
    expect.assertions(5);
    const auth = useAuthSettingsStore();
    const wait = holdWrite(selected);
    const controller = new AbortController();
    const signIn = auth.beginLogin(controller.signal)(session('third').trakt, profile('third'));
    await wait.started;
    const otherPinia = createPinia();
    setActivePinia(otherPinia);
    const other = useAuthSettingsStore();
    try {
      const startup = other.initAuthStore();
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      wait.release();
      await expect(signIn).rejects.toMatchObject({ name: 'AbortError' });
      await startup;
      await expect(storage.sync.get('settings.auth.third')).resolves.toBeUndefined();
      await expect(storage.sync.get('settings.user.third')).resolves.toBeUndefined();
      expect(other.user).toBe(first);
      expect(other.auths.third).toBeUndefined();
    } finally {
      other.destroyAuthStore();
      disposePinia(otherPinia);
      setActivePinia(pinia);
    }
  });

  it('lets a second account open while a stalled profile write holds up a new login', async () => {
    expect.assertions(4);
    const auth = useAuthSettingsStore();
    const profiles = useUserSettingsStore();
    const wait = holdWrite(firstKey);
    const saving = profiles.setUserSetting(profile(first));
    await wait.started;
    const signIn = Promise.allSettled([auth.beginLogin()(session('updated').trakt, profile(first, 'Changed'))]);
    await vi.advanceTimersByTimeAsync(1);
    const switching = auth.setCurrentUser(second);
    try {
      await vi.advanceTimersByTimeAsync(15001);
      expect(auth.user).toBe(second);
      await expect(storage.sync.get(selected)).resolves.toBe(second);
      await expect(signIn).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    } finally {
      wait.release();
      await Promise.all([saving, signIn, switching]);
    }
    await expect(storage.sync.get(firstKey)).resolves.toStrictEqual(profile(first));
  });
});
