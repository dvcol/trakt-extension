import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import type { Grant } from './grant-store';

import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

type Pending = { before: Grant; after: Grant; release?: () => void };
const unsaved = new Map<string, Pending>();
const backupKey = (key: string) => `trakt-renewal:${key}`;
const BACKUP_TIMEOUT = 1500;

/** Bind recovery to the account and both original tokens without storing the spent pair twice. */
function ownerId(key: string, grant: Grant) {
  const identity = JSON.stringify([key, grant.access_token, grant.refresh_token]);
  return bytesToHex(sha256(new TextEncoder().encode(identity)));
}

/** Serialize local changes separately so a delayed cleanup cannot erase a later replacement. */
function updateBackup(key: string, operation: (name: string) => Promise<void>) {
  const name = backupKey(key);
  return withStorageLock(name, () => operation(name));
}

/** The local write may outlive its deadline. Never hold the account lock indefinitely for it. */
async function backUpPending(key: string) {
  const pending = unsaved.get(key);
  if (!pending) return;
  const entry = { owner: ownerId(key, pending.before), grant: pending.after };
  try {
    await readWithDeadline(() => updateBackup(key, name => storage.local.set(name, entry)), new AbortController().signal, BACKUP_TIMEOUT);
  } catch {
    // The local and sync areas can share a quota. Keep the warning lock and the in-memory retry.
  }
}

/** Queue cleanup before releasing the commit lock, without adding a wait after login selection. */
function removeBackup(key: string) {
  updateBackup(key, name => storage.local.remove(name)).catch(() => {
    // The owner check rejects an obsolete record on the next startup.
  });
}

/** Bound the read inside the account lock. A late reply cannot mutate the pending map. */
function readBackup(key: string, signal: AbortSignal) {
  return readWithDeadline(() => storage.local.get<unknown>(backupKey(key)), signal, BACKUP_TIMEOUT);
}

/** Scope the warning to the spent refresh token without publishing that token in the origin's lock list. */
function pendingLock(key: string, grant: Grant) {
  const digest = sha256(new TextEncoder().encode(grant.refresh_token));
  return `trakt-extension.pending.${key}.${bytesToHex(digest)}`;
}

function forgetPending(key: string) {
  unsaved.get(key)?.release?.();
  unsaved.delete(key);
}

/** Keep other views from spending the old token while this view owns the pending write. The browser releases the lock on close. */
async function protectPending(key: string) {
  const pending = unsaved.get(key);
  if (!navigator.locks || !pending || pending.release) return;
  await new Promise<void>((ready, reject) => {
    const held = new Promise<void>(resolve => {
      pending.release = resolve;
    });
    navigator.locks
      .request(pendingLock(key, pending.before), () => {
        ready();
        return held;
      })
      .catch(reject);
  });
}

/** Only the owning view can retry a failed write. A subsequent login has a different lock name. */
function checkPending(key: string, grant: Grant, locks?: LockManagerSnapshot) {
  if (!locks?.held?.length || !grant.refresh_token) return;
  const name = pendingLock(key, grant);
  if (locks.held.some(lock => lock.name === name)) throw new Error('Another view has an unsaved Trakt session');
}

export { backUpPending, checkPending, forgetPending, protectPending, ownerId, readBackup, removeBackup, unsaved };
