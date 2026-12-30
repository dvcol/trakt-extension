import type { BaseCacheOption } from '@dvcol/base-http-client';
import type { NVirtualList, VirtualListInst } from 'naive-ui';
import type { Ref } from 'vue';
import type { CustomLink } from '~/models/link.model';
import type { MediaIds, MovieSummary, ShowSummary, EpisodeSummary, SeasonSummary, PersonSummary } from '~/models/media-summary.model';
import type { PersonalList } from '~/models/personal-page.model';
import type { PosterItem } from '~/models/poster.model';
import type { ProgressSeason, ProgressEpisode } from '~/models/progress-snapshot.model';
import type { ProgressItem } from '~/models/progress.model';
import type { TagLink } from '~/models/tag.model';

export type VirtualListRef = VirtualListInst & InstanceType<typeof NVirtualList>;
export type ScrollTo = Parameters<VirtualListInst['scrollTo']>[0];
export type VirtualListProps = {
  itemSize?: number;
  visibleItemsTag?: string | ObjectConstructor;
  visibleItemsProps?: ObjectConstructor;
  paddingTop?: number;
  paddingBottom?: number;
};
export type VirtualListScrollToOptions = Parameters<VirtualListInst['scrollTo']>[0];

export type OnScroll = (listRef: Ref<VirtualListRef | undefined> | VirtualListRef) => void;
export type OnUpdated = (listRef: Ref<VirtualListRef | undefined> | VirtualListRef) => void;

export type ListScrollSourceItem = {
  id: string | number;
  type?: ListScrollItem['type'];

  movie?: MovieSummary;
  show?: ShowSummary;
  season?: SeasonSummary;
  episode?: EpisodeSummary;
  person?: PersonSummary;
  list?: PersonalList;
};

export type ListScrollItemTag = {
  i18n?: boolean | string[];
} & (TagLink & Partial<CustomLink>);

export type EpisodeProgress = ProgressEpisode & {
  date?: Date;
};

export type SeasonProgress = Omit<ProgressSeason, 'episodes'> & {
  episodes: EpisodeProgress[];
  date?: Date;
  percentage: number;
  finished: boolean;
};

export const isSeasonProgress = (_progress?: ShowProgress | SeasonProgress | EpisodeProgress): _progress is SeasonProgress => {
  return !!_progress && 'episodes' in _progress;
};

export const ShowProgressType = {
  Collection: 'collection',
  Watched: 'watched',
} as const;

export type ShowProgressTypes = (typeof ShowProgressType)[keyof typeof ShowProgressType];

export type ShowProgress = {
  aired: number;
  completed: number;
  id: string | number;
  type: ShowProgressTypes;
  date?: Date;
  seasons: SeasonProgress[];
  percentage: number;
  finished: boolean;
  lastAired?: SeasonProgress;
};

export const ListScrollItemType = {
  Movie: 'movie',
  Show: 'show',
  Season: 'season',
  Episode: 'episode',
  Person: 'person',
  List: 'list',
  Loading: 'loading',
  LoadMore: 'load-more',
  AllLoaded: 'all-loaded',
  Placeholder: 'placeholder',
} as const;

export type ListScrollItemTypes = (typeof ListScrollItemType)[keyof typeof ListScrollItemType];

export const isEpisodeOrMovie = (type?: ListScrollItemTypes): type is 'episode' | 'movie' => !!type && ['episode', 'movie'].includes(type);

export type ListScrollItemMeta<T = { [key: string]: unknown }> = {
  source: ListScrollSourceItem | ProgressItem;
  historyRow?: boolean;
  ids: {
    [key: string]: Partial<MediaIds> | undefined;
  };
  released?: {
    movie: MovieSummary['released'];
    show: ShowSummary['first_aired'];
    season: SeasonSummary['first_aired'];
    episode: EpisodeSummary['first_aired'];
  };
  genres?: string[];
  number?: {
    season?: number;
    episode?: number;
  };
} & T;

export type AnchorLinkUrl = {
  href?: string;
  label?: string;
  onClick?: (event: MouseEvent, link: { url?: string; label?: string }) => void;
};

export type RowHighlight = {
  source: 'pointer' | 'focus';
  date: Readonly<Ref<Date | undefined>>;
  active: boolean;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- meta is intentionally weakly typed
export type ListScrollItem<T extends Record<string, any> = ListScrollItemMeta> = Omit<PosterItem, 'type'> & {
  id: string | number;
  index: number;
  key: string;

  type?: ListScrollItemTypes;
  typeLink?: AnchorLinkUrl;
  title?: string;
  titleLink?: AnchorLinkUrl;
  content?: string;
  contentLink?: AnchorLinkUrl;
  tags?: ListScrollItemTag[];

  progress?: ShowProgress;
  progressRef?: Ref<ShowProgress | undefined>;
  getProgressQuery?: () => { id: string | number | undefined; cacheOptions?: BaseCacheOption };

  meta?: T;

  loading?: boolean;
  date?: {
    previous?: Date;
    current: Date;
    /** The day shown before a time zone change can differ from the current local date. */
    day?: string;
    next?: Date;
    sameDayAsPrevious?: boolean;
    sameDayAsNext?: boolean;
  };
};
