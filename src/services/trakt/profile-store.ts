import { isDeepStrictEqual } from './browser-runtime';
import { authKey, authPrefix, changeAuth } from './grant-store';

import type { SettingsAuth, UserSetting } from '~/models/trakt-service.model';

import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';

const marker = 'settings.last-user';
const selectionLock = 'trakt-extension.selection';
const profilePrefix = 'settings.user.';
const profileKey = (account: string) => profilePrefix + encodeURIComponent(account);
const profileLock = (key: string) => `trakt-extension.profile.${key}`;
type Current = () => boolean;
type Login = { account: string; profile: UserSetting; trakt: NonNullable<SettingsAuth['trakt']>; current: Current };

function checkCurrent(current?: Current) {
  if (current && !current()) throw new DOMException('Profile change cancelled', 'AbortError');
}

/** A second view must not read a candidate profile or grant while sign-in can still roll back. */
function readAccounts(signal?: AbortSignal) {
  return withStorageLock(selectionLock, () => storage.sync.getAll<Record<string, SettingsAuth>>(authPrefix), signal);
}

function readProfiles(signal?: AbortSignal) {
  return withStorageLock(selectionLock, () => storage.sync.getAll<Record<string, UserSetting>>(profilePrefix), signal);
}

function readSelection(signal?: AbortSignal) {
  return withStorageLock(selectionLock, () => storage.sync.get<string>(marker), signal);
}

function writeSelection(account?: string) {
  return account ? storage.sync.set(marker, account) : storage.sync.remove(marker);
}

async function commitSelection(account: string | undefined, current: Current) {
  const previous = await storage.sync.get<string>(marker);
  checkCurrent(current);
  await writeSelection(account);
  if (current()) return;
  if ((await storage.sync.get<string>(marker)) === account) await writeSelection(previous);
  throw new DOMException('Selection superseded', 'AbortError');
}

function selectProfile(account: string | undefined, current: Current) {
  return withStorageLock(selectionLock, () => commitSelection(account, current));
}

type ProfileWrite = { account: string; profile: UserSetting; current?: Current };

/** A cancelled operation must leave the previous profile intact, including after a restart. */
function writeProfile({ account, profile, current }: ProfileWrite, commit?: () => Promise<SettingsAuth | undefined>) {
  const key = profileKey(account);
  return withStorageLock(profileLock(key), async () => {
    const previous = await storage.sync.get<UserSetting>(key);
    checkCurrent(current);
    await storage.sync.set(key, profile);
    try {
      checkCurrent(current);
      return await commit?.();
    } catch (error) {
      const latest = await storage.sync.get<UserSetting>(key);
      if (isDeepStrictEqual(latest, profile)) {
        if (previous) await storage.sync.set(key, previous);
        else await storage.sync.remove(key);
      }
      throw error;
    }
  });
}

/** Lock selection, profile and grant in that order. Write the marker last and undo earlier writes on failure. */
function commitLogin(login: Login) {
  const { account, trakt, current } = login;
  return withStorageLock(selectionLock, () =>
    writeProfile(login, () =>
      changeAuth(account, previous => ({ ...previous, trakt }), { current, select: () => commitSelection(account, current) }),
    ),
  );
}

function isAlias(key: string, value: UserSetting | undefined, account: string) {
  const display = value?.user?.name;
  return display && display !== account && value?.user?.username === account && key === profileKey(display);
}

/** Lock each old display-name record separately so two profile clears never wait for each other. */
async function clearProfile(account: string, onRemoved: () => void) {
  const key = profileKey(account);
  await withStorageLock(profileLock(key), async () => {
    const saved = await storage.sync.get<UserSetting>(key);
    const username = saved?.user?.username;
    const belongsToOther = username && isAlias(key, saved, username) && (await storage.sync.get(authKey(username)));
    if (!belongsToOther) await storage.sync.remove(key);
    onRemoved();
  });
  const records = await storage.sync.getAll<Record<string, UserSetting>>(profilePrefix);
  await Promise.all(
    Object.entries(records).map(async ([alias, value]) => {
      if (!isAlias(alias, value, account)) return;
      await withStorageLock(profileLock(alias), async () => {
        const latest = await storage.sync.get<UserSetting>(alias);
        if (isAlias(alias, latest, account)) await storage.sync.remove(alias);
      });
    }),
  );
}

export { clearProfile, commitLogin, profileKey, profilePrefix, readAccounts, readProfiles, readSelection, selectProfile, writeProfile };
