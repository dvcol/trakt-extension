import parse from 'core-js-pure/es/json/parse.js';

/** Preserve rejected IDs and leave noncanonical counts as strings so they cannot round to a false confirmation. */
export async function readWriteReceipt(response: Pick<Response, 'text'>) {
  return parse(await response.text(), (_key, value, context) => {
    if (typeof value !== 'number') return value;
    if (Number.isSafeInteger(value) && context?.source === String(value)) return value;
    return context?.source ?? null;
  });
}
