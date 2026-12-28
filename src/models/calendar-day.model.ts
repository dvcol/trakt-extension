import { z } from 'zod';

const civilDay = z.iso.date();
const instant = z.iso.datetime({ offset: true });
const twoDigits = (value: number) => String(value).padStart(2, '0');

/** The picker, API, scroll buckets and badge use the same local calendar day. */
function dayKey(date: Date) {
  if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid calendar day');
  const year = String(date.getFullYear()).padStart(4, '0');
  return `${year}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

/** Calendar dates have no UTC offset. Reject rollover and local dates skipped by a time-zone change. */
function releaseDay(value: unknown) {
  const result = civilDay.safeParse(value);
  if (!result.success) return;
  const day = new Date(`${result.data}T00:00:00`);
  if (Number.isFinite(day.getTime()) && dayKey(day) === result.data) return day;
}

function airingTime(value: unknown) {
  const result = instant.safeParse(value);
  if (!result.success) return;
  const time = new Date(result.data);
  if (Number.isFinite(time.getTime())) return time;
}

/** Each saved week extends both sides of the center. Trakt accepts at most 33 days in one request. */
function validWeeks(value: number) {
  return Number.isInteger(value) && value > 0 && value * 14 <= 33;
}

/** The service accepts UTC day windows for airings. Include the UTC days touching [start, end). */
function airingWindow(start: string, days: number) {
  const first = releaseDay(start);
  if (!first || !Number.isSafeInteger(days) || days < 1) throw new RangeError('Invalid airing range');
  const end = new Date(first);
  end.setDate(end.getDate() + days);
  end.setHours(0, 0, 0, 0);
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

function episodeIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export { airingTime, airingWindow, dayKey, episodeIndex, releaseDay, validCenter, validWeeks };
