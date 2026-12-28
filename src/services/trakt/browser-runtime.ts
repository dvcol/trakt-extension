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

/** History records are decoded JSON. Key order is irrelevant, but array order and exact IDs matter. */
function isDeepStrictEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && isDeepStrictEqual(Reflect.get(left, key), Reflect.get(right, key)));
}

export { addAbortListener, createHash, delay as setTimeout, isDeepStrictEqual, randomBytes };
