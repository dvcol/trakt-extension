import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import type { Grant } from './grant-store';

type Pending = { before: Grant; after: Grant; release?: () => void };
const unsaved = new Map<string, Pending>();

/** Scope the warning to the spent refresh token without publishing that token in the origin's lock list. */
function pendingLock(key: string, grant: Grant) {
  const digest = sha256(new TextEncoder().encode(grant.refresh_token));
  return `trakt-extension.pending.${key}.${bytesToHex(digest)}`;
}

function forgetPending(key: string) {
  unsaved.get(key)?.release?.();
  unsaved.delete(key);
}

/** Keep other views from spending the old token while this view holds the only replacement. The browser releases the lock on close. */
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

export { checkPending, forgetPending, protectPending, unsaved };
