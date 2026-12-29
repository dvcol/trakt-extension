export type Locale = Record<string, { message: string }>;

/** The web build emits the locale directory next to the script and chunk directories. */
function catalogUrl(lang: string, scriptUrl: string): URL {
  return new URL(`../_locales/${lang}/messages.json`, scriptUrl);
}

/** Check generated and downloaded catalogs before publishing any translations. */
function validateMessages(catalog: unknown): asserts catalog is Locale {
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog) || Object.keys(catalog).length === 0) {
    throw new Error('Empty or invalid English locale');
  }
  const invalid = Object.entries(catalog).find(
    ([, value]: [string, unknown]) => value === null || typeof value !== 'object' || !('message' in value) || typeof value.message !== 'string',
  );
  if (invalid) throw new Error(`Invalid English message for ${invalid[0]}`);
}

export { catalogUrl, validateMessages };
