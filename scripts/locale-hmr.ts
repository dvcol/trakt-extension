import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { validateMessages } from './catalog.ts';

import type { NormalizedHotChannelClient } from 'vite';

interface CatalogPublisher {
  send: (client: NormalizedHotChannelClient) => Promise<void>;
  publish: (changed: string) => Promise<void>;
}

/** Each dev server follows its own atomically replaced catalog, including edits that remove keys or entire files. */
export function createCatalogPublisher(file: string, channel: NormalizedHotChannelClient): CatalogPublisher {
  let revision = 0;

  /** A new publication supersedes both pending broadcasts and slower initial replies. */
  async function send(client: NormalizedHotChannelClient): Promise<void> {
    const requested = revision;
    const contents = await readFile(file, 'utf8');
    if (requested !== revision) return;
    const locale: unknown = JSON.parse(contents);
    validateMessages(locale);
    client.send('update:i18n', locale);
  }

  /** Only a published snapshot can invalidate a pending read. */
  async function publish(changed: string): Promise<void> {
    if (path.resolve(changed) !== file) return;
    revision += 1;
    await send(channel);
  }

  return { send, publish };
}
