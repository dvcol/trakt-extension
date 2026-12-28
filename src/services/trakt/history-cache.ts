import { ProfileSnapshots, type SnapshotSource } from './profile-snapshots';

import type { ProfileClients } from './profile-clients';
import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import { parseHistoryPage, type LoadedHistory } from '~/models/history-page.model';

export class HistoryCache {
  private readonly pages: ProfileSnapshots;

  constructor(owner: ProfileClients) {
    this.pages = new ProfileSnapshots(owner, 'history');
  }

  invalidateAfterEdit() {
    return this.pages.invalidateAfterEdit();
  }

  clear(clearAll?: () => Promise<unknown>) {
    return this.pages.clear(clearAll);
  }

  read(query: TraktHistoryGetQuery, source: SnapshotSource, force = false, signal?: AbortSignal, loaded?: LoadedHistory) {
    return this.pages.read({
      key: JSON.stringify([query.type, query.id, query.start_at, query.end_at, query.extended, query.pagination?.page || 1, query.pagination?.limit]),
      parse: input => parseHistoryPage(input, query, loaded),
      error: 'Unexpected History page',
      ...source,
      force,
      signal,
    });
  }
}
