import { DateUtils } from '@dvcol/common-utils/common/date';
import { computed, onScopeDispose, reactive, ref, shallowRef, watch, type Ref } from 'vue';

import { calendarZone, midnight, useCalendarSelection } from './use-calendar-selection';

import { dayKey, localCalendarWindow, releaseDay } from '~/models/calendar-day.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { CalendarRevision, CalendarRevisionChanged } from '~/services/trakt/calendar-cache';
import { type CalendarItem, getEmptyWeeks, spaceDate } from '~/stores/composable/use-calendar';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { defaultDebounceLoadingDelay } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

type CalendarEdge = 'start' | 'end';
type CalendarDirection = CalendarEdge | 'reload';
type Interval = { startDate: Date; endDate: Date; days: number; revision?: CalendarRevision };
type Page = { start: string; days: number; zone: string; rows: CalendarItem[] };
type Options = {
  source: 'calendar' | 'releases';
  weeks: Ref<number>;
  canRead?: () => boolean;
  read: (range: Interval, signal: AbortSignal, retry: boolean) => Promise<CalendarItem[]>;
};

const pageTimeout = 30000;

/** A page owns [start, end). Its rows and both boundaries enter the committed window together. */
function useCalendarWindow({ source, weeks, read, canRead }: Options) {
  const days = computed(() => weeks.value * 14);
  const replacing = ref(false);
  const { apply, zone, ...selection } = useCalendarSelection(replace);
  const initial = computed(() => midnight(DateUtils.weeks.previous(weeks.value, selection.center.value)));
  const pages = shallowRef<Page[]>([]);
  /** Keep the original civil bounds even when the new zone's refresh fails. */
  const retained = computed(() => {
    const [page] = pages.value;
    if (!page) return;
    const moved = page.zone !== zone.value;
    // Some zones skipped an entire date. Never shift the retained page to a different start.
    const start = releaseDay(page.start);
    if (!start) return;
    const length = page.days * pages.value.length;
    return { first: start, end: midnight(DateUtils.next(length, start)), length, moved };
  });
  const first = computed(() => retained.value?.first ?? initial.value);
  const after = computed(() => retained.value?.end ?? DateUtils.next(days.value, initial.value));
  // A date picker or another consumer can mutate a Date. Keep private cursors separate.
  const startCalendar = computed(() => new Date(first.value));
  const endCalendar = computed(() => new Date(after.value));
  const pending = ref<CalendarDirection>();
  const delayed = ref(false);
  const loading = computed(() => pending.value !== undefined);
  const progress = computed(() => (delayed.value ? pending.value : undefined));
  // Succeeding at one edge should not dismiss the other edge’s retry.
  const failures = ref<CalendarDirection[]>([]);
  const failed = computed(() => failures.value.at(-1));
  const errors = reactive<ErrorDictionary>({});
  ErrorService.registerDictionary(source, errors);

  let lifetime = new AbortController();
  let current: { done: Promise<true | undefined>; queued?: symbol } | undefined;
  if (canRead) {
    watch(
      canRead,
      ready => {
        if (current) current.queued = undefined;
        // A filter can take effect in the same tick as a pick and prevent its first load.
        if (ready && replacing.value && !loading.value && !failed.value) apply();
      },
      { flush: 'sync' },
    );
  }
  onScopeDispose(() => lifetime.abort());

  /** Detach pending work before changing the profile or query. */
  const cancel = () => {
    lifetime.abort();
    lifetime = new AbortController();
    current = undefined;
    pending.value = undefined;
    delayed.value = false;
  };

  function replace() {
    cancel();
    replacing.value = true;
    failures.value = [];
    clearProxy(errors);
  }

  const reset = () => {
    replace();
    pages.value = [];
  };

  const rows = computed(() => {
    const range = retained.value;
    if (!range) return [];
    const committed = pages.value.flatMap(page => page.rows);
    if (!range.moved) return committed;

    // An episode can cross a page boundary. Rebuild the whole retained interval from the original events.
    const events: CalendarItem[] = [];
    committed.forEach(item => {
      if ('episode' in item && item.episode) events.push(item);
      else if ('released' in item && item.released) {
        const date = releaseDay(item.released);
        if (date) events.push({ ...item, date });
      }
    });
    return spaceDate(events, { startDate: range.first, endDate: DateUtils.previous(1, range.end), days: range.length });
  });
  const items = computed(() => {
    if (!delayed.value) return rows.value;
    // Keep the viewer’s anchor fixed until the earlier page is committed.
    if (pending.value === 'start') return rows.value;
    if (pending.value === 'end') return [...rows.value, ...getEmptyWeeks({ startDate: after.value, days: days.value, loading: true })];
    if (!pages.value.length) return getEmptyWeeks({ startDate: initial.value, days: days.value, loading: true });
    return rows.value;
  });

  /** Reload the same page intervals, including any earlier prepends. */
  function starts(mode: CalendarDirection) {
    if (mode === 'start') return [DateUtils.previous(days.value, first.value)];
    if (mode === 'end') return [after.value];
    if (replacing.value || !pages.value.length) return [initial.value];
    return pages.value.map(page => localCalendarWindow(page.start, page.days).first);
  }

  /** Only report success for a complete window that still belongs to this selection. */
  async function commitWindow(direction: CalendarDirection): Promise<true | undefined> {
    const { signal } = lifetime;
    const mode = pages.value.length ? direction : 'reload';
    const requests = starts(mode);
    pending.value = mode;
    const timer = setTimeout(() => {
      if (!signal.aborted) delayed.value = true;
    }, defaultDebounceLoadingDelay);
    const length = days.value;
    let key: string = mode;
    /** Each attempt owns all its intervals. Never mix pages from before and after a clear. */
    const readPages = async () => {
      const next: Page[] = [];
      const revision = source === 'calendar' ? new CalendarRevision() : undefined;
      for (let index = 0; index < requests.length; index += 1) {
        const startDate = requests[index];
        if (signal.aborted) return;
        const end = midnight(DateUtils.next(length, startDate));
        const range = { startDate, endDate: DateUtils.previous(1, end), days: length, revision };
        key = dayKey(startDate);
        if (startDate.getFullYear() < 0 || end.getFullYear() > 9999) throw new RangeError('Calendar page out of range');
        const retry = !!errors[key];
        // eslint-disable-next-line no-await-in-loop -- keep one interval in flight during a long refresh
        const data = await readWithDeadline(active => read(range, active, retry), signal, pageTimeout);
        if (signal.aborted || zone.value !== calendarZone()) return;
        next.push({ start: key, days: length, zone: zone.value, rows: spaceDate(data, range) });
      }
      return next;
    };

    try {
      const next = await readPages().catch((error: unknown) => {
        if (signal.aborted || !(error instanceof CalendarRevisionChanged)) throw error;
        return readPages();
      });
      if (!next || signal.aborted) return;
      delayed.value = false;
      if (mode === 'start') pages.value = [...next, ...pages.value];
      else if (mode === 'end') pages.value = [...pages.value, ...next];
      else pages.value = next;
      replacing.value = false;
      next.forEach(page => {
        delete errors[page.start];
      });
      failures.value = failures.value.filter(previous => previous !== mode);
      return true;
    } catch (error) {
      if (signal.aborted) return;
      failures.value = [...failures.value.filter(previous => previous !== mode), mode];
      errors[key] = ErrorCount.fromDictionary(errors, key, error);
      Logger.error(`Failed to fetch ${source}`);
      throw error;
    } finally {
      clearTimeout(timer);
      if (!signal.aborted) {
        pending.value = undefined;
        delayed.value = false;
      }
    }
  }

  /** Serialize direct store calls. The opposite edge is independent of the first edge’s success. */
  async function fetchWindow(direction: CalendarDirection = 'reload') {
    const { signal } = lifetime;
    if (replacing.value && direction !== 'reload') return;
    if (pending.value) {
      if (!current || current.queued || pending.value === 'reload' || direction === 'reload' || pending.value === direction) return;
      const active = current;
      const intent = Symbol(direction);
      active.queued = intent;
      // The original caller still receives its rejection and owns the failed interval.
      await active.done.catch(() => undefined);
      if (active.queued !== intent) return;
    }
    if (signal.aborted || pending.value || canRead?.() === false) return;
    const job = { done: commitWindow(direction) };
    current = job;
    try {
      return await job.done;
    } finally {
      if (current === job) current = undefined;
    }
  }

  return {
    ...selection,
    reselect: apply,
    replacing,
    reset,
    cancel,
    fetchWindow,
    items,
    startCalendar,
    endCalendar,
    loading,
    progress,
    failed,
    get signal() {
      return lifetime.signal;
    },
  };
}

export { useCalendarWindow, type CalendarDirection, type CalendarEdge };
