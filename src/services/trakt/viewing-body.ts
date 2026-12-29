import parse from 'core-js-pure/es/json/parse.js';

type Body = Pick<Response, 'text'> & { status?: number };

/** Preserve each numeric token before Response.json() can round adjacent records into one. */
function decode(text: string, source: 'viewing' | 'library'): unknown {
  return parse(text, (key, value, context) => {
    if (typeof value !== 'number') return value;
    if (key === 'id') {
      if (source === 'library' && Number.isSafeInteger(value) && context?.source === String(value)) return value;
      return context?.source;
    }
    // Leave noncanonical media IDs and episode coordinates for schema rejection instead of rounding.
    if ((key === 'trakt' || key === 'tmdb' || key === 'season' || key === 'number') && context?.source !== String(value)) return context?.source;
    return value;
  });
}

/** History uses decimal strings for every play ID, including small ones. */
export async function readViewingBody(response: Body) {
  if (response.status === 204) return;
  return decode(await response.text(), 'viewing');
}

/** Keep existing list keys stable for IDs that fit exactly in a number. */
export async function readLibraryBody(response: Body) {
  if (response.status === 204) return;
  return parseLibraryBody(await response.text());
}

/** Exports validate the same identifiers before copying the original page to disk. */
export function parseLibraryBody(text: string) {
  return decode(text, 'library');
}
