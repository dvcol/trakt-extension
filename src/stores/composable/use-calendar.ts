import { DateUtils } from '@dvcol/common-utils/common/date';
import { computed, getCurrentInstance, getCurrentScope, nextTick, onActivated, onDeactivated, onScopeDispose, type Ref, ref, watch } from 'vue';

import type { CalendarDirection } from './use-calendar-window';

import type { CalendarEvent } from '~/models/calendar.model';
import type { ListScrollItem, ListScrollItemTag, VirtualListRef } from '~/models/list-scroll.model';

import IconChevronDown from '~/components/icons/IconChevronDown.vue';
import IconChevronUp from '~/components/icons/IconChevronUp.vue';
import { dayKey } from '~/models/calendar-day.model';
import { calendarRows } from '~/models/calendar-occurrence.model';
import { ListScrollItemType } from '~/models/list-scroll.model';
import { Logger } from '~/services/logger.service';

type CalendarRow = {
  id: ListScrollItem['id'];
  type?: ListScrollItem['type'];
  date: Date;
  tags?: ListScrollItemTag[];
};

export type CalendarItem = CalendarRow & (CalendarEvent | { movie?: never; show?: never; episode?: never; released?: string });

export const getPlaceholder = (date: Date): CalendarItem => ({ type: ListScrollItemType.Placeholder, id: `empty:${dayKey(date)}`, date });
export const getLoadingPlaceholder = (date: Date): CalendarItem => ({ id: `loading:${dayKey(date)}`, type: ListScrollItemType.Loading, date });

export const getEmptyWeeks = ({ startDate, loading = false, days = 14 }: { startDate: Date; loading?: boolean; days?: number }): CalendarItem[] => {
  return Array.from({ length: days }, (_, index) => {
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
    return calendarRows(items, item => item.date).map(row => row.item);
  });
}

type CalendarPosition = {
  row: Pick<ListScrollItem, 'date' | 'key'>;
  offset: number;
  size: number;
  origin?: { target: VirtualListRef; index: number };
};

function anchorIndex(rows: ListScrollItem[], anchor: CalendarPosition['row']) {
  const exact = rows.findIndex(item => item.key === anchor.key);
  if (exact >= 0 || !anchor.date) return exact;

  const day = Date.parse(anchor.date.day ?? dayKey(anchor.date.current));
  let nearest = -1;
  let distance = Number.POSITIVE_INFINITY;
  rows.forEach((item, index) => {
    if (!item.date || item.loading) return;
    const delta = Math.abs(Date.parse(dayKey(item.date.current)) - day);
    if (delta < distance) {
      nearest = index;
      distance = delta;
    }
  });
  return nearest;
}

export const useCenterButton = ({ center, list, today }: { center: Ref<Date>; list: Ref<ListScrollItem[]>; today?: Ref<string> }) => {
  const centerItem = computed(() => {
    const selected = dayKey(center.value);
    return list.value.find(item => item.date && dayKey(item.date.current) === selected);
  });

  const centerIsToday = computed(() => {
    const current = centerItem.value?.date?.current;
    return !!current && dayKey(current) === (today?.value ?? dayKey(new Date()));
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
  failed,
  replacing: changingDate,
  filter,
}: {
  list: Ref<ListScrollItem[]>;
  centerItem: Ref<ListScrollItem | undefined>;
  fetchData: (mode?: CalendarDirection) => Promise<boolean | void>;
  failed?: Ref<CalendarDirection | undefined>;
  replacing?: Ref<boolean>;
  filter?: Ref<string>;
}) => {
  const listRef = ref<{ list?: VirtualListRef; scrollToAnchor?: (top: number) => void }>();
  const surface = () => listRef.value?.list;
  let revision = 0;
  let active = true;
  let filteredCenter = false;
  let pendingCenter: ListScrollItem[] | undefined;

  let lastTop = 0;
  const capture = (target: VirtualListRef, rows: ListScrollItem[], size = target.$props.itemSize): CalendarPosition | undefined => {
    const viewport = target.getScrollContainer?.();
    const top = Math.max(0, viewport?.isConnected === false ? lastTop : (viewport?.scrollTop ?? 0));
    const index = Math.min(rows.length - 1, Math.floor(top / size));
    const row = rows[index];
    if (!row || row.loading) return;
    return { row: { key: row.key, date: row.date }, offset: top - index * size, size, origin: { target, index } };
  };

  let saved: CalendarPosition | undefined;
  let replacing: { before: ListScrollItem[]; target: VirtualListRef; position?: typeof saved } | undefined;
  const restore = (position?: CalendarPosition) => {
    const target = surface();
    if (!active || !position || !target) return;
    const { row, offset, size, origin } = position;
    if (origin && origin.target !== target) return;
    const index = anchorIndex(list.value, row);
    const height = target.$props.itemSize;
    if (index < 0 || (index === origin?.index && height === size)) return;
    // WebKit can truncate a fractional row calculation one pixel below the intended offset.
    const top = index * height + (height === size ? offset : (offset * height) / size);
    if (top === target.getScrollContainer?.()?.scrollTop) return;
    if (listRef.value?.scrollToAnchor) listRef.value.scrollToAnchor(top);
    else target.scrollTo({ top });
  };

  const recenter = (behavior: ScrollBehavior = 'auto') => {
    const target = surface();
    const index = centerItem.value?.index;
    if (!active || !target || index === undefined) return;
    target.scrollTo({ top: index * target.$props.itemSize, behavior });
  };

  // A transition from the empty view can mount the list after the read has finished.
  const centerWhenReady = () => {
    if (!active || !surface() || !pendingCenter) return;
    if (pendingCenter === list.value) recenter();
    pendingCenter = undefined;
  };

  const showCenter = () => {
    filteredCenter = !!filter?.value;
    if (filteredCenter || !centerItem.value) return;
    pendingCenter = list.value;
    centerWhenReady();
  };

  const restoreView = () => {
    if (!active || !surface() || !list.value.length) return;
    if (pendingCenter) centerWhenReady();
    else restore(saved);
    saved = undefined;
  };

  if (getCurrentScope()) {
    // The chosen day may have loaded while a new search hid it.
    if (filter) {
      watch(
        filter,
        value => {
          if (!value && filteredCenter && !changingDate?.value) showCenter();
          else restoreView();
        },
        { flush: 'post' },
      );
    }
    // Capture the last visible row before a shorter response clamps the old offset.
    watch(
      [list, () => filter?.value],
      ([rows, term], [previous, priorTerm]) => {
        if (active && term !== priorTerm && !changingDate?.value && !filteredCenter) {
          // A filter with no matches unmounts the list. Keep the occurrence without retaining the old viewport.
          const target = surface();
          const position = target && capture(target, previous);
          if (position) saved = { row: position.row, offset: position.offset, size: position.size };
          // A pending prepend must capture the viewer's next scroll against the filtered rows.
          if (replacing) {
            replacing.before = rows;
            replacing.position = undefined;
          }
          return;
        }
        // A zone change can regroup existing rows before the replacement request finishes.
        const target = surface();
        if (active && target && changingDate?.value && term === priorTerm && rows.length && previous.length) {
          const position = capture(target, previous);
          nextTick(() => {
            if (changingDate.value && list.value === rows) restore(position);
          });
        }
        // A pending page can settle while every row is still filtered out.
        if (changingDate?.value || (!rows.length && !term)) saved = undefined;
        if (active && replacing?.before === previous && replacing.target === surface()) {
          replacing.position = capture(replacing.target, previous);
        }
      },
      { flush: 'sync' },
    );
    watch(
      surface,
      (target, _, cleanup) => {
        // A detached KeepAlive subtree can report zero even though the user scrolled.
        const viewport = target?.getScrollContainer?.();
        lastTop = viewport?.scrollTop ?? 0;
        const remember = () => {
          if (active && viewport) lastTop = viewport.scrollTop;
        };
        viewport?.addEventListener?.('scroll', remember, { passive: true });
        cleanup(() => viewport?.removeEventListener?.('scroll', remember));
        restoreView();
      },
      { flush: 'post' },
    );

    const itemSize = () => surface()?.$props.itemSize;
    // Read before the shorter list clamps scrollTop, then restore after layout.
    watch(
      itemSize,
      (size, previous) => {
        const target = surface();
        if (active && target && size && previous && list.value.length) saved = capture(target, list.value, previous);
      },
      { flush: 'sync' },
    );
    watch(itemSize, restoreView, { flush: 'post' });
    onScopeDispose(() => {
      revision += 1;
      active = false;
      replacing = undefined;
      pendingCenter = undefined;
      saved = undefined;
    });
  }
  if (getCurrentInstance()) {
    onDeactivated(() => {
      const target = surface();
      if (target && list.value.length) saved = capture(target, list.value);
      active = false;
    });
    onActivated(async () => {
      if (active) return;
      active = true;
      // vueuc restores its own pixel offset on activation. Apply the row adjustment last.
      await nextTick();
      restoreView();
    });
  }

  const begin = () => {
    revision += 1;
    filteredCenter = false;
    pendingCenter = undefined;
    return revision;
  };

  const reload = async () => {
    const request = begin();
    saved = undefined;
    if ((await fetchData()) === false) return;
    await nextTick();
    if (request === revision) showCenter();
  };

  const onClick = () => recenter('smooth');

  const loadAtPosition = async (direction: 'start' | 'reload') => {
    const before = list.value;
    const target = surface();
    if (!before.length || !target) return;
    const request = begin();
    const update: NonNullable<typeof replacing> = { before, target };
    replacing = update;
    try {
      if ((await fetchData(direction)) === false) return;
      await nextTick();
      if (!active || request !== revision || target !== surface()) return;
      restore(update.position ?? capture(target, update.before));
    } finally {
      if (replacing === update) replacing = undefined;
    }
  };

  const onScrollTop = () => loadAtPosition('start');
  const onScrollBottom = async () => {
    await fetchData('end');
  };
  const refresh = () => (!changingDate?.value && list.value.length && surface() ? loadAtPosition('reload') : reload());
  const retry = async () => {
    if (failed?.value === 'start') return onScrollTop();
    if (failed?.value === 'end') return onScrollBottom();
    if (failed?.value === 'reload') await refresh();
  };
  return { listRef, onClick, onScrollTop, onScrollBottom, reload, refresh, retry };
};
