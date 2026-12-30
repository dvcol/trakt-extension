import { announceProfileEdit } from './profile-edits';
import { ProfileSnapshots, type SnapshotSource } from './profile-snapshots';

import type { ProfileClients } from './profile-clients';

import { parseHistoryPage, type HistoryQuery, type LoadedHistory } from '~/models/history-page.model';

export class HistoryCache {
  private readonly owner: ProfileClients;
  private readonly pages: ProfileSnapshots;

  constructor(owner: ProfileClients) {
    this.owner = owner;
    this.pages = new ProfileSnapshots(owner, 'history');
  }

  async invalidateAfterEdit() {
    try {
      await this.pages.invalidateAfterEdit();
    } finally {
      announceProfileEdit(this.owner, 'history');
    }
  }

  clear(clearAll?: () => Promise<unknown>) {
    return this.pages.clear(clearAll);
  }

  read(query: HistoryQuery, source: SnapshotSource, force = false, signal?: AbortSignal, loaded?: LoadedHistory) {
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
