import { authKey, authPrefix, changeAuth } from './grant-store';

import { checkProfile } from './profile-cache';

import type { SettingsAuth, UserSetting } from '~/models/trakt-service.model';

import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { equalJson } from '~/utils/json-equal';
import { readWithDeadline } from '~/utils/read-deadline';

const marker = 'settings.last-user';
const loginKey = 'settings.login-owner';
const selectionLock = 'trakt-extension.selection';
const profilePrefix = 'settings.user.';
const profileKey = (account: string) => profilePrefix + encodeURIComponent(account);
const profileLock = (key: string) => `trakt-extension.profile.${key}`;
type Current = () => boolean;
type Login = { owner?: string; account: string; profile: UserSetting; trakt: NonNullable<SettingsAuth['trakt']>; current: Current };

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

/** Keep only an opaque identifier in shared local storage. The verifier stays in the initiating browser session. */
function reserveLogin(signal: AbortSignal) {
  return readWithDeadline(
    active =>
      withStorageLock(
        selectionLock,
        async () => {
          const owner = crypto.getRandomValues(new Uint32Array(4)).join('-');
          await storage.local.set(loginKey, owner);
          return owner;
        },
        active,
      ),
    signal,
    5000,
  );
}

/** Bound the ownership check even when called under the shared account selection lock. */
async function currentLogin(signal = new AbortController().signal) {
  const owner = await readWithDeadline(() => storage.local.get<unknown>(loginKey), signal, 5000);
  if (typeof owner !== 'string' || !owner) throw new DOMException('Login superseded', 'AbortError');
  return owner;
}

function cancelLogin() {
  return withStorageLock(selectionLock, () => storage.local.remove(loginKey));
}

function selectProfile(account: string | undefined, current: Current) {
  return withStorageLock(selectionLock, async () => {
    checkCurrent(current);
    await storage.local.remove(loginKey);
    await commitSelection(account, current);
  });
}

type ProfileWrite = {
  account: string;
  profile: UserSetting;
  current?: Current;
  refresh?: { signal: AbortSignal; auth: SettingsAuth };
};

/** Bound only the wait for the profile lock. A commit must hold selection until it finishes or rolls back. */
function withLoginProfileLock<Result>(key: string, write: () => Promise<Result>) {
  const waiter = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      waiter.abort();
      reject(new DOMException('Profile is still busy', 'AbortError'));
    }, 15_000);
  });
  const task = withStorageLock(
    profileLock(key),
    () => {
      clearTimeout(timer);
      return write();
    },
    waiter.signal,
  );
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
}

/** A cancelled operation must leave the previous profile intact, including after a restart. */
function writeProfile({ account, profile, current, refresh }: ProfileWrite, commit?: () => Promise<SettingsAuth | undefined>) {
  const key = profileKey(account);
  const save = async () => {
    const previous = await storage.sync.get<UserSetting>(key);
    if (refresh) await checkProfile({ account, ...refresh }, { requireSaved: true });
    checkCurrent(current);
    await storage.sync.set(key, profile);
    try {
      if (refresh) await checkProfile({ account, ...refresh }, { requireSaved: true });
      checkCurrent(current);
      return await commit?.();
    } catch (error) {
      const latest = await storage.sync.get<UserSetting>(key);
      // PWA storage omits optional fields normalized to undefined, including a null display name.
      const serialized: unknown = JSON.parse(JSON.stringify(profile));
      if (equalJson(latest, serialized)) {
        if (previous) await storage.sync.set(key, previous);
        else await storage.sync.remove(key);
      }
      throw error;
    }
  };
  if (commit) return withLoginProfileLock(key, save);
  return withStorageLock(profileLock(key), save, refresh?.signal);
}

/** Lock selection, profile and grant in that order. Write the marker last and undo earlier writes on failure. */
function commitLogin(login: Login) {
  const { account, trakt, current } = login;
  return withStorageLock(selectionLock, async () => {
    if (login.owner && (await currentLogin()) !== login.owner) throw new DOMException('Login superseded', 'AbortError');
    return writeProfile(login, () =>
      changeAuth(account, previous => ({ ...previous, trakt }), { current, select: () => commitSelection(account, current) }),
    );
  });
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

export {
  cancelLogin,
  currentLogin,
  reserveLogin,
  clearProfile,
  commitLogin,
  profileKey,
  profilePrefix,
  readAccounts,
  readProfiles,
  readSelection,
  selectProfile,
  writeProfile,
};
