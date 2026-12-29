import { createPinia, disposePinia, getActivePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { useListScroll } from './use-list-scroll';

import { useI18nStore } from '~/stores/i18n.store';
import { useLinksStore } from '~/stores/settings/links.store';

vi.mock('~/components/common/panel/use-panel-item', () => ({}));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({}));
vi.mock('~/services/router.service', () => ({}));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/utils/browser/browser-i18n.utils', () => ({ chromeI18n: false }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { sync: { set: vi.fn() } } }));

const show = { title: 'North', ids: { trakt: 42 } };
const episode = { id: 51, show, episode: { title: 'Pilot', season: 0, number: 2, ids: { trakt: 51 } } };
const season = { id: 52, show, season: { number: 0, ids: { trakt: 52 } } };

/** Use a real translator and alias lookup so the first view cannot lend its stores to the next. */
function configureView(alias: string, label: string) {
  const language = useI18nStore();
  language.setLocale({
    common__tag__season: { message: label },
    common__tag__episode: { message: 'Episode' },
    common__tooltip__open_episode_in_trakt: { message: 'Open episode' },
    common__tooltip__open_season_in_trakt: { message: 'Open season' },
  });
  const links = useLinksStore();
  links.addLink({ id: 'alias', scopes: ['episode', 'season'], label: 'Find', url: 'https://example.test/{{alias}}' });
  links.getAliasRef('show', ref('42')).value = alias;
  return language;
}

describe('#473 list tags after replacing an embedded view', () => {
  let pinia: Pinia;

  beforeEach(() => {
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
  });

  afterEach(() => {
    disposePinia(pinia);
    setActivePinia(undefined);
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each([
    { row: episode, suffix: ' 00 Episode 02', tooltip: 'Open episode' },
    { row: season, suffix: ' 00', tooltip: 'Open season' },
  ])('uses the replacement view for $tooltip and its alias', ({ row, suffix, tooltip }) => {
    expect.assertions(6);
    configureView('first', 'Season');
    const first = useListScroll(ref([row]));
    expect(first.value[0].tags?.[0].label).toBe(`Season${suffix}`);
    expect(first.value[0].tags?.at(-1)?.url).toBe('https://example.test/first');
    disposePinia(pinia);

    pinia = createPinia();
    setActivePinia(pinia);
    const language = configureView('second', 'Saison');
    const next = useListScroll(ref([row]));
    expect(next.value[0].tags?.[0]).toMatchObject({ label: `Saison${suffix}`, title: tooltip });
    expect(next.value[0].tags?.at(-1)?.url).toBe('https://example.test/second');
    expect(getActivePinia()).toBe(pinia);
    language.setLocale({ ...language.locale, common__tag__season: { message: 'Staffel' } });
    expect(next.value[0].tags?.[0].label).toBe(`Staffel${suffix}`);
  });
});
