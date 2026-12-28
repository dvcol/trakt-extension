import { randomHex } from '@dvcol/common-utils';
import { DateUtils } from '@dvcol/common-utils/common/date';
import { computed, nextTick, type Ref, ref, watch } from 'vue';

import type { TraktCalendarMovie, TraktCalendarShow } from '@dvcol/trakt-http-client/models';
import type { ListScrollItem, ListScrollItemTag, VirtualListRef, VirtualListScrollToOptions } from '~/models/list-scroll.model';

import IconChevronDown from '~/components/icons/IconChevronDown.vue';
import IconChevronUp from '~/components/icons/IconChevronUp.vue';
import { dayKey } from '~/models/calendar-day.model';
import { ListScrollItemType } from '~/models/list-scroll.model';
import { Logger } from '~/services/logger.service';
import { defaultDebounceLoadingDelay } from '~/utils/store.utils';

export type CalendarItem = (TraktCalendarShow | TraktCalendarMovie | Record<never, never>) & {
  id: ListScrollItem['id'];
  type?: ListScrollItem['type'];
  date: Date;
  tags?: ListScrollItemTag[];
};

export const CalendarPlaceholder: Partial<CalendarItem> = {
  id: 'empty',
  type: ListScrollItemType.Placeholder,
} as const;

export const getPlaceholder = (date: Date) => ({ ...CalendarPlaceholder, id: `empty-${date.getTime()}-${randomHex(4)}`, date }) as CalendarItem;
export const getLoadingPlaceholder = (date: Date) =>
  ({ ...getPlaceholder(date), id: `loading-${date.getTime()}-${randomHex(4)}`, type: ListScrollItemType.Loading }) as CalendarItem;

export const getEmptyWeeks = ({ startDate, loading = false, days = 14 }: { startDate: Date; loading?: boolean; days?: number }): CalendarItem[] => {
  return Array(days)
    .fill(CalendarPlaceholder)
    .map((_, index) => {
      const date = DateUtils.next(index, startDate);
      return loading ? getLoadingPlaceholder(date) : getPlaceholder(date);
    });
};

/** Generate one bucket per requested day. Response dates never control the amount of padding. */
export function spaceDate(data: CalendarItem[], { startDate, endDate, days }: { startDate: Date; endDate: Date; days: number }): CalendarItem[] {
  if (!Number.isSafeInteger(days) || days <= 0 || !Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime())) return [];
  const lastDay = dayKey(endDate);
  const buckets = new Map<string, { date: Date; items: CalendarItem[] }>();
  for (let offset = 0; offset < days; offset += 1) {
    const date = DateUtils.next(offset, startDate);
    const key = dayKey(date);
    if (key > lastDay) break;
    buckets.set(key, { date, items: [] });
  }

  let skipped = 0;
  data.forEach(item => {
    const bucket = item?.date instanceof Date && Number.isFinite(item.date.getTime()) ? buckets.get(dayKey(item.date)) : undefined;
    if (bucket) bucket.items.push(item);
    else skipped += 1;
  });
  if (skipped) Logger.warn('Skipped calendar entries with invalid or out-of-range dates', { count: skipped });
  return Array.from(buckets.values()).flatMap(({ date, items }) => {
    if (!items.length) return [getPlaceholder(date)];
    return items.sort((left, right) => left.date.getTime() - right.date.getTime());
  });
}

export const useCenterButton = ({ center, list }: { center: Ref<Date>; list: Ref<ListScrollItem[]> }) => {
  const centerItem = computed(() => {
    return list.value.find(item => item.date?.current.toLocaleDateString() === center.value.toLocaleDateString());
  });

  const centerIsToday = computed(() => {
    return centerItem.value?.date?.current.toLocaleDateString() === new Date().toLocaleDateString();
  });

  const scrolledOut = ref(false);
  const scrolledDown = ref(true);
  const onScrollIntoOutOfView = (_scrolled: boolean, _itemRef?: HTMLDivElement) => {
    scrolledOut.value = _scrolled;
    if (!_scrolled || !_itemRef) return;
    scrolledDown.value = _itemRef.getBoundingClientRect().top > 0;
  };
  const recenterIcon = computed(() => (scrolledDown.value ? IconChevronDown : IconChevronUp));

  return { centerItem, centerIsToday, scrolledOut, onScrollIntoOutOfView, recenterIcon };
};

export const useCalendar = ({
  list,
  centerItem,
  fetchData,
  itemSize = 145,
  placeholders = 1,
}: {
  list: Ref<ListScrollItem[]>;
  centerItem: Ref<ListScrollItem | undefined>;
  fetchData: (mode?: 'start' | 'end' | 'reload') => Promise<unknown>;
  itemSize?: number;
  placeholders?: number;
}) => {
  const listRef = ref<{ list: VirtualListRef }>();
  const scrollTo = (options?: VirtualListScrollToOptions, index = centerItem.value?.index) => {
    if (index === undefined) return;
    if (!listRef.value?.list) return;

    listRef.value?.list.scrollTo({
      top: index * itemSize,
      debounce: true,
      ...options,
    });
  };

  const reload = async () => {
    const promise = fetchData();
    // watch for loading changes and recenter
    const unsub = watch(list, async () => scrollTo());
    await promise;
    scrollTo();
    unsub();
  };

  const onClick = () => scrollTo({ behavior: 'smooth' });

  const onScrollTop = async () => {
    const first = list.value[0];
    const fetching = fetchData('start');

    // offset the scroll by 1 item if a placeholder is added
    let placeholder = 0;
    const timeout = setTimeout(() => {
      listRef.value?.list.scrollTo({ top: itemSize, debounce: true });
      placeholder = placeholders;
    }, defaultDebounceLoadingDelay); // default debounceLoading delay

    await fetching;

    clearTimeout(timeout);
    const currentScrollTop = listRef.value?.list?.$el?.firstElementChild?.scrollTop ?? 0;
    await nextTick();
    listRef.value?.list.scrollTo({
      top: currentScrollTop + (list.value.findIndex(item => item.id === first.id) - placeholder) * itemSize,
      debounce: true,
    });
  };

  const onScrollBottom = async () => {
    await fetchData('end');
  };
  return { listRef, onClick, onScrollTop, onScrollBottom, reload };
};
