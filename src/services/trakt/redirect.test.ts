import { afterEach, describe, expect, it, vi } from 'vitest';

import { currentLogin } from './profile-store';
import { beginRedirect, discard, exchangeRedirect } from './redirect';

vi.mock(import('@dvcol/web-extension-utils/chrome/runtime'), async original => ({ ...(await original()), chromeRuntimeId: undefined }));
vi.mock('~/settings/trakt.api', () => ({
  traktClientSettings: { client_id: 'web-fixture', redirect_uri: 'https://example.invalid/trakt-extension' },
}));

/** Save the actual application attempt before simulating a fresh page's provider response. */
async function start() {
  let state = '';
  await beginRedirect({}, async url => {
    state = new URL(url).searchParams.get('state') ?? '';
  });
  return { state, code: 'fixture', owner: await currentLogin() };
}

describe('same-tab web sign-in', () => {
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('uses the saved verifier once across a web return', async () => {
    expect.assertions(4);
    const request = vi.fn().mockResolvedValueOnce(
      Response.json({
        access_token: 'approved',
        refresh_token: 'new',
        scope: 'public',
        token_type: 'bearer',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 3600,
      }),
    );
    vi.stubGlobal('fetch', request);
    const callback = await start();
    const { signal } = new AbortController();
    await expect(exchangeRedirect(callback, signal)).resolves.toMatchObject({ access_token: 'approved' });
    expect(sessionStorage).toHaveLength(0);
    await expect(exchangeRedirect(callback, signal)).rejects.toThrow('invalid_callback');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('preserves a newer attempt on denial and discards a matching cancellation', async () => {
    expect.assertions(2);
    const previous = await start();
    const latest = await start();
    const { signal } = new AbortController();
    await discard(previous.state, signal);
    expect(sessionStorage).toHaveLength(1);
    await discard(latest.state, signal);
    expect(sessionStorage).toHaveLength(0);
  });
});
