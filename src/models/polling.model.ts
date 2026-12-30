export const PollingIntervals = {
  Disabled: 0,
  Second: 1000,
  FiveSeconds: 5 * 1000,
  TenSeconds: 10 * 1000,
  ThirtySeconds: 30 * 1000,
  OneMinute: 60 * 1000,
  FiveMinutes: 5 * 60 * 1000,
  TenMinutes: 10 * 60 * 1000,
  ThirtyMinutes: 30 * 60 * 1000,
} as const;

const MAX_TIMER_DELAY = 2_147_483_647;

/** Keep disabled and custom schedules. Browsers can turn oversized delays into rapid callbacks. */
export function pollingInterval(value: unknown, fallback: number) {
  if (value === PollingIntervals.Disabled) return value;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < PollingIntervals.Second || value > MAX_TIMER_DELAY) return fallback;
  return value;
}
