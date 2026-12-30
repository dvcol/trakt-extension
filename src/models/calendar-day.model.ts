import { z } from 'zod';

const civilDay = z.iso.date();
const twoDigits = (value: number) => String(value).padStart(2, '0');

/** The picker, API, scroll buckets and badge use the same local calendar day. */
function dayKey(date: Date) {
  if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid calendar day');
  const year = String(date.getFullYear()).padStart(4, '0');
  return `${year}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

/** Use local midnight even on days shortened or extended by daylight saving time. */
function untilMidnight(now: Date) {
  const midnight = new Date(now);
  return midnight.setHours(24, 0, 0, 0) - now.getTime();
}

/** Calendar dates have no UTC offset. Reject rollover and local dates skipped by a time-zone change. */
function releaseDay(value: unknown) {
  const result = civilDay.safeParse(value);
  if (!result.success) return;
  const day = new Date(`${result.data}T00:00:00`);
  if (Number.isFinite(day.getTime()) && dayKey(day) === result.data) return day;
}

/** Each saved week extends both sides of the center. Trakt accepts at most 33 days in one request. */
function validWeeks(value: number) {
  return Number.isInteger(value) && value > 0 && value * 14 <= 33;
}

/** Resolve the local half-open interval before widening an airing query to UTC days. */
function localCalendarWindow(start: string, days: number) {
  const first = releaseDay(start);
  if (!first || !Number.isSafeInteger(days) || days < 1) throw new RangeError('Invalid airing range');
  const end = new Date(first);
  end.setDate(end.getDate() + days);
  end.setHours(0, 0, 0, 0);
  return { first, end };
}

/** The service accepts UTC day windows for airings. Include the UTC days touching [start, end). */
function airingWindow(start: string, days: number) {
  const { first, end } = localCalendarWindow(start, days);
  const utcDay = 86400000;
  return { start_date: first.toISOString().slice(0, 10), days: Math.ceil(end.getTime() / utcDay) - Math.floor(first.getTime() / utcDay) };
}

/** A saved center must leave room for both sides of the requested window. */
function validCenter(center: Date, weeks: number) {
  const start = new Date(center);
  const end = new Date(center);
  start.setDate(start.getDate() - 7 * weeks);
  end.setDate(end.getDate() + 7 * weeks);
  return start.getFullYear() >= 0 && end.getFullYear() <= 9999;
}

export { airingWindow, dayKey, localCalendarWindow, releaseDay, untilMidnight, validCenter, validWeeks };
