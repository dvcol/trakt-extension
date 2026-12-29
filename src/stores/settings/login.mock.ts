import { vi } from 'vitest';

import { beginRedirect } from '~/services/trakt/redirect';
import { traktClientSettings } from '~/settings/trakt.api';

/** Retain only the extension session area across a simulated popup close. */
function extensionLogin() {
  const previous = traktClientSettings.client_id;
  traktClientSettings.client_id = 'fixture';
  const values = new Map<string, unknown>();
  const session = {
    get: vi.fn(async (key: string) => ({ [key]: structuredClone(values.get(key)) })),
    set: vi.fn(async (record: Record<string, unknown>) => {
      Object.entries(record).forEach(([key, value]) => values.set(key, structuredClone(value)));
    }),
    remove: vi.fn(async (key: string) => {
      values.delete(key);
    }),
  };
  vi.stubGlobal('chrome', { ...globalThis.chrome, storage: { session } });
  return {
    values,
    session,
    restore: () => {
      traktClientSettings.client_id = previous;
    },
  };
}

/** Generate the actual SDK state for callback and profile tests without leaving the test page. */
async function loginCallback() {
  let state = '';
  await beginRedirect({}, async url => {
    state = new URL(url).searchParams.get('state') ?? '';
  });
  return { code: 'test', state };
}

export { extensionLogin, loginCallback };
