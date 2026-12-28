const locks = new Map<string, Promise<unknown>>();

/** Web Locks cover tabs and extension views. Older hosts still serialize clients in this document. */
export async function withStorageLock<Result>(name: string, operation: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
  if (navigator.locks) return navigator.locks.request(name, { signal }, operation);
  const previous = locks.get(name);
  const current = Promise.allSettled(previous ? [previous] : []).then(() => {
    if (signal?.aborted) throw new DOMException('Session wait cancelled', 'AbortError');
    return operation();
  });
  locks.set(name, current);
  try {
    return await current;
  } finally {
    if (locks.get(name) === current) locks.delete(name);
  }
}
