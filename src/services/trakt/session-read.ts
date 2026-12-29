import type { Grant } from './grant-store';

import type { useAuthSettingsStore } from '~/stores/settings/auth.store';

import { keepActiveView } from '~/utils/active-view';

/** A private user can deny a valid viewer access to their lists. Rotating that viewer’s grant cannot change the permissions. */
export function isPrivateUserDenial(response: Response) {
  return response.status === 401 && response.headers.get('X-Private-User') === 'true';
}

/** Hiding a tab stops its wait. Other reads still need the same rotation to finish and save. */
async function waitForRenewal(task: Promise<void>, ...sources: (AbortSignal | undefined)[]) {
  const signals = sources.filter((source): source is AbortSignal => !!source);
  if (!signals.length) return task;
  let cancel: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new DOMException('Session read cancelled', 'AbortError'));
    if (signals.some(signal => signal.aborted)) cancel();
    else signals.forEach(signal => signal.addEventListener('abort', cancel, { once: true }));
  });
  try {
    return await Promise.race([task, cancelled]);
  } finally {
    signals.forEach(signal => signal.removeEventListener('abort', cancel));
  }
}

/** A cancelled reader can detach while the original view completes the shared renewal. */
export function renewRead(session: ReturnType<typeof useAuthSettingsStore>, initial: Grant, signal?: AbortSignal, lifetime?: AbortSignal) {
  const renewal = keepActiveView(() => session.renewSession(initial));
  return waitForRenewal(renewal, signal, lifetime);
}
