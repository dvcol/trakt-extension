type Batch = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void };

function createBatch(): Batch {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

const writeTimeout = 15000;

/** Share the final write result with every caller in a burst, including failures. */
export function coalescedWrite(write: (signal: AbortSignal) => Promise<unknown>, delay = 250) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued: Batch | undefined;
  let active: Batch | undefined;

  /** Browser storage cannot be interrupted. Release its waiters if the owner goes away. */
  async function flush() {
    if (active || !queued || timer !== undefined) return;
    const batch = queued;
    queued = undefined;
    active = batch;
    const controller = new AbortController();
    const deadline = setTimeout(() => batch.reject(new DOMException('Write timed out', 'TimeoutError')), writeTimeout);
    try {
      await Promise.race([write(controller.signal), batch.promise]);
      batch.resolve();
    } catch (error) {
      batch.reject(error);
    } finally {
      controller.abort();
      clearTimeout(deadline);
      if (active === batch) {
        active = undefined;
        await flush();
      }
    }
  }

  function schedule() {
    queued ??= createBatch();
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      return flush();
    }, delay);
    return queued.promise;
  }

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    const cancelled = new DOMException('Write cancelled', 'AbortError');
    queued?.reject(cancelled);
    active?.reject(cancelled);
    queued = undefined;
    active = undefined;
  }

  return { schedule, cancel };
}
