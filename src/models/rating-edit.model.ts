import { z } from 'zod';

import { personalRating, type PersonalRating } from './personal-page.model';
import { RatingType, type RatingKind, type ScoreInput } from './rating.model';

import type { pageMetadata } from './pagination.model';

type RatingTarget = { ids: { trakt: number } };
type Score = RatingTarget & { rating: ScoreInput; rated_at?: string };
export type RatingRequest = Partial<Record<RatingKind, Score[]>>;

type Target = { key: string; score?: PersonalRating };

const mediaKinds = { movies: 'movie', shows: 'show', seasons: 'season', episodes: 'episode' } as const;
const id = z.int().positive();
const counts = z.record(z.string(), z.int().nonnegative());
const missing = z.record(z.string(), z.array(z.looseObject({ ids: z.looseObject({ trakt: id }) })));
const added = z.strictObject({ added: counts, not_found: missing });
const removed = z.strictObject({ deleted: counts, not_found: missing });

/** Only send the selected feed. A show object may contain nested seasons that were never selected. */
function ratingAction(type: RatingKind, items: Score[], remove: boolean) {
  if (remove) {
    const query: Partial<Record<RatingKind, RatingTarget[]>> = { [type]: items.map(({ ids }) => ({ ids: { ...ids } })) };
    return { operation: 'remove' as const, query };
  }
  const query: RatingRequest = { [type]: items.map(({ ids, rating, rated_at: date }) => ({ ids: { ...ids }, rating, rated_at: date })) };
  return { operation: 'add' as const, query };
}

/** The panels edit a single feed. Only a removal can originate from the zero position of the score control. */
export function prepareRatingEdit(type: RatingKind, request: RatingRequest, remove: boolean, showId?: number) {
  const items = request[type];
  if (!items?.length || Object.values(RatingType).some(kind => kind !== type && request[kind]?.length)) {
    throw new Error('Expected ratings from one media type');
  }
  const show = type === 'seasons' || type === 'episodes' ? { ids: { trakt: id.parse(showId) } } : undefined;
  const targets = new Map<number, Target>();
  const now = new Date().toISOString();
  const media = mediaKinds[type];
  items.forEach(item => {
    const trakt = id.parse(item.ids.trakt);
    if (targets.has(trakt)) throw new Error('Duplicate rating target');
    const key = show ? `${show.ids.trakt}-${trakt}` : String(trakt);
    const { rating, rated_at = now } = item;
    const score = remove ? undefined : personalRating.parse({ type: media, show, [media]: { ids: { trakt } }, rating, rated_at });
    targets.set(trakt, { key, score });
  });
  return { type, targets, action: ratingAction(type, items, remove) };
}

export type RatingEdit = ReturnType<typeof prepareRatingEdit>;

export type RatingOutcome =
  | { status: 'confirmed'; accepted: Target[] }
  | { status: 'rejected'; accepted: Target[]; missing: z.infer<typeof missing> }
  | { status: 'unknown' };

/** A count only identifies the accepted items if the response accounts for every distinct requested ID. */
export function ratingOutcome({ type, targets, action }: RatingEdit, raw: unknown): RatingOutcome {
  const parsed = (action.operation === 'remove' ? removed : added).safeParse(raw);
  if (!parsed.success) return { status: 'unknown' };
  const result = parsed.data;
  const totals = 'deleted' in result ? result.deleted : result.added;
  const rejected = result.not_found[type] ?? [];
  const absent = new Set(rejected.map(item => item.ids.trakt));
  if (Object.entries(result.not_found).some(([group, entries]) => group !== type && entries.length)) return { status: 'unknown' };
  if (absent.size !== rejected.length || rejected.some(item => !targets.has(item.ids.trakt))) return { status: 'unknown' };
  if (Object.entries(totals).some(([kind, count]) => kind !== type && count > 0) || totals[type] !== targets.size - absent.size)
    return { status: 'unknown' };
  const accepted = Array.from(targets).flatMap(([trakt, target]) => (absent.has(trakt) ? [] : [target]));
  return absent.size ? { status: 'rejected', accepted, missing: result.not_found } : { status: 'confirmed', accepted };
}

type Page = z.infer<typeof pageMetadata>;

/** Only a consistent sequence of distinct titles can prove an existing score disappeared. */
export class RatingCoverage {
  private previous?: Page;
  private readonly seen = new Set<string>();

  include(keys: string[], meta?: Page) {
    const incomplete = new Error('Incomplete ratings response');
    const before = this.previous;
    if (
      before &&
      (!meta ||
        meta.page !== before.page + 1 ||
        meta.limit !== before.limit ||
        meta.itemCount !== before.itemCount ||
        meta.pageCount !== before.pageCount)
    )
      throw incomplete;
    if (meta && !before && meta.page !== 1) throw incomplete;
    if (meta && meta.pageCount > 1) {
      if (!keys.length || (meta.limit && meta.page < meta.pageCount && keys.length !== meta.limit)) throw incomplete;
      if (meta.limit && meta.itemCount !== undefined && Math.ceil(meta.itemCount / meta.limit) !== meta.pageCount) throw incomplete;
    }
    keys.forEach(key => {
      if (this.seen.has(key)) throw incomplete;
      this.seen.add(key);
    });
    if (meta && meta.itemCount !== undefined) {
      if (meta.page < meta.pageCount ? this.seen.size >= meta.itemCount : this.seen.size !== meta.itemCount) throw incomplete;
    }
    this.previous = meta;
  }
}
