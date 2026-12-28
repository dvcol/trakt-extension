import { z } from 'zod';

// Trakt supplies HTML data attributes. Artwork and episode metadata may be absent.
const attribute = z.string().optional();
const progressItem = z.looseObject({
  fullTitle: z.string().min(1),
  type: z.enum(['show', 'season', 'episode']),
  episodeId: attribute,
  episodeNumber: attribute,
  episodeTitle: attribute,
  episodeTypeClass: attribute,
  episodeTypeLabel: attribute,
  fanart: attribute,
  firstAired: attribute,
  logo: attribute,
  runtime: attribute,
  safe: attribute,
  screenshot: attribute,
  seasonId: attribute,
  seasonNumber: attribute,
  showId: attribute,
  topTitle: attribute,
  totalRuntime: attribute,
  url: attribute,
});

const onDeck = z.object({ data: z.array(progressItem) });
export type ProgressItem = z.infer<typeof progressItem>;

export function parseOnDeck(input: unknown) {
  return onDeck.safeParse(input).data;
}
