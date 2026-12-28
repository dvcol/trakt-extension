import { computed, shallowRef } from 'vue';

import { dayKey, releaseDay } from '~/models/calendar-day.model';

/** The picker can move while a filter still owns the results of the previous window. */
export function useCalendarSelection(replace: () => void, canRead?: () => boolean) {
  const center = shallowRef(new Date());
  const today = shallowRef(dayKey(center.value));
  const savedCenter = shallowRef<Date>();
  let zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let pinned: string | undefined;

  const apply = () => {
    if (canRead?.() === false) return;
    center.value = savedCenter.value ? new Date(savedCenter.value) : new Date();
  };

  const select = (value?: Date) => {
    replace();
    pinned = value && dayKey(value);
    savedCenter.value = value && new Date(value);
    today.value = dayKey(new Date());
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    apply();
  };

  /** Re-evaluate the local day when the document wakes, including after a time zone change. */
  const syncDay = () => {
    const current = dayKey(new Date());
    const nextZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const moved = nextZone !== zone;
    if (!moved && current === today.value) return;
    today.value = current;
    zone = nextZone;
    if (pinned && !moved) return;
    if (moved) savedCenter.value = releaseDay(pinned);
    replace();
    apply();
  };

  return { center, today, select, apply, syncDay, savedCenter: computed(() => savedCenter.value) };
}
