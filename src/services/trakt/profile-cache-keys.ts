export type Provider = 'trakt' | 'simkl';

const REGEX_CHARACTERS = /[.*()]/gu;

/** These prefixes are also used as regular expressions by the Chrome cache and its quota handler. */
export function cachePrefix(provider: Provider, account: string) {
  const name = encodeURIComponent(account).replace(REGEX_CHARACTERS, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${provider}-profile:${name}`;
}

/** Serialize page eviction with writes to the same account. */
export function cacheLock(prefix: string) {
  return `trakt-extension.cache.${prefix}`;
}

/** Keep revision and in-flight refresh markers even when reclaiming space. */
export function cachedPages(prefix: string) {
  return `^${prefix}:(?!meta:)`;
}
