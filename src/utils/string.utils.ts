import UFuzzy from '@leeoniya/ufuzzy';

export const isTrailer = (title: string) => title && /(trailer|teaser)/.test(title.toLowerCase());

let fuzzy: UFuzzy;
const compareTitles = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare;

// uFuzzy passes both matching and surrounding text to the renderer. Only the match markers are formatted.
function highlightTitle(part: string, matched: boolean) {
  const text = part.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return matched ? `<mark>${text}</mark>` : text;
}

export const fuzzyMatch = (
  values: string[],
  search: string,
): {
  match: string[];
  highlight: string[];
  ids: { exact?: number; matches: number[]; order: number[]; info: { idx: number[]; ranges: number[][] } };
} => {
  // An apostrophe within a word is not a boundary when scoring a whole-word match.
  fuzzy ??= new UFuzzy({ interBound: "[^A-Za-z0-9']+" });
  const matches = fuzzy.filter(values, search);
  if (matches === null || !matches.length) return { match: [], highlight: [], ids: { matches: [], order: [], info: { idx: [], ranges: [] } } };

  const info = fuzzy.info(matches, values, search);
  // Use the sort callback signature to preserve case-insensitive, numeric ordering for tied matches.
  const sortMatches: NonNullable<UFuzzy.Options['sort']> = fuzzy.sort;
  const order = sortMatches({ ...info, cases: info.cases.map(() => 0) }, values, search, compareTitles);
  const match: string[] = order.map(idx => values[info.idx[idx]]);
  const highlight: string[] = order.map(idx => UFuzzy.highlight(values[info.idx[idx]], info.ranges[idx], highlightTitle));

  const exact = match.findIndex(m => m === search);
  if (exact !== -1) {
    match.splice(exact, 1);
    highlight.splice(exact, 1);
  }
  return { match, highlight, ids: { exact, matches, order, info } };
};
