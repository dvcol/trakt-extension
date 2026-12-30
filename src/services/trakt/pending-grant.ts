import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { z } from 'zod';

import type { Grant } from './grant-store';

import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const rejection = z.strictObject({ owner: z.string(), rejected: z.literal(true) });

/** Both storage areas identify the same terminal result without retaining either token. */
function rejectionRecord(owner: string): z.infer<typeof rejection> {
  return { owner, rejected: true };
}

const rejectedOwners = new Map<string, string>();
type Pending = { before: Grant; after: Grant; release?: () => void };
const unsaved = new Map<string, Pending>();
const backupKey = (key: string) => `trakt-renewal:${key}`;
const rejectionKey = (key: string) => `trakt-rejected:${key}`;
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

/** Bound waits for each area while keeping writes ordered with later cleanup in that area. */
async function save(operation: () => Promise<void>) {
  try {
    await readWithDeadline(operation, new AbortController().signal, BACKUP_TIMEOUT);
    return true;
  } catch {
    // When the local and sync areas share a full quota, the owner must retain the outcome.
    return false;
  }
}

/** Keep the unsaved replacement across restarts without duplicating the prior pair. */
async function backUpPending(key: string) {
  const pending = unsaved.get(key);
  if (!pending) return;
  const entry = { owner: ownerId(key, pending.before), grant: pending.after };
  await save(() => updateBackup(key, name => storage.local.set(name, entry)));
}

/** A failed ownership read must leave the local replacement slot untouched. The fallback holds only an account-bound digest. */
async function rememberRejection(key: string, grant: Grant, ownership: 'matched' | 'unknown') {
  const owner = ownerId(key, grant);
  forgetPending(key);
  if (ownership === 'matched') {
    const recorded = await save(() => updateBackup(key, name => storage.local.set(name, rejectionRecord(owner))));
    if (recorded) return;
  }
  const name = rejectionKey(key);
  const recorded = await save(() => withStorageLock(name, () => storage.sync.set(name, owner)));
  if (!recorded) rejectedOwners.set(key, owner);
}

/** Queue cleanup before releasing the commit lock, without adding a wait after login selection. */
function removeBackup(key: string) {
  rejectedOwners.delete(key);
  const name = rejectionKey(key);
  const removeRejection = withStorageLock(name, async () => {
    if ((await storage.sync.get(name)) !== undefined) await storage.sync.remove(name);
  });
  Promise.allSettled([updateBackup(key, local => storage.local.remove(local)), removeRejection]);
}

/** A failed local write can leave an older backup behind. Only a rejection of this exact pair takes priority. */
function readBackup(key: string, owner: string, signal: AbortSignal) {
  if (rejectedOwners.get(key) === owner) return rejectionRecord(owner);
  return readWithDeadline(
    async () => {
      const [local, rejected] = await Promise.all([storage.local.get<unknown>(backupKey(key)), storage.sync.get<unknown>(rejectionKey(key))]);
      if (rejected === owner) return rejectionRecord(owner);
      return local;
    },
    signal,
    BACKUP_TIMEOUT,
  );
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

export class PendingInAnotherView extends Error {}

/** Only the owning view can retry a failed write. A subsequent login has a different lock name. */
function checkPending(key: string, grant: Grant, locks?: LockManagerSnapshot) {
  if (!locks?.held?.length || !grant.refresh_token) return;
  const name = pendingLock(key, grant);
  if (locks.held.some(lock => lock.name === name)) throw new PendingInAnotherView('Another view has an unsaved Trakt session');
}

export { backUpPending, checkPending, forgetPending, protectPending, ownerId, readBackup, rejection, removeBackup, unsaved, rememberRejection };
