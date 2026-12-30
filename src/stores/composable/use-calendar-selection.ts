import { computed, shallowRef } from 'vue';

import { dayKey, releaseDay } from '~/models/calendar-day.model';

/** A response can settle in the new zone before the browser delivers a wake event. */
export function calendarZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Give the picker a local date even when a zone change leaves the clock instant unchanged. */
export function midnight(value = new Date()) {
  const copy = new Date(value);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

/** The picker can move while a filter still owns the results of the previous window. */
export function useCalendarSelection(replace: () => void) {
  const center = shallowRef(midnight());
  const today = shallowRef(dayKey(center.value));
  const savedCenter = shallowRef<Date>();
  const zone = shallowRef(calendarZone());
  let pinned: string | undefined;

  const apply = () => {
    // The picker follows the day even while a filter prevents the route from loading.
    center.value = savedCenter.value ? new Date(savedCenter.value) : midnight();
  };

  const select = (value?: Date) => {
    replace();
    pinned = value && dayKey(value);
    savedCenter.value = value && new Date(value);
    today.value = dayKey(new Date());
    zone.value = calendarZone();
    apply();
  };

  /** Re-evaluate the local day when the document wakes, including after a time zone change. */
  const syncDay = () => {
    const current = dayKey(new Date());
    const nextZone = calendarZone();
    const moved = nextZone !== zone.value;
    if (!moved && current === today.value) return;
    today.value = current;
    if (pinned && !moved) return;
    replace();
    zone.value = nextZone;
    if (moved) savedCenter.value = releaseDay(pinned);
    apply();
  };

  return { center, today, zone, select, apply, syncDay, savedCenter: computed(() => savedCenter.value) };
}
