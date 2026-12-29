import { exportRequest, type ExportSource } from './library';
import { checkProfile, ProfileChanged, ProfileGrantChanged } from './profile-cache';
import { renewRead } from './session-read';

import type { ProfileClients } from './profile-clients';
import type { ReadContext } from './v2-api';

import { parseHistoryPage } from '~/models/history-page.model';
import { ListType } from '~/models/list.model';
import { PageSize } from '~/models/page-size.model';
import { matchesBatch } from '~/models/pagination.model';
import { collectionPage, listPage, matchesMedia } from '~/models/personal-page.model';
import { readWithDeadline } from '~/utils/read-deadline';
import { openExport } from '~/utils/save-json.utils';

type ExportOptions = {
  name: string;
  signal: AbortSignal;
  progress: (page: number, pageCount: number) => void;
  committing: () => void;
};

/** Reuse the read schemas for identity checks without stripping any fields from the exported records. */
function recordKeys(list: ExportSource, data: unknown) {
  if (list.type === ListType.History) {
    const history = parseHistoryPage({ data }, {});
    if (!history) throw new Error('Invalid History export');
    const filter = 'filter' in list && list.filter.type;
    const expected = filter === 'movies' ? 'movie' : 'episode';
    if (filter && history.data.some(row => row.type !== expected)) throw new Error('Unexpected History type');
    return history.data.map(row => String(row.id));
  }
  const schema = list.type === ListType.Collection ? collectionPage.refine(matchesMedia(list.scope)) : listPage;
  const result = schema.safeParse({ data });
  if (!result.success) throw new Error('Invalid list export');
  return result.data.data.map(row => `${row.type}:${row.id}`);
}

/** Each page is an independent bounded read. The picker can stay open without spending quota or a refresh token. */
export async function exportList(owner: ProfileClients, context: ReadContext, list: ExportSource, options: ExportOptions) {
  const { signal } = options;
  const { session } = context;
  const current = session.sessionOwner(owner.signal);
  function active() {
    if (signal.aborted || !current() || !session.isAuthenticated || session.user !== owner.account) throw new ProfileChanged();
  }

  /** A sibling can rotate this account's grant while the picker is open. Reconcile once before dispatch. */
  async function authorize(lifetime: AbortSignal) {
    const initial = session.auth?.trakt;
    try {
      await checkProfile(owner, { requireSaved: true });
    } catch (error) {
      if (!(error instanceof ProfileGrantChanged) || !initial || context.renewed() || lifetime.aborted) throw error;
      active();
      await renewRead(session, initial, lifetime, owner.signal);
      await checkProfile(owner, { requireSaved: true });
    }
  }

  active();
  const file = await openExport(options.name, signal);
  if (!file) return 'cancelled';
  try {
    active();
    const { readExportPage } = await import('./v2-api');
    const seen = new Set<string>();
    let total: number | undefined;
    let limit: number | undefined;
    for (let page = 1; ; page += 1) {
      active();
      const request = exportRequest(list, { page, limit: limit ?? PageSize.p1000 });
      // Page boundaries and the next limit are supplied by the preceding response.
      // eslint-disable-next-line no-await-in-loop
      const result = await readWithDeadline(
        async lifetime => {
          await authorize(lifetime);
          active();
          return readExportPage(owner, lifetime, context, request);
        },
        signal,
        15_000,
      );
      active();
      const { body, data, pagination } = result;
      const keys = recordKeys(list, data);
      if (pagination) {
        if (!matchesBatch(pagination, { page, limit, total, received: keys.length })) throw new Error('Invalid export pagination');
        limit = pagination.limit;
        total = pagination.itemCount;
        options.progress(page, pagination.pageCount);
      } else if (page > 1 || list.type === ListType.History || (keys.length >= PageSize.p1000 && list.scope !== 'shows')) {
        throw new Error('Missing export pagination');
      }
      keys.forEach(key => {
        if (seen.has(key)) throw new Error('Repeated export entry');
        seen.add(key);
      });
      // Copy the validated array interior verbatim so large integers and unknown fields survive the export.
      const last = !pagination || page >= pagination.pageCount;
      const chunk = (page === 1 ? '[' : ',') + body.slice(1, -1) + (last ? ']' : '');
      // eslint-disable-next-line no-await-in-loop
      await readWithDeadline(() => file.write(chunk), signal, 30_000);
      if (last) break;
    }
    await checkProfile(owner, { requireSaved: true });
    active();
    options.committing();
    return await file.commit();
  } catch (error) {
    file.abort();
    throw error;
  }
}

export type { ExportOptions, ExportSource };
