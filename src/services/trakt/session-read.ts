import { TraktApiResponseError, TraktExpiredTokenError } from '@dvcol/trakt-http-client/models';

import { expired, type Grant } from './grant-store';

import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { keepActiveView } from '~/utils/active-view';

/** A private user can deny a valid viewer access to their lists. Rotating that viewer’s grant cannot change the permissions. */
export function isPrivateUserDenial(error: unknown) {
  return error instanceof TraktApiResponseError && error.response.status === 401 && error.response.headers.get('X-Private-User') === 'true';
}

function isSessionRejection(error: unknown) {
  if (isPrivateUserDenial(error)) return false;
  return error instanceof TraktExpiredTokenError || (error instanceof TraktApiResponseError && error.response.status === 401);
}

/** Hiding a tab stops its wait. Other reads still need the same rotation to finish and save. */
async function waitForRenewal(task: Promise<boolean>, ...sources: (AbortSignal | undefined)[]) {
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
function renewRead(session: ReturnType<typeof useAuthSettingsStore>, initial: Grant, signal?: AbortSignal, lifetime?: AbortSignal) {
  const renewal = keepActiveView(() => session.renewSession(initial));
  return waitForRenewal(renewal, signal, lifetime);
}

type SessionReadOptions = { renewed?: boolean; lifetime?: AbortSignal; session?: ReturnType<typeof useAuthSettingsStore> };

/** Only v1 foreground reads use this retry. Writes and clients with their own retry policy must never enter it. */
async function readSession<Result>(
  read: () => Promise<Result>,
  signal?: AbortSignal,
  { renewed, lifetime, session = useAuthSettingsStore() }: SessionReadOptions = {},
): Promise<Result> {
  const current = keepActiveView(() => session.sessionOwner(signal));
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
  if (!renewed) await renewRead(session, initial, signal, lifetime);
  const rotated = grant();
  try {
    const result = await read();
    grant();
    return result;
  } catch (error) {
    if (current() && isSessionRejection(error)) await keepActiveView(() => session.rejectRead(rotated, error));
    throw error;
  }
}

export { isSessionRejection, readSession, renewRead, waitForRenewal };
