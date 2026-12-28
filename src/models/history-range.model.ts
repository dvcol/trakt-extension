import { dayKey, releaseDay } from '~/models/calendar-day.model';

type HistoryDays = { first: string; last: string };
type HistoryTimes = { start?: Date; end?: Date };
type HistoryRange = HistoryTimes & { days?: HistoryDays };
type SavedHistoryRange = {
  historyStart?: Date | number;
  historyEnd?: Date | number;
  historyDays?: HistoryDays | 'instant';
};

function timestamp(value: unknown) {
  const ms = value instanceof Date ? value.getTime() : value;
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms)) return;
  const date = new Date(ms);
  if (date.getFullYear() >= 0 && date.getFullYear() <= 9999) return date;
}

function pickedDays(first: number | Date, last: number | Date): HistoryDays | undefined {
  const start = timestamp(first);
  const end = timestamp(last);
  if (!start || !end || start > end) return;
  return { first: dayKey(start), last: dayKey(end) };
}

function dayRange(days: HistoryDays): HistoryRange | undefined {
  const start = releaseDay(days.first);
  const end = releaseDay(days.last);
  if (!start || !end || start > end) return;

  // End just before the next local midnight, including on short or long days.
  end.setHours(24, 0, 0, 0);
  end.setTime(end.getTime() - 1);
  return { start, end, days: { first: days.first, last: days.last } };
}

function exactRange({ start: from, end: to }: { start?: number | Date; end?: number | Date }): HistoryRange | undefined {
  const start = timestamp(from);
  const end = timestamp(to);
  if ((from !== undefined && !start) || (to !== undefined && !end) || (start && end && start > end)) return;
  return { start, end };
}

function restoreRange(saved?: SavedHistoryRange) {
  if (!saved) return;
  const { historyDays, historyStart, historyEnd } = saved;
  if (historyDays === 'instant') return exactRange({ start: historyStart, end: historyEnd });
  if (historyDays !== undefined) return historyDays ? dayRange(historyDays) : undefined;
  // Only upgrade pairs that match the old picker's local midnights.
  const legacy = exactRange({ start: historyStart, end: historyEnd });
  if (!legacy?.start || !legacy.end) return;
  const first = dayKey(legacy.start);
  const last = dayKey(legacy.end);
  if (releaseDay(first)?.getTime() !== legacy.start.getTime() || releaseDay(last)?.getTime() !== legacy.end.getTime()) return legacy;
  return dayRange({ first, last });
}

export { dayRange, exactRange, pickedDays, restoreRange };
export type { HistoryDays, HistoryRange, HistoryTimes, SavedHistoryRange };
