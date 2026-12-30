import { createTrakt } from '@dvcol/trakt-http-client';
import { chromeRuntimeId } from '@dvcol/web-extension-utils/chrome/runtime';

import { reserveLogin, currentLogin } from './profile-store';
import { loginOptions } from './token';
import { attemptKey, authorization, createWebTrakt, discardWebAttempt } from './web-client';

import type { OAuthAttempt, OAuthAttemptStore } from '@dvcol/trakt-http-client';
import type { TraktCallback } from '~/models/login/login-auth-response';

import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

type Approval = { signup?: boolean; prompt?: boolean };

type Login = ReturnType<typeof loginOptions>;

/** Only an options page belonging to this extension can receive its provider callback. */
function extensionStorage(options: Login) {
  const extensionSession = globalThis.chrome?.storage?.session;
  const redirect = `chrome-extension://${chromeRuntimeId}/views/options/index.html`;
  if (!chromeRuntimeId || options.redirectUri !== redirect || !extensionSession) throw new Error('Extension sign-in unavailable');
  return extensionSession;
}

/** Stage the SDK's synchronous attempt while Chrome moves it between popup and options documents. */
function extensionClient(options: Login, saved?: OAuthAttempt) {
  let pending = saved;
  const attempts: OAuthAttemptStore = {
    save(attempt) {
      pending = attempt;
    },
    consume(state) {
      if (pending?.state !== state) return;
      const attempt = pending;
      pending = undefined;
      return attempt;
    },
    clear() {
      pending = undefined;
    },
  };
  return { oauth: createTrakt({ ...options, attempts }).oauth, pending: () => pending };
}

/** Claim a matching callback once, leaving a newer popup's attempt untouched. */
async function claimExtension(options: Login, state: string, signal: AbortSignal) {
  const key = attemptKey(options);
  const storage = extensionStorage(options);
  return withStorageLock(
    key,
    async () => {
      const records = await storage.get(key);
      const attempt = authorization.safeParse(records[key]);
      if (signal.aborted || !attempt.success || attempt.data.state !== state) return;
      await storage.remove(key);
      return attempt.data;
    },
    signal,
  );
}

/** Save a single attempt before leaving this document, including when opening a separate tab. */
async function authorize(options: Login, signal: AbortSignal) {
  const owner = await reserveLogin(signal);
  if (signal.aborted) throw new DOMException('Sign-in cancelled', 'AbortError');
  if (!chromeRuntimeId) return createWebTrakt(options, owner).oauth.authorize();
  const storage = extensionStorage(options);
  const key = attemptKey(options);
  return withStorageLock(
    key,
    async () => {
      const client = extensionClient(options);
      const url = client.oauth.authorize();
      const attempt = client.pending();
      if (!attempt) throw new Error('Missing Trakt sign-in attempt');
      if ((await currentLogin(signal)) !== owner) throw new DOMException('Login superseded', 'AbortError');
      await storage.set({ [key]: { ...attempt, owner } });
      return url;
    },
    signal,
  );
}

/** Discard only the matching denial or failed navigation. */
async function discard(state: string, signal: AbortSignal) {
  const options = loginOptions();
  if (chromeRuntimeId) {
    await claimExtension(options, state, signal);
    return;
  }
  discardWebAttempt(options, state);
}

/** Let Trakt own the PKCE parameters. Add the user’s selected sign-in preferences. */
async function beginRedirect({ signup, prompt }: Approval, navigate: (url: string) => Promise<unknown>) {
  const options = loginOptions();
  const { signal } = new AbortController();
  const url = new URL(await readWithDeadline(active => authorize(options, active), signal, 5000));
  if (signup) url.searchParams.set('signup', 'true');
  if (prompt) url.searchParams.set('prompt', 'login');
  try {
    await navigate(url.href);
  } catch (error) {
    await readWithDeadline(active => discard(url.searchParams.get('state') ?? '', active), signal, 5000);
    throw error;
  }
}

/** Only the provider callback consumes the attempt. The account store handles profile verification. */
async function exchangeRedirect({ code, state, owner }: TraktCallback & { owner: string }, signal: AbortSignal) {
  if (!code || !state) throw new Error('Incomplete Trakt callback');
  const options = loginOptions();
  if (chromeRuntimeId) {
    const attempt = await claimExtension(options, state, signal);
    if (!attempt || attempt.owner !== owner) throw new Error('invalid_callback');
    await extensionClient(options, attempt).oauth.exchange(code, state, signal);
  } else {
    await createWebTrakt(options, owner).oauth.exchange(code, state, signal);
  }
  return options.approved();
}

export { beginRedirect, discard, exchangeRedirect };
export type { Approval };
