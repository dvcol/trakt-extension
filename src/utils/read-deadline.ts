type Deadline = number | { expiresAt: number };

/** Browser timers can pause during sleep. Only an absolute deadline needs to be rechecked on wake. */
export function scheduleDeadline(limit: Deadline, cancel: () => void) {
  if (typeof limit === 'number') {
    const timer = setTimeout(cancel, limit);
    return () => clearTimeout(timer);
  }
  // A backward wall-clock adjustment must not extend an existing wait.
  let monotonicDeadline = Number.POSITIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout>;
  const recheck = () => {
    clearTimeout(timer);
    const now = performance.now();
    monotonicDeadline = Math.min(monotonicDeadline, now + (limit.expiresAt - Date.now()));
    const remaining = monotonicDeadline - now;
    if (remaining <= 0) return cancel();
    timer = setTimeout(cancel, remaining);
  };
  recheck();
  window.addEventListener('pageshow', recheck);
  window.addEventListener('focus', recheck);
  document.addEventListener('visibilitychange', recheck);
  return () => {
    clearTimeout(timer);
    window.removeEventListener('pageshow', recheck);
    window.removeEventListener('focus', recheck);
    document.removeEventListener('visibilitychange', recheck);
  };
}

/** Bound a read even when the underlying storage or transport ignores cancellation. */
export async function readWithDeadline<Value>(read: (signal: AbortSignal) => Promise<Value>, lifetime: AbortSignal, limit: Deadline): Promise<Value> {
  const request = new AbortController();
  const cancel = () => request.abort();
  if (lifetime.aborted) throw new DOMException('Read cancelled', 'AbortError');
  lifetime.addEventListener('abort', cancel, { once: true });
  const stop = scheduleDeadline(limit, cancel);
  try {
    if (request.signal.aborted) throw new DOMException('Read expired', 'AbortError');
    const cancelled = new Promise<never>((_, reject) => {
      request.signal.addEventListener('abort', () => reject(new DOMException('Read cancelled', 'AbortError')), { once: true });
    });
    const value = await Promise.race([read(request.signal), cancelled]);
    // A reply can run before the first wake event.
    if (typeof limit !== 'number' && Date.now() >= limit.expiresAt) throw new DOMException('Read expired', 'AbortError');
    return value;
  } finally {
    stop();
    lifetime.removeEventListener('abort', cancel);
  }
}
