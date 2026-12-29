import { z } from 'zod';

import { Logger } from '~/services/logger.service';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';

const BADGE_REQUEST_KEY = 'badge.request';
const CLAIM_LIFETIME = 60000;
const pending = z.object({
  scope: z.string().optional(),
  requests: z.array(z.object({ id: z.string(), expires: z.number() })),
});

async function currentClaims(session: chrome.storage.StorageArea) {
  const values = await session.get(BADGE_REQUEST_KEY);
  return pending.safeParse(values[BADGE_REQUEST_KEY]).data;
}

/** Release only this view. Closing a temporary panel must leave a pending popup read eligible. */
function releaseBadge(session: chrome.storage.StorageArea, requestId: string) {
  return withStorageLock(BADGE_REQUEST_KEY, async () => {
    const current = await currentClaims(session);
    if (!current?.requests.some(request => request.id === requestId)) return;
    const requests = current.requests.filter(request => request.id !== requestId);
    await session.set({ [BADGE_REQUEST_KEY]: { ...current, requests } });
  });
}

/** Keep competing views ordered across worker restarts. Changing account or mode retires prior reads. */
export function claimBadge(owner?: { scope: string; signal: AbortSignal }) {
  const session = globalThis.chrome?.storage?.session;
  if (!session) return;
  const requestId = crypto.randomUUID();
  owner?.signal.addEventListener(
    'abort',
    () => {
      releaseBadge(session, requestId).catch(error => Logger.error('Failed to release badge request', error));
    },
    { once: true },
  );
  return withStorageLock(BADGE_REQUEST_KEY, async () => {
    const current = await currentClaims(session);
    const scope = owner?.scope;
    // A view can disappear without teardown. Only keep live requests for this account and mode.
    const now = Date.now();
    const sameScope = scope !== undefined && current?.scope === scope;
    const requests = sameScope ? current.requests.filter(request => request.expires > now) : [];
    const expires = now + CLAIM_LIFETIME;
    // The first view may restore new settings before the others receive the sync event.
    const clearId = owner && current && !sameScope ? crypto.randomUUID() : undefined;
    if (clearId) requests.push({ id: clearId, expires });
    requests.push({ id: requestId, expires });
    await session.set({ [BADGE_REQUEST_KEY]: { scope, requests } });
    return { requestId, clearId };
  });
}

/** A delivered result supersedes older views even after its sender closes. */
export async function ownsBadge(requestId?: string, commit = false) {
  const session = globalThis.chrome?.storage?.session;
  if (!session) return !requestId;
  if (!requestId) return false;
  return withStorageLock(BADGE_REQUEST_KEY, async () => {
    const current = await currentClaims(session);
    if (!current) return false;
    const index = current.requests.findIndex(request => request.id === requestId && request.expires > Date.now());
    if (index < 0) return false;
    // Any live view may finish first. Only a newer result can replace it.
    if (commit) await session.set({ [BADGE_REQUEST_KEY]: { ...current, requests: current.requests.slice(index + 1) } });
    return true;
  });
}
