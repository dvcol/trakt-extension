import { z } from 'zod';

const ids = z.object({ trakt: z.int().positive() });
const images = z.array(z.string()).nullish();
const show = z.object({
  ids,
  title: z.string().trim().min(1),
  images: z.object({ fanart: images }).nullish(),
});
const episode = z.object({
  ids,
  season: z.int().nonnegative(),
  number: z.int().nonnegative(),
  title: z.string().nullish(),
  runtime: z.int().nonnegative().nullish(),
  first_aired: z.string().nullish(),
  episode_type: z.string().nullish(),
  images: z.object({ screenshot: images }).nullish(),
});

// Trakt can return a string or null when a show has no actionable next episode.
const upNextPage = z.array(
  z.object({
    show,
    progress: z.object({ next_episode: z.union([episode, z.string(), z.null()]) }),
  }),
);
type UpNextPage = z.infer<typeof upNextPage>;
const snapshot = z.object({ data: upNextPage }).refine(({ data }) => {
  const shows = new Set<number>();
  const episodes = new Set<number>();
  return data.every(({ show: series, progress }) => {
    if (shows.has(series.ids.trakt)) return false;
    shows.add(series.ids.trakt);
    const next = progress.next_episode;
    if (!next || typeof next === 'string') return true;
    if (episodes.has(next.ids.trakt)) return false;
    episodes.add(next.ids.trakt);
    return true;
  });
});

type ProgressItem = {
  showTitle: string;
  showId?: number;
  episodeId?: number;
  episodeNumber?: number;
  seasonNumber?: number;
  episodeTitle?: string;
  episodeTypeLabel?: string;
  firstAired?: string;
  runtime?: number;
  poster?: string;
};

function artwork(path?: string) {
  if (!path) return;
  const source = path.replace(/^(?:https:)?\/\//u, '');
  if (!source || source.includes(':')) return;
  try {
    return new URL(`https://${source}`).href;
  } catch {
    // Missing artwork must not hide an episode or break the badge.
    return undefined;
  }
}

function progressRows({ data }: z.infer<typeof snapshot>) {
  const rows: ProgressItem[] = [];
  data.forEach(({ show: series, progress }) => {
    const next = progress.next_episode;
    if (!next || typeof next === 'string') return;
    rows.push({
      showTitle: series.title,
      showId: series.ids.trakt,
      episodeId: next.ids.trakt,
      episodeNumber: next.number,
      seasonNumber: next.season,
      episodeTitle: next.title ?? undefined,
      episodeTypeLabel: next.episode_type ?? undefined,
      firstAired: next.first_aired ?? undefined,
      runtime: next.runtime ?? undefined,
      poster: artwork(series.images?.fanart?.[0]) ?? artwork(next.images?.screenshot?.[0]),
    });
  });
  return rows;
}

function parseUpNext(input: unknown) {
  return snapshot.safeParse(input).data;
}

export { parseUpNext, progressRows, upNextPage, type ProgressItem, type UpNextPage };
