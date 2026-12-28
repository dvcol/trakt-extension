import { ProfileSnapshots } from './profile-snapshots';

import type { ProfileClients } from './profile-clients';
import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import { parseHistoryPage } from '~/models/history-page.model';

export class HistoryCache {
  private readonly pages: ProfileSnapshots;

  constructor(owner: ProfileClients) {
    this.pages = new ProfileSnapshots(owner, 'history');
  }

  clear(clearAll?: () => Promise<unknown>) {
    return this.pages.clear(clearAll);
  }

  read(
    query: TraktHistoryGetQuery,
    load: (signal: AbortSignal) => Promise<unknown>,
    force = false,
    signal?: AbortSignal,
    loaded?: ReadonlySet<number>,
  ) {
    return this.pages.read({
      key: JSON.stringify([query.type, query.id, query.start_at, query.end_at, query.extended, query.pagination?.page || 1, query.pagination?.limit]),
      parse: input => {
        const page = parseHistoryPage(input, query);
        if (page && (!loaded?.size || !page.data.length || page.data.some(play => !loaded.has(play.id)))) return page;
      },
      error: 'Unexpected History page',
      load,
      force,
      signal,
    });
  }
}
