import { describe, expect, it } from 'vitest';

import { fuzzyMatch } from './string.utils';

describe('search history suggestions', () => {
  it('keeps numbered sequels in natural order regardless of capitalization', () => {
    expect.assertions(2);
    const { match, highlight } = fuzzyMatch(['moon 10', 'Moon 2', 'moon', 'Moon 1', 'Sunshine'], 'moon');
    expect(match).toStrictEqual(['Moon 1', 'Moon 2', 'moon 10']);
    expect(highlight).toStrictEqual(['<mark>Moon</mark> 1', '<mark>Moon</mark> 2', '<mark>moon</mark> 10']);
  });

  it('highlights both words and removes an exact query from the suggestions', () => {
    expect.assertions(2);
    const { match, highlight } = fuzzyMatch(['moon king', 'Moonrise Kingdom', 'moon king 2', 'The King'], 'moon king');
    expect(match).toStrictEqual(['moon king 2', 'Moonrise Kingdom']);
    expect(highlight).toStrictEqual(['<mark>moon</mark> <mark>king</mark> 2', '<mark>Moon</mark>rise <mark>King</mark>dom']);
  });

  it('clears matches and highlights when the query stops matching', () => {
    expect.assertions(1);
    expect(fuzzyMatch(['Moonrise'], 'saturn')).toMatchObject({ match: [], highlight: [] });
  });

  it('ranks whole words ahead of contractions and possessives', () => {
    expect.assertions(2);
    expect(fuzzyMatch(["King's Landing", 'The King'], 'king').match).toStrictEqual(['The King', "King's Landing"]);
    expect(fuzzyMatch(["Don't Stop", 'The Don', 'don'], 'don').match).toStrictEqual(['The Don', "Don't Stop"]);
  });

  it.each([
    { title: 'Moon <TV>', expected: '<mark>Moon</mark> &lt;TV&gt;' },
    { title: 'Moon &amp; Stars', expected: '<mark>Moon</mark> &amp;amp; Stars' },
    { title: '<Moon> & Stars', expected: '&lt;<mark>Moon</mark>&gt; &amp; Stars' },
    { title: 'Moon <mark>Night</mark>', expected: '<mark>Moon</mark> &lt;mark&gt;Night&lt;/mark&gt;' },
  ])('#287 highlights the match and preserves the literal spelling of $title', ({ title, expected }) => {
    expect.assertions(2);
    const { match, highlight } = fuzzyMatch([title], 'moon');
    expect(match).toStrictEqual([title]);
    expect(highlight).toStrictEqual([expected]);
  });
});
