import { CacheRetention } from '@dvcol/common-utils/common/cache';

import { invalidateStoredSnapshot, checkProfile, ProfileChanged, ProfileGrantChanged, profileCache, readProfile } from './profile-cache';

import type { ProfileClients } from './profile-clients';

import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const timeout = 1500;
let lastRequest = 0;
// Use a comparable monotonic clock across windows. Distinguish requests issued within one clock tick.
function requestTime() {
  lastRequest = Math.max(lastRequest + 0.001, performance.timeOrigin + performance.now());
  return lastRequest;
}
function started(value: unknown) {
  if (value && typeof value === 'object' && 'started' in value && typeof value.started === 'number' && Number.isFinite(value.started))
    return value.started;
}

const publicGroups = ['public-ratings', 'search', 'movie-lookup', 'movies', 'people', 'shows', 'seasons', 'episodes'] as const;
const publicSources = new Set<string>(publicGroups);
type SnapshotGroup =
  | (typeof publicGroups)[number]
  | 'history'
  | 'movie-watched'
  | 'movie-collected'
  | 'show-watched'
  | 'show-collected'
  | 'watchlist'
  | 'favorites'
  | 'collection'
  | 'lists'
  | 'collaborations'
  | 'list-items'
  | 'ratings'
  | 'ratings-movies'
  | 'ratings-shows'
  | 'ratings-seasons'
  | 'ratings-episodes'
  | 'up-next'
  | 'stats';

export type SnapshotSource = {
  load: (signal: AbortSignal) => Promise<unknown>;
  reconcile?: (signal: AbortSignal) => Promise<void>;
};

type SnapshotRead<Value extends object> = SnapshotSource & {
  key: string;
  pages?: { key: string; first: boolean };
  parse: (value: unknown) => Value | undefined;
  stale?: (snapshot: Value, cachedAt: number) => boolean;
  error: string;
  force?: boolean;
  retention?: number;
  signal?: AbortSignal;
};

export class SnapshotInvalidated extends Error {}

/** An unusable response can invalidate page boundaries even when the network read succeeded. */
export class SnapshotValidationError extends Error {}

/** Validate the original body before publishing a reusable snapshot. */
export class ProfileSnapshots {
  private readonly owner: ProfileClients;
  private readonly requiresGrant: boolean;
  private readonly store;
  private readonly lock: string;
  private readonly prefix: string;
  private readonly revisionKey: string;
  private readonly reads = new Set<AbortController>();
  private revision = 0;
  private invalidation?: Promise<void>;

  constructor(owner: ProfileClients, source: SnapshotGroup) {
    this.owner = owner;
    this.requiresGrant = !publicSources.has(source);
    this.lock = `trakt-extension.${source}.${owner.account}`;
    this.prefix = `${source}:${owner.isStaging ? 'staging' : 'production'}:`;
    this.revisionKey = `meta:${this.prefix}revision`;
    this.store = profileCache<unknown>('trakt', owner, CacheRetention.Week, { requireOwnership: true });
  }

  async clear(clearAll?: () => Promise<unknown>) {
    this.revision += 1;
    this.reads.forEach(controller => controller.abort());
    const current = this.revision;
    if (!this.owner.auth.trakt?.access_token) {
      await clearAll?.();
      return;
    }
    this.invalidation = readWithDeadline(
      signal =>
        withStorageLock(
          this.lock,
          async () => {
            if (clearAll) await clearAll();
            else await this.store.clear(this.prefix);
            if (signal.aborted) return;
            await this.store.set(this.revisionKey, {
              key: this.revisionKey,
              cachedAt: Date.now(),
              evictAt: Number.MAX_SAFE_INTEGER,
              value: crypto.randomUUID(),
            });
          },
          signal,
        ),
      this.owner.signal,
      timeout,
    );
    await this.invalidation;
    if (this.revision === current) this.invalidation = undefined;
  }

  async invalidateAfterEdit() {
    const hadGrant = !!this.owner.auth.trakt?.access_token;
    const clearing = this.clear();
    const { revision } = this;
    try {
      await clearing;
      if (hadGrant) return;
    } catch (error) {
      if (!this.owner.signal.aborted && !(error instanceof ProfileChanged)) throw error;
    }
    // A grant can rotate in another view while the write is in flight. Only advance the original account's revision.
    await readWithDeadline(
      signal => withStorageLock(this.lock, () => invalidateStoredSnapshot(this.owner.account, this.revisionKey, signal), signal),
      new AbortController().signal,
      timeout,
    );
    if (this.revision === revision) this.invalidation = undefined;
  }

  private async storage<T>(operation: (active: AbortSignal) => Promise<T>) {
    try {
      return await readWithDeadline(signal => withStorageLock(this.lock, () => operation(signal), signal), this.owner.signal, timeout);
    } catch (error) {
      // Only public endpoints can continue without a cache after a saved grant changes.
      if ((this.requiresGrant && error instanceof ProfileChanged) || error instanceof SnapshotInvalidated || this.owner.signal.aborted) throw error;
      return undefined;
    }
  }

  private async stamp() {
    const value = (await this.store.get(this.revisionKey))?.value;
    if (value === undefined) return 'initial';
    if (typeof value === 'string') return value;
    throw new Error('Invalid snapshot revision');
  }

  /** Stop waiting immediately on eviction, even when the underlying client ignores cancellation. */
  private async request(load: (signal: AbortSignal) => Promise<unknown>, caller?: AbortSignal) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    this.reads.add(controller);
    this.owner.signal.addEventListener('abort', cancel, { once: true });
    caller?.addEventListener('abort', cancel, { once: true });
    try {
      const cancelled = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new SnapshotInvalidated()), { once: true });
      });
      return await Promise.race([load(controller.signal), cancelled]);
    } finally {
      this.reads.delete(controller);
      this.owner.signal.removeEventListener('abort', cancel);
      caller?.removeEventListener('abort', cancel);
    }
  }

  async read<Value extends object>({
    key: id,
    pages,
    load,
    reconcile,
    parse,
    stale,
    error,
    force,
    retention,
    signal,
  }: SnapshotRead<Value>): Promise<Value> {
    const { revision } = this;
    const current = () => !this.owner.signal.aborted && !signal?.aborted && revision === this.revision;
    const check = () => {
      if (signal?.aborted || this.owner.signal.aborted) throw new DOMException('Snapshot cancelled', 'AbortError');
      if (!current()) throw new SnapshotInvalidated();
    };
    const key = this.prefix + id;
    /** All page sizes for one list share the newest validated first-page request time, including across popup restarts. */
    const firstPage = pages && `${this.prefix}first:${pages.key}`;
    const firstPageVersion = async (stamp: string) => {
      if (!firstPage) return;
      const latest = await this.store.get(firstPage);
      if (latest?.type === stamp) return started(latest.value);
    };
    const ttl = Math.min(retention ?? Number.POSITIVE_INFINITY, this.owner.caches.trakt.retention ?? CacheRetention.Week);
    const requested = requestTime();
    const resolve = async () => {
      check();
      const cached = async () => {
        // A public retry must see the new revision. Failed clears still disable the stale cache.
        if (this.invalidation && !this.requiresGrant) {
          await Promise.allSettled([this.invalidation]);
          check();
        }
        if (this.invalidation) return;
        return this.storage(async () => {
          const stamp = await this.stamp();
          const entry = await this.store.get(key);
          const savedEntry: { stamp: string; previous?: number; snapshot?: Value } = { stamp, previous: started(entry?.value) };
          if (force || entry?.key !== key || entry.type !== stamp || !Number.isFinite(entry.cachedAt)) return savedEntry;
          const age = Date.now() - entry.cachedAt;
          if (age < 0 || age >= ttl || typeof entry.evictAt !== 'number' || !(entry.evictAt > Date.now())) return savedEntry;
          const boundary = await firstPageVersion(stamp);
          if (boundary !== undefined && (savedEntry.previous === undefined || savedEntry.previous < boundary)) return savedEntry;
          const snapshot = parse(entry.value);
          if (snapshot && stale?.(snapshot, entry.cachedAt)) return savedEntry;
          return { ...savedEntry, snapshot };
        });
      };
      const lookup = async () => {
        const entry = await cached();
        check();
        if (this.requiresGrant && !entry?.snapshot) await checkProfile(this.owner);
        return entry;
      };
      const saved = await lookup().catch(async cause => {
        check();
        if (!(cause instanceof ProfileGrantChanged) || !reconcile) throw cause;
        // Never replay a dispatched request or reconcile a sign-out. Release the storage lock first.
        await this.request(reconcile, signal);
        check();
        return lookup();
      });
      check();
      if (saved?.snapshot) return { snapshot: saved.snapshot, stamp: saved.stamp, version: saved.previous, cached: true };

      let snapshot: Value;
      try {
        const response = await this.request(load, signal);
        check();
        const parsed = parse(response);
        if (!parsed) throw new SnapshotValidationError(error);
        snapshot = parsed;
      } catch (cause) {
        check();
        if (saved) {
          const latest = await this.storage(() => this.stamp());
          if (latest && latest !== saved.stamp) throw new SnapshotInvalidated();
        }
        check();
        throw cause;
      }
      if (saved && ttl > 0) {
        const replacement = await this.storage(async active => {
          const stamp = await this.stamp();
          if (stamp !== saved.stamp) throw new SnapshotInvalidated();
          const existing = await this.store.get(key);
          const newer = started(existing?.value);
          // A later request in another window may already have published this snapshot.
          if (existing?.type === stamp && newer !== undefined && newer !== saved.previous && newer >= requested) {
            const latest = parse(existing.value);
            if (latest) return { snapshot: latest, version: newer };
            throw new SnapshotInvalidated();
          }
          if (active.aborted || !current()) return;
          const cachedAt = Date.now();
          if (firstPage && pages?.first) {
            const boundary = await firstPageVersion(stamp);
            if (boundary !== undefined && boundary > requested) return;
            if (active.aborted || !current()) return;
            await this.store.set(firstPage, {
              key: firstPage,
              cachedAt,
              evictAt: cachedAt + CacheRetention.Week,
              type: stamp,
              value: { started: requested },
            });
            if (active.aborted || !current()) return;
          }
          await this.store.set(key, { key, cachedAt, evictAt: cachedAt + ttl, type: stamp, value: { ...snapshot, started: requested } });
          if (!current()) await this.store.delete(key);
        });
        if (replacement) return { ...replacement, stamp: saved.stamp };
      }
      return { snapshot, stamp: saved?.stamp, version: requested };
    };
    const result = this.requiresGrant ? await readProfile(this.owner, resolve) : await resolve();
    check();
    // Another view can clear or replace this snapshot during the final account check.
    if (result.stamp) {
      const latest = await this.storage(async () => {
        if ((await this.stamp()) !== result.stamp) throw new SnapshotInvalidated();
        const entry = await this.store.get(key);
        const version = started(entry?.value);
        const boundary = await firstPageVersion(result.stamp);
        /** Never restore a superseded cache hit. Live requests in one view reconcile overlapping partial responses in the list store. */
        if (boundary !== undefined && (version === undefined || version < boundary)) {
          if ('cached' in result) throw new SnapshotInvalidated();
          return;
        }
        if (entry?.type !== result.stamp || version === undefined || (result.version !== undefined && version <= result.version)) return;
        const replacement = parse(entry.value);
        if (!replacement) throw new SnapshotInvalidated();
        return replacement;
      });
      check();
      if (latest) return latest;
    }
    return result.snapshot;
  }
}
