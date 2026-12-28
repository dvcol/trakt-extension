import parse from 'core-js-pure/es/json/parse.js';

import { ProfileSnapshots, type SnapshotSource } from './profile-snapshots';

import type { ProfileClients } from './profile-clients';
import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import { parseHistoryPage, type HistoryId } from '~/models/history-page.model';

/** Preserve the integer token before Response.json() can round adjacent plays into one. */
export async function readHistoryBody(response: Pick<Response, 'text'>) {
  return parse(await response.text(), (key, value, context) => {
    if (typeof value !== 'number') return value;
    if (key === 'id') return context?.source;
    // Leave noncanonical media IDs for schema rejection instead of accepting a rounded integer.
    if (key === 'trakt' && context?.source !== String(value)) return context?.source;
    return value;
  });
}

export class HistoryCache {
  private readonly pages: ProfileSnapshots;

  constructor(owner: ProfileClients) {
    this.pages = new ProfileSnapshots(owner, 'history');
  }

  clear(clearAll?: () => Promise<unknown>) {
    return this.pages.clear(clearAll);
  }

  read(query: TraktHistoryGetQuery, source: SnapshotSource, force = false, signal?: AbortSignal, loaded?: ReadonlySet<HistoryId>) {
    return this.pages.read({
      key: JSON.stringify([query.type, query.id, query.start_at, query.end_at, query.extended, query.pagination?.page || 1, query.pagination?.limit]),
      parse: input => {
        const page = parseHistoryPage(input, query);
        if (page && (!loaded?.size || !page.data.length || page.data.some(play => !loaded.has(play.id)))) return page;
      },
      error: 'Unexpected History page',
      ...source,
      force,
      signal,
    });
  }
}
