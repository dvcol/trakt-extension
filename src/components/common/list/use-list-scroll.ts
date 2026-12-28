import { TraktEpisodeType, type TraktEpisodeTypes } from '@dvcol/trakt-http-client/models';

import { computed, isRef, ref, watch } from 'vue';

import type { Ref } from 'vue';

import type { ListScrollItem, ListScrollItemTag, ListScrollSourceItem, OnScroll, OnUpdated } from '~/models/list-scroll.model';

import type { StorePagination } from '~/models/pagination.model';

import { usePanelItem } from '~/components/common/panel/use-panel-item';
import { calendarRows } from '~/models/calendar-occurrence.model';
import { CustomLinkView, isAliasScope, isCustomLinkScope } from '~/models/link.model';
import { ListScrollItemType } from '~/models/list-scroll.model';

import { episodeIndex } from '~/models/media-summary.model';
import { Logger } from '~/services/logger.service';
import { RouterService } from '~/services/router.service';
import { ResolveExternalLinks } from '~/settings/external.links';
import { type ImageQuery } from '~/stores/data/image.store';
import { resolveLinkUrl, useLinksStore } from '~/stores/settings/links.store';
import { useI18n } from '~/utils/i18n.utils';

export type ListScrollSourceItemWithDate<T extends string> = ListScrollSourceItem & Partial<Record<T, string | number | Date>>;

export const getTitle = (media: Pick<ListScrollSourceItem, 'person' | 'movie' | 'episode' | 'show'>): ListScrollItem['title'] => {
  if (!media) return;
  if (media.person) return media.person.name;
  if (media.movie) return media.movie.title;
  if (!media.episode) return media.show?.title;
  return media.episode.title;
};

export const getContent = (media: Pick<ListScrollSourceItem, 'movie' | 'episode' | 'show'>): ListScrollItem['content'] => {
  if (!media) return;
  if (media.movie) return media.movie.year?.toString();
  if (!media.episode) return media.show?.year?.toString();
  return media.show?.title;
};

export const getType = (media: ListScrollSourceItem): ListScrollItem['type'] => {
  if (!media) return;
  if ('movie' in media) return ListScrollItemType.Movie;
  if ('episode' in media) return ListScrollItemType.Episode;
  if ('season' in media) return ListScrollItemType.Season;
  if ('show' in media) return ListScrollItemType.Show;
  if ('person' in media) return ListScrollItemType.Person;
};

export const getDate = <D extends string, T extends ListScrollSourceItemWithDate<D>>(
  media: T,
  array: T[],
  index: number,
  dateFn?: D | ((item: T) => ListScrollSourceItemWithDate<D>[D]),
): ListScrollItem['date'] => {
  if (!media || !dateFn) return;
  const read = (item?: T) => item && (typeof dateFn === 'function' ? dateFn(item) : item[dateFn]);
  const _date = read(media);
  if (!_date) return;
  const date: ListScrollItem['date'] = { current: new Date(_date) };
  if (date.current.toString() === 'Invalid Date') return;
  const previous = read(array[index - 1]);
  if (index > 0 && previous) date.previous = new Date(previous);
  const next = read(array[index + 1]);
  if (next) date.next = new Date(next);
  date.sameDayAsPrevious = date.previous?.toLocaleDateString() === date.current?.toLocaleDateString();
  date.sameDayAsNext = date.next?.toLocaleDateString() === date.current?.toLocaleDateString();
  return date;
};

const isMediaType = (type: ListScrollItem['type']): type is 'movie' | 'show' | 'season' | 'episode' | 'person' =>
  type === ListScrollItemType.Movie ||
  type === ListScrollItemType.Show ||
  type === ListScrollItemType.Season ||
  type === ListScrollItemType.Episode ||
  type === ListScrollItemType.Person;

export const getPosterQuery = (item: ListScrollSourceItem, type: ListScrollItem['type']): ListScrollItem['getPosterQuery'] => {
  if (!item || !type) return () => undefined;
  if (type === ListScrollItemType.Placeholder) return () => undefined;
  if (!isMediaType(type)) return () => undefined;
  const _type = ['show', 'episode', 'season'].includes(type) ? 'show' : type;
  const media = item[_type];
  if (!media?.ids.tmdb) return () => undefined;
  const query: ImageQuery = {
    type,
    id: media.ids.tmdb,
    season: item?.episode?.season ?? item.season?.number,
    episode: item?.episode?.number,
  };
  return () => query;
};

export const getProgressQuery = (item: ListScrollSourceItem): ListScrollItem['getProgressQuery'] => {
  const showId = item.show?.ids.trakt;
  if (!showId) return;
  return () => ({
    id: showId,
  });
};

let i18n: ReturnType<typeof useI18n>;

const getI18n = () => {
  if (!i18n) i18n = useI18n('common');
  return i18n;
};

const i18nEpisode = () => getI18n()('episode', 'common', 'tag');
const i18nSeason = () => getI18n()('season', 'common', 'tag');
const openInEpisode = () => getI18n()('open_episode_in_trakt', 'common', 'tooltip');
const openInSeason = () => getI18n()('open_season_in_trakt', 'common', 'tooltip');

const getEpisodeTypeTag = (episode: ListScrollSourceItem['episode']): ListScrollItemTag | undefined => {
  if (!episode) return;
  const type = 'episode_type' in episode ? episode.episode_type : undefined;
  let premiere: TraktEpisodeTypes | null = null;
  let color: ListScrollItemTag['type'] = 'primary';
  // let finale: TraktEpisodeTypes;
  if (type === TraktEpisodeType.SeriesPremiere || (episode.season === 1 && episode.number === 1)) {
    premiere = TraktEpisodeType.SeriesPremiere;
  } else if (type === TraktEpisodeType.MidSeasonPremiere) {
    premiere = TraktEpisodeType.MidSeasonPremiere;
    color = 'info';
  } else if (type === TraktEpisodeType.SeasonPremiere || episode.number === 1) {
    premiere = TraktEpisodeType.SeasonPremiere;
  }

  if (premiere) {
    return {
      label: premiere,
      i18n: ['common', 'tag'],
      type: color,
      bordered: false,
    };
  }
  if (!type) return;

  let finale: TraktEpisodeTypes | null = null;
  if (type === TraktEpisodeType.SeriesFinale) {
    finale = TraktEpisodeType.SeriesFinale;
    color = 'error';
  } else if (type === TraktEpisodeType.MidSeasonFinale) {
    finale = TraktEpisodeType.MidSeasonFinale;
    color = 'info';
  } else if (type === TraktEpisodeType.SeasonFinale) {
    finale = TraktEpisodeType.SeasonFinale;
    color = 'error';
  }

  if (!finale) return;
  return {
    label: finale,
    i18n: ['common', 'tag'],
    type: color,
    bordered: false,
  };
};

export const getTags = (
  source: Pick<ListScrollSourceItem, 'episode' | 'season' | 'show' | 'movie'>,
  { type, title, content, meta }: Partial<ListScrollItem>,
): ListScrollItem['tags'] => {
  const tags: ListScrollItem['tags'] = [];
  if (type === 'episode' && source.episode?.ids?.trakt && episodeIndex(source.episode.season) && episodeIndex(source.episode.number)) {
    tags.push({
      label: `${i18nSeason()} ${source.episode.season.toString().padStart(2, '0')} ${i18nEpisode()} ${source.episode.number
        .toString()
        .padStart(2, '0')}`,
      title: openInEpisode(),
      type: 'warning',
      bordered: true,
      url: ResolveExternalLinks.search({
        type: 'episode',
        source: 'trakt',
        id: source.episode.ids.trakt,
      }),
    });

    const typeTag = getEpisodeTypeTag(source.episode);
    if (typeTag) tags.push(typeTag);
  } else if (type === 'season' && source.season?.ids?.trakt && episodeIndex(source.season.number)) {
    tags.push({
      label: `${i18nSeason()} ${source.season.number.toString().padStart(2, '0')}`,
      title: openInSeason(),
      type: 'warning',
      bordered: true,
      url: ResolveExternalLinks.search({
        type: 'season',
        source: 'trakt',
        id: source.season.ids.trakt,
      }),
    });
  }

  if (type && isCustomLinkScope(type)) {
    const { getAlias, getLinks } = useLinksStore();

    const series = type === 'episode' || type === 'season';
    const scope = series ? 'show' : type;
    const mediaId = meta?.ids?.[scope]?.trakt;
    let alias: string | undefined;
    if (mediaId && isAliasScope(scope)) alias = getAlias(scope, String(mediaId)) || undefined;
    alias ??= source.show?.title ?? source.movie?.title ?? (series ? content : undefined);

    getLinks({ scope: type, view: CustomLinkView.List, genres: meta?.genres })?.forEach(link => {
      const url = resolveLinkUrl(link.url, {
        ...meta?.ids?.[type],
        alias,
        season: meta?.number?.season,
        episode: meta?.number?.episode,
        title,
      });
      if (!url) return;
      tags.push({
        ...link,
        url,
        iconImgProps: { disabled: true },
      });
    });
  }

  return tags;
};

export const getContentLink = (item: Pick<ListScrollSourceItem, 'show' | 'type'>): ListScrollItem['contentLink'] => {
  if (!item?.type || !item.show?.ids?.trakt) return;
  if (![ListScrollItemType.Show, ListScrollItemType.Episode].map(String).includes(item.type)) return;
  return {
    onClick: event => {
      event.preventDefault();
      event.stopPropagation();
      usePanelItem(RouterService.router).onItemClick({ type: 'show', id: item.show!.ids.trakt, force: event.shiftKey });
    },
  };
};

/** Search IDs are per media type. For history and lists the ID already belongs to the entry. */
function distinctEntries<T extends ListScrollSourceItem>(items: T[]) {
  const seen = new Set<string>();
  const entries: { key: string; item: T }[] = [];
  items.forEach(item => {
    const type = item.type ?? getType(item);
    const entry = `${type}:${item.id}`;
    if (seen.has(entry)) return;
    seen.add(entry);
    // A watchlist entry ID can also be the media ID of a different collection item.
    const media = isMediaType(type) && item[type]?.ids?.trakt;
    entries.push({ key: media ? `${entry}:${media}` : entry, item });
  });
  return entries;
}

export const computeNewArray = <T extends ListScrollSourceItemWithDate<D>, D extends string | never = never>(
  array: T[],
  dateFn?: D | ((item: T) => T[D]),
): ListScrollItem[] => {
  const valid = array.filter(item => Boolean(item?.id));
  if (valid.length !== array.length) Logger.error('Skipped rows without IDs', { count: array.length - valid.length });
  const rows = dateFn === 'date' ? calendarRows(valid, item => item[dateFn]) : distinctEntries(valid);
  const items = rows.map(row => row.item);
  return rows.map(({ item, key }, index) => {
    const _item: ListScrollItem = {
      ...item,
      index,
      key,
      loading: (typeof item.id === 'number' && item.id < 0) || item.type === ListScrollItemType.Loading,
    };

    if (!_item.type) _item.type = getType(item);
    if (!_item.title) _item.title = getTitle(item);
    if (!_item.content) _item.content = getContent(item);
    if (!_item.contentLink) _item.contentLink = getContentLink(_item);
    if (!_item.posterRef) _item.posterRef = ref<string>();
    if (!_item.getPosterQuery) _item.getPosterQuery = getPosterQuery(item, _item.type);
    if (!_item.getProgressQuery) _item.getProgressQuery = getProgressQuery(item);

    _item.date = getDate(item, items, index, dateFn);
    _item.meta = {
      source: item,
      historyRow: dateFn === 'watched_at',
      ids: {
        movie: item.movie?.ids,
        show: item.show?.ids,
        season: item.season?.ids,
        episode: item.episode?.ids,
        person: item.person?.ids,
      },
      released: {
        movie: item.movie?.released,
        show: item.show?.first_aired,
        season: item.season?.first_aired,
        episode: item.episode?.first_aired,
      },
      genres: item.show?.genres ?? item.movie?.genres,
    };

    if (_item.type === 'episode' || _item.type === 'season') {
      _item.meta!.number = {
        season: item.episode?.season ?? item.season?.number,
        episode: item.episode?.number,
      };
    }

    if (!_item.tags) _item.tags = getTags(item, _item);

    return _item;
  });
};

export const useListScroll = <T extends ListScrollSourceItemWithDate<D>, D extends string | never = never>(
  items: Ref<T[]>,
  dateFn?: D | ((item: T) => T[D]),
): Ref<ListScrollItem[]> => {
  return computed<ListScrollItem[]>(() => {
    const array = items.value;
    if (!array.length) return [];
    return computeNewArray(array, dateFn);
  });
};

export const useBufferedListScroll = <T extends ListScrollSourceItemWithDate<D>, D extends string | never = never>(
  items: Ref<T[]>,
  dateFn?: D | ((item: T) => T[D]),
  paused: Ref<boolean> = ref(false),
): {
  paused: Ref<boolean>;
  list: Ref<ListScrollItem[]>;
} => {
  const list: Ref<ListScrollItem[]> = useListScroll(items, dateFn);
  let previous: ListScrollItem[] = [];
  watch([list, paused], () => {
    if (paused.value) return;
    previous = list.value;
  });

  return {
    paused,
    list: computed<ListScrollItem[]>(() => {
      if (paused.value) return previous;
      return list.value;
    }),
  };
};

export const useListScrollEvents = (
  callback: (query: { page: number }) => Promise<unknown>,
  {
    data,
    pagination,
    loading,
    belowThreshold,
    active,
  }: {
    data: Ref<ListScrollItem[]>;
    pagination: Ref<StorePagination>;
    loading: Ref<boolean>;
    belowThreshold?: Ref<boolean>;
    active?: Ref<boolean>;
  },
) => {
  const onScroll: OnScroll = async listRef => {
    const _listRef = isRef(listRef) ? listRef.value : listRef;
    const last = data.value.at(-1);
    if (!last) return;
    const { key } = last;
    const appended = await callback({
      page: pagination.value?.page ? pagination.value.page + 1 : 0,
    });
    if (appended === false || active?.value === false || !data.value.some(item => item.key === key)) return;
    _listRef?.scrollTo({ key, debounce: true });
  };

  const onLoadMore = async () =>
    callback({
      page: pagination.value?.page ? pagination.value.page + 1 : 0,
    });

  /**
   * This is a workaround for the onUpdated lifecycle hook not triggering when wrapped in transition.
   * It fires when the list is updated and checks if the list is scrolled to the bottom to trigger the next page load.
   */
  const onUpdated: OnUpdated = listRef => {
    const _listRef = isRef(listRef) ? listRef.value : listRef;
    const { scrollHeight, clientHeight } = _listRef?.$el?.firstElementChild ?? {};
    // If  already loading we don't trigger
    if (loading.value) return;
    // If the list is not scrolled to the bottom we don't trigger
    if (scrollHeight !== clientHeight) return;
    // If the list is not below the threshold we don't trigger
    if (belowThreshold?.value === false) return;
    // If the view is not currently active we don't trigger
    if (active?.value === false) return;

    return onLoadMore();
  };

  return { onScroll, onUpdated, onLoadMore };
};

export const addAllLoaded = (items: Ref<ListScrollItem[]>, pagination: Ref<StorePagination>) => {
  return computed(() => {
    const array = items.value;
    if (!array.length) return array;
    const { page, pageCount } = pagination.value ?? {};
    if (page && pageCount && page < pageCount) return array;
    // If the last item is already an all loaded item we return the array as is
    if (array[array.length - 1].type === ListScrollItemType.AllLoaded) return array;
    const type = ListScrollItemType.AllLoaded;
    const index = items.value.length;
    // All loaded should be unique so id and key are based on the type
    const allLoaded: ListScrollItem = { id: type, type, index, key: type };
    return [...array, allLoaded];
  });
};

export const addLoadMore = (items: Ref<ListScrollItem[]>, pagination: Ref<StorePagination>, search: Ref<string>): Ref<ListScrollItem[]> => {
  return computed(() => {
    const array = items.value;
    if (!array.length) return array;
    // If there is no search value we add the all loaded item or return the array as is
    if (!search.value) return addAllLoaded(items, pagination).value;
    const { page, pageCount } = pagination.value ?? {};
    // If we are on the last page or an un-paginated view we add the all loaded item or return the array as is
    if (!page || !pageCount || page === pageCount) return addAllLoaded(items, pagination).value;
    // If the last item is already a load more item we return the array as is
    if (array[array.length - 1].type === ListScrollItemType.LoadMore) return array;
    const type = ListScrollItemType.LoadMore;
    const index = items.value.length;
    // Load more should be unique so id and key are based on the type
    const loadMore: ListScrollItem = { id: type, type, index, key: type };
    return [...array, loadMore];
  });
};
