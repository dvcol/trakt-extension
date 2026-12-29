import parse from 'core-js-pure/es/json/parse.js';

/** Preserve the integer token before Response.json() can round adjacent plays into one. */
export async function readViewingBody(response: Pick<Response, 'text'> & { status?: number }) {
  if (response.status === 204) return;
  return parse(await response.text(), (key, value, context) => {
    if (typeof value !== 'number') return value;
    if (key === 'id') return context?.source;
    // Leave noncanonical media IDs and episode coordinates for schema rejection instead of rounding.
    if ((key === 'trakt' || key === 'tmdb' || key === 'season' || key === 'number') && context?.source !== String(value)) return context?.source;
    return value;
  });
}
