import { z } from 'zod';

import type { ListScrollItem } from '~/models/list-scroll.model';

import { compareInstants } from '~/utils/date.utils';

const timestamp = z.iso.datetime({ offset: true });
export const checkinConflict = z.object({ expires_at: timestamp });
const session = {
  action: z.enum(['checkin', 'scrobble']),
  started_at: timestamp,
  expires_at: timestamp,
};
const ids = z.looseObject({ trakt: z.int().positive() });
const title = z.looseObject({ ids, title: z.string().refine(value => value.trim().length > 0), year: z.int().nullish() });
const episode = z.looseObject({
  ids,
  season: z.int().nonnegative(),
  number: z.int().nonnegative(),
  title: z.string().nullish(),
});

/** Validate the fields used for display, navigation and cancellation while preserving extended details. */
const watchingSnapshot = z
  .discriminatedUnion('type', [
    z.looseObject({ ...session, type: z.literal('movie'), movie: title }),
    z.looseObject({ ...session, type: z.literal('episode'), show: title, episode }),
  ])
  .refine(value => Date.parse(value.expires_at) > Date.parse(value.started_at), 'Watching must have a positive duration');

type Watching = z.infer<typeof watchingSnapshot>;
export { watchingSnapshot, type Watching };

// A check-in selects exactly one title. Only the Trakt ID from the displayed item belongs in the request.
const checkinMedia = z.object({ ids: z.object({ trakt: z.int().positive() }) });
const checkinOptions = {
  sharing: z.strictObject({ twitter: z.boolean().optional(), tumblr: z.boolean().optional(), mastodon: z.boolean().optional() }).optional(),
  message: z.string().optional(),
};
export const checkinRequest = z.union([
  z.strictObject({ movie: checkinMedia, ...checkinOptions }),
  z.strictObject({ episode: checkinMedia, ...checkinOptions }),
]);
export type CheckinIds = z.infer<typeof checkinMedia>['ids'];
export type CheckinPayload = z.infer<typeof checkinRequest>;

type ViewingMedia = {
  type: 'movie' | 'episode';
  ids?: { trakt: number };
  showId?: string | number;
  seasonNumber?: number;
  episodeNumber?: number;
};

/** A History record ID or list position can coincide with a different media ID. */
export function listCheckinQuery(item?: ListScrollItem) {
  if (!item || item.loading || (item.type !== 'movie' && item.type !== 'episode')) return;
  const id = item.meta?.ids?.[item.type]?.trakt;
  if (!id) return;
  return {
    type: item.type,
    ids: { trakt: id },
    showId: item.meta?.ids?.show?.trakt,
    seasonNumber: item.meta?.number?.season,
    episodeNumber: item.meta?.number?.episode,
  };
}

/** An inconsistent episode must not offer either cancellation or a replacement check-in. */
export function viewingMatch(active?: Watching, media?: ViewingMedia) {
  if (!active || !media || media.type !== active.type || !media.ids?.trakt) return 'other';
  if (active.type === 'movie') return active.movie.ids.trakt === media.ids.trakt ? 'current' : 'other';
  if (active.episode.ids.trakt !== media.ids.trakt) return 'other';
  if (media.showId !== undefined && String(media.showId) !== String(active.show.ids.trakt)) return 'conflict';
  if (media.seasonNumber !== undefined && media.seasonNumber !== active.episode.season) return 'conflict';
  if (media.episodeNumber !== undefined && media.episodeNumber !== active.episode.number) return 'conflict';
  return 'current';
}

/** Capture scalar identity before a poll or an in-place update can change the displayed record. */
export function viewingTarget(viewing: Watching) {
  const { type, action, started_at, expires_at } = viewing;
  const id = type === 'movie' ? viewing.movie.ids.trakt : viewing.episode.ids.trakt;
  const showId = type === 'episode' ? viewing.show.ids.trakt : undefined;
  const seasonNumber = type === 'episode' ? viewing.episode.season : undefined;
  const episodeNumber = type === 'episode' ? viewing.episode.number : undefined;
  return { type, id, showId, seasonNumber, episodeNumber, action, started_at, expires_at };
}

type ViewingTarget = ReturnType<typeof viewingTarget>;
export type PlaybackCommand = { account: string; signal: AbortSignal };
export type RefreshProgress = () => Promise<unknown>;
export type Cancellation = {
  account: string;
  target: ViewingTarget;
  ownsSession: () => boolean;
  current: () => boolean;
  withReplacement?: <Result>(signal: AbortSignal, submit: () => Promise<Result>) => Promise<Result | undefined>;
};

/** Equivalent timestamps can have different offsets. A new play of the same title still needs a new confirmation. */
export function matchesViewing(target: ViewingTarget, viewing?: Watching) {
  if (!viewing || Date.parse(target.expires_at) <= Date.now()) return false;
  const active = viewingTarget(viewing);
  return (
    target.type === active.type &&
    target.id === active.id &&
    target.showId === active.showId &&
    target.seasonNumber === active.seasonNumber &&
    target.episodeNumber === active.episodeNumber &&
    target.action === active.action &&
    compareInstants(target.started_at, active.started_at) === 0 &&
    compareInstants(target.expires_at, active.expires_at) === 0
  );
}
