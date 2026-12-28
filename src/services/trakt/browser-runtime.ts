import { sha256 } from '@noble/hashes/sha2.js';

function base64Url(bytes: Uint8Array, encoding: string): string {
  if (encoding !== 'base64url') throw new TypeError('Expected base64url');
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function randomBytes(length: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return { toString: (encoding: string) => base64Url(bytes, encoding) };
}

/** The public OAuth authorize method returns a URL synchronously. SubtleCrypto.digest is asynchronous. */
function createHash(algorithm: string) {
  if (algorithm !== 'sha256') throw new TypeError('Expected SHA-256');
  return {
    update(verifier: string) {
      const digest = sha256(new TextEncoder().encode(verifier));
      return { digest: (encoding: string) => base64Url(digest, encoding) };
    },
  };
}

const dispose = Symbol.dispose ?? Symbol.for('Symbol.dispose');

function addAbortListener(signal: AbortSignal, listener: () => void) {
  // Another observer can stop propagation on the caller's signal, but cannot intercept this one.
  const cancellation = typeof AbortSignal.any === 'function' ? AbortSignal.any([signal]) : new Request('data:,', { signal }).signal;
  if (cancellation.aborted) queueMicrotask(listener);
  else cancellation.addEventListener('abort', listener, { once: true });
  return { [dispose]: () => cancellation.removeEventListener('abort', listener) };
}

/** A device poll or a reserved write must never run after its caller leaves. */
async function delay(milliseconds: number, value: undefined, { signal }: { signal?: AbortSignal }): Promise<void> {
  if (signal?.aborted) throw signal.reason === undefined ? new DOMException('The operation was aborted', 'AbortError') : signal.reason;
  await new Promise<void>((resolve, reject) => {
    const subscription = signal && addAbortListener(signal, onAbort);
    const timer = globalThis.setTimeout(() => {
      subscription?.[dispose]();
      resolve(value);
    }, milliseconds);
    function onAbort() {
      globalThis.clearTimeout(timer);
      const error = new Error('The operation was aborted');
      reject(Object.assign(error, { name: 'AbortError', code: 'ABORT_ERR', cause: signal?.reason }));
    }
  });
}

export { addAbortListener, createHash, delay as setTimeout, randomBytes };

export { equalJson as isDeepStrictEqual } from '~/utils/json-equal';
