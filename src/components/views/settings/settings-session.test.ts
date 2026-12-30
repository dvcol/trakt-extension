import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';

import SettingsComponent from './SettingsComponent.vue';

const user = ref('first');
const isAuthenticated = ref(true);
const fetchUserStats = vi.fn();
const fetchLists = vi.fn();

vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/settings/user.store', () => ({ defaultUser: 'guest', useUserSettingsStore: () => ({ fetchUserStats }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStore: () => ({ fetchLists }) }));
vi.mock('~/stores/app-state.store', () => ({ useAppStateStoreRefs: () => ({}) }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStoreRefs: () => ({ simklAllowed: ref(false) }) }));
vi.mock('~/stores/data/watching.store', () => ({ useWatchingStoreRefs: () => ({}) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/utils/window.utils', () => ({ watchMedia: () => ref(false) }));

/** Keep the route mounted while leaving its individual forms out of the session test. */
function mountSettings() {
  const visible = ref(true);
  const host = defineComponent(() => () => h(KeepAlive, null, { default: () => visible.value && h(SettingsComponent) }));
  const view = mount(host, { global: { stubs: { Layout: true } } });
  onTestFinished(() => view.unmount());
  return visible;
}

describe('#516 Settings profile reads', () => {
  beforeEach(() => {
    user.value = 'first';
    isAuthenticated.value = true;
    vi.clearAllMocks();
  });

  it('waits for the selected session and reads both sections once when it recovers', async () => {
    expect.assertions(4);
    mountSettings();
    isAuthenticated.value = false;
    user.value = 'second';
    await nextTick();
    expect(fetchUserStats.mock.calls).toStrictEqual([['first']]);
    expect(fetchLists).toHaveBeenCalledTimes(1);
    isAuthenticated.value = true;
    await nextTick();
    expect(fetchUserStats.mock.calls).toStrictEqual([['first'], ['second']]);
    expect(fetchLists).toHaveBeenCalledTimes(2);
  });

  it('defers a hidden switch until reactivation and keeps observing later switches', async () => {
    expect.assertions(6);
    const visible = mountSettings();
    visible.value = false;
    await nextTick();
    user.value = 'second';
    await nextTick();
    expect(fetchUserStats.mock.calls).toStrictEqual([['first']]);
    expect(fetchLists).toHaveBeenCalledTimes(1);
    visible.value = true;
    await nextTick();
    expect(fetchUserStats.mock.calls).toStrictEqual([['first'], ['second']]);
    expect(fetchLists).toHaveBeenCalledTimes(2);
    user.value = 'third';
    await nextTick();
    expect(fetchUserStats).toHaveBeenLastCalledWith('third');
    expect(fetchLists).toHaveBeenCalledTimes(3);
  });

  it('only reads the latest profile when a background tab returns', async () => {
    expect.assertions(4);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    onTestFinished(() => hidden.mockRestore());
    mountSettings();
    user.value = 'second';
    await nextTick();
    expect(fetchUserStats).not.toHaveBeenCalled();
    expect(fetchLists).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fetchUserStats.mock.calls).toStrictEqual([['second']]);
    expect(fetchLists).toHaveBeenCalledTimes(1);
  });
});
