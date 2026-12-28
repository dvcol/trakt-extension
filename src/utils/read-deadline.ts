/** Bound a read even when the underlying storage or transport ignores cancellation. */
export async function readWithDeadline<T>(read: (signal: AbortSignal) => Promise<T>, lifetime: AbortSignal, milliseconds: number): Promise<T> {
  const request = new AbortController();
  const cancel = () => request.abort();
  if (lifetime.aborted) throw new DOMException('Read cancelled', 'AbortError');
  lifetime.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, milliseconds);
  try {
    const cancelled = new Promise<never>((_, reject) => {
      request.signal.addEventListener('abort', () => reject(new DOMException('Read cancelled', 'AbortError')), { once: true });
    });
    return await Promise.race([read(request.signal), cancelled]);
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener('abort', cancel);
  }
}
