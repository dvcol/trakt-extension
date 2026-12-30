import path from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';

const defaultPort = 3303;
const isDev = env.NODE_ENV === 'development';
// oxlint-disable-next-line unicorn/prefer-number-coercion -- Keep decimal parsing. Number also accepts hexadecimal ports.
const port = Number.parseInt(env.PORT ?? '', 10) || defaultPort;
const base = env.VITE_BASE === undefined || env.VITE_BASE === '' ? './' : env.VITE_BASE;

// Vite bundles the config in a temporary location but preserves each module's original URL.
const root = fileURLToPath(new URL('../', import.meta.url));

/** Resolve paths from the repository root for both Vite and the preparation command. */
function resolveParent(...segments: string[]): string {
  return path.resolve(root, ...segments);
}

const catalogPath = resolveParent('dist/_locales/en/messages.json');

export { base, catalogPath, isDev, port, resolveParent };
