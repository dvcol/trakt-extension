import { CacheRetention } from '@dvcol/common-utils/common/cache';

import { profileCache, readProfile, ProfileChanged } from './profile-cache';

import type { ProfileClients } from './profile-clients';
import type { CalendarFeed, CalendarQuery, CalendarVariant } from '~/models/calendar.model';

import { parseCalendar } from '~/models/calendar.model';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const prefix = 'v2:production:calendar:';
const revisionKey = `meta:${prefix}revision`;
const storageTimeout = 1500;
const requestTimeout = 15000;
type Version = { revision: string; refresh?: string };
type Page = { data: unknown[]; version?: Version };
type Load = (signal: AbortSignal) => Promise<unknown[]>;

/** A newer refresh superseded this page. Cancellation and account changes must never be retried as cache conflicts. */
export class CalendarInvalidated extends DOMException {
  constructor(message = 'Calendar invalidated') {
    super(message, 'AbortError');
  }
}

/** The shared cache was cleared while this view still had an active request. */
export class CalendarRevisionChanged extends CalendarInvalidated {
  constructor() {
    super('Calendar revision changed');
  }
}

/** Bind the shows, movies and successive intervals of one attempt to the same cache revision. */
export class CalendarRevision {
  private value?: string;

  accept(revision: string) {
    this.value ??= revision;
    if (this.value !== revision) throw new CalendarRevisionChanged();
  }
}

export type CalendarReadOptions = { force?: boolean; revision?: CalendarRevision };

/** Never turn a malformed page into a persistent empty day. The UI can still show its valid neighbors. */
function usable(feed: CalendarFeed, value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  const { skipped } = feed === 'movies' ? parseCalendar([], value) : parseCalendar(value, []);
  return skipped === 0;
}

/** Keep only the selected account's calendar. The shared revision invalidates late replies in other views. */
export class CalendarCache {
  private readonly owner: ProfileClients;
  private readonly store;
  private readonly lock: string;
  private readonly pending = new Map<string, Promise<unknown[]>>();
  private invalidated = false;
  private generation = new AbortController();

  constructor(owner: ProfileClients) {
    this.owner = owner;
    this.lock = `trakt-extension.calendar.${owner.account}`;
    this.store = profileCache<unknown>('trakt', owner, CacheRetention.Day, { requireOwnership: true });
    owner.signal.addEventListener('abort', () => this.cancel(), { once: true });
  }

  get signal() {
    return this.generation.signal;
  }

  private cancel() {
    this.generation.abort();
    this.pending.clear();
  }

  async clear() {
    this.cancel();
    const next = new AbortController();
    this.generation = next;
    if (!this.owner.auth.trakt?.access_token) return;
    this.invalidated = true;
    await readWithDeadline(
      signal => withStorageLock(this.lock, () => this.store.clear(`(?:meta:)?${prefix}`), signal),
      this.owner.signal,
      storageTimeout,
    );
    if (next === this.generation) this.invalidated = false;
  }

  read(
    feed: CalendarFeed,
    query: CalendarQuery,
    variant: CalendarVariant | undefined,
    load: Load,
    { force = false, revision }: CalendarReadOptions = {},
  ) {
    const key = prefix + JSON.stringify([feed, variant, query.start_date, query.days, query.extended]);
    return readWithDeadline(
      async signal => {
        const page = await readProfile(this.owner, () => this.lookup(key, feed, load, signal, force));
        const { version } = page;
        if (version) {
          revision?.accept(version.revision);
          // Another view can evict during the final ownership check, even on a cache hit.
          const current = await this.storage(signal, () => this.current(key, version));
          if (current === false) throw new CalendarInvalidated();
        }
        return page.data;
      },
      this.signal,
      requestTimeout,
    );
  }

  /** Cache failures may cost a request. They must not block a live calendar. */
  private async storage<T>(lifetime: AbortSignal, operation: (signal: AbortSignal) => Promise<T>) {
    try {
      return await readWithDeadline(signal => withStorageLock(this.lock, () => operation(signal), signal), lifetime, storageTimeout);
    } catch (error) {
      if (error instanceof ProfileChanged || error instanceof CalendarRevisionChanged) throw error;
      if (lifetime.aborted) throw new DOMException('Calendar cancelled', 'AbortError');
      return undefined;
    }
  }

  private async current(key: string, version: Version) {
    if ((await this.store.get(revisionKey))?.value !== version.revision) throw new CalendarRevisionChanged();
    return (await this.store.get(`meta:${key}`))?.value === version.refresh;
  }

  /** A forced refresh supersedes requests for this window across views. Keep the last good page until its replacement succeeds. */
  private async version(key: string, force: boolean, signal: AbortSignal): Promise<Version | undefined> {
    const stamp = await this.store.get(revisionKey);
    const revision = typeof stamp?.value === 'string' ? stamp.value : crypto.randomUUID();
    if (stamp?.value !== revision) {
      if (signal.aborted) return;
      await this.store.set(revisionKey, { key: revisionKey, cachedAt: Date.now(), evictAt: Number.MAX_SAFE_INTEGER, value: revision });
      if ((await this.store.get(revisionKey))?.value !== revision) return;
    }
    const marker = `meta:${key}`;
    if (!force) {
      const refresh = (await this.store.get(marker))?.value;
      return { revision, refresh: typeof refresh === 'string' ? refresh : undefined };
    }
    if (signal.aborted) return;
    const refresh = crypto.randomUUID();
    const cachedAt = Date.now();
    // Only overlapping requests need the marker. It can expire once every earlier deadline has elapsed.
    await this.store.set(marker, { key: marker, cachedAt, evictAt: cachedAt + CacheRetention.Hour, value: refresh });
    if ((await this.store.get(marker))?.value === refresh) return { revision, refresh };
  }

  private async lookup(key: string, feed: CalendarFeed, load: Load, signal: AbortSignal, force: boolean): Promise<Page> {
    if (this.invalidated) return { data: await load(signal) };
    const ttl = Math.min(this.owner.caches.trakt.retention ?? CacheRetention.Day, CacheRetention.Day);
    const saved = await this.storage(signal, async active => {
      const version = await this.version(key, force, active);
      if (!version) return;
      if (force) return { version };
      const entry = await this.store.get(key);
      if (entry?.type !== version.revision || entry.key !== key || !Number.isFinite(entry.cachedAt)) return { version };
      const age = Date.now() - entry.cachedAt;
      if (age < 0 || age >= ttl || typeof entry.evictAt !== 'number' || !(entry.evictAt > Date.now()) || !usable(feed, entry.value))
        return { version };
      return { version, data: entry.value };
    });
    if (signal.aborted) throw new DOMException('Calendar cancelled', 'AbortError');
    if (saved?.data) return { data: saved.data, version: saved.version };
    if (!saved) return { data: await load(signal) };
    // A view that has observed another view's eviction must never join an older request.
    const request = JSON.stringify([key, saved.version]);
    const current = this.pending.get(request);
    if (current) return { data: await current, version: saved.version };
    const pending = readWithDeadline(active => this.download(key, feed, load, active, saved.version, ttl), signal, requestTimeout).finally(() => {
      if (this.pending.get(request) === pending) this.pending.delete(request);
    });
    this.pending.set(request, pending);
    return { data: await pending, version: saved.version };
  }

  private async download(key: string, feed: CalendarFeed, load: Load, signal: AbortSignal, version: Version, ttl: number) {
    const data = await load(signal);
    const valid = usable(feed, data);
    const current = await this.storage(signal, async active => {
      if (!(await this.current(key, version))) return false;
      if (active.aborted) return;
      if (valid) {
        const cachedAt = Date.now();
        await this.store.set(key, { key, cachedAt, evictAt: cachedAt + ttl, type: version.revision, value: data });
      }
      return true;
    });
    if (current === false) throw new CalendarInvalidated();
    return data;
  }
}
