import { TraktApiResponseError, TraktExpiredTokenError } from '@dvcol/trakt-http-client/models';

import { expired } from './grant-store';

import { useAuthSettingsStore } from '~/stores/settings/auth.store';

function isSessionRejection(error: unknown) {
  return error instanceof TraktExpiredTokenError || (error instanceof TraktApiResponseError && error.response.status === 401);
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
    await Promise.race([task, cancelled]);
  } finally {
    signals.forEach(signal => signal.removeEventListener('abort', cancel));
  }
}

/** Only v1 foreground reads use this retry. Writes and clients with their own retry policy must never enter it. */
async function readSession<Result>(
  read: () => Promise<Result>,
  signal?: AbortSignal,
  { renewed, lifetime }: { renewed?: boolean; lifetime?: AbortSignal } = {},
): Promise<Result> {
  const session = useAuthSettingsStore();
  const current = session.sessionOwner(signal);
  const grant = () => {
    const active = session.auth?.trakt;
    if (!current() || !session.isAuthenticated || !active) throw new DOMException('Session changed', 'AbortError');
    return active;
  };

  const initial = grant();
  if (!renewed && !expired(initial)) {
    try {
      const result = await read();
      grant();
      return result;
    } catch (error) {
      if (!current() || !isSessionRejection(error)) throw error;
    }
  }
  if (!renewed) await waitForRenewal(session.renewSession(initial), signal, lifetime);
  const rotated = grant();
  try {
    const result = await read();
    grant();
    return result;
  } catch (error) {
    if (current() && isSessionRejection(error)) await session.rejectRead(rotated, error);
    throw error;
  }
}

export { isSessionRejection, readSession, waitForRenewal };
