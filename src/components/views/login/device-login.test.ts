import { mount, shallowMount } from '@vue/test-utils';
import { NCheckbox } from 'naive-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, KeepAlive, nextTick, ref } from 'vue';

import LoginCard from './LoginCard.vue';
import LoginComponent from './LoginComponent.vue';

import type { DevicePrompt } from '~/services/trakt/device';

const { loginDevice, openLink, message } = vi.hoisted(() => ({
  loginDevice: vi.fn(),
  openLink: vi.fn(),
  message: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }), useRouter: () => ({}) }));
vi.mock('~/router/launch', () => ({ loginDestination: vi.fn(), rememberLogin: vi.fn() }));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(false), recovery: ref(), loading: ref(false) }),
  useAuthSettingsStore: () => ({ importAuth: vi.fn() }),
}));
vi.mock('~/services/trakt.service', () => ({ TraktService: { loginDevice } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { message } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/stores/composable/use-links', () => ({ useOpenLink: () => openLink }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (value: string) => value }));
vi.mock('~/components/common/background/GridBackground.vue', () => ({ default: { render: () => null } }));

/** Exercise the real checkbox and the activated login view. */
async function openDeviceLogin() {
  const app = mount({ render: () => h(KeepAlive, () => h(LoginComponent)) });
  await nextTick();
  const toggle = app.findAllComponents(NCheckbox).find(box => box.text().includes('device_code'));
  if (!toggle) throw new Error('Missing device login checkbox');
  toggle.vm.$emit('update:checked', true);
  await nextTick();
  return app;
}

describe('device sign-in controls', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it('stops progress and message timers when the login card closes', async () => {
    expect.assertions(2);
    const card = shallowMount(LoginCard);
    const before = vi.getTimerCount();
    await card.setProps({ interval: 2000, message: 'Waiting' });
    expect(vi.getTimerCount()).toBe(before + 2);
    card.unmount();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('offers another code after a failed request instead of opening a blank activation page', async () => {
    expect.assertions(4);
    loginDevice.mockRejectedValue(new Error('offline'));
    const app = await openDeviceLogin();
    try {
      await vi.advanceTimersByTimeAsync(300);
      expect(app.text()).toContain('device_failed');
      expect(app.text()).toContain('device_retry');
      app.getComponent(LoginCard).vm.$emit('onSignIn', new MouseEvent('click'));
      await nextTick();
      expect(openLink).not.toHaveBeenCalled();
      expect(loginDevice).toHaveBeenCalledTimes(2);
    } finally {
      app.unmount();
    }
  });

  it('opens only a current code and waits for an explicit retry after waking past expiry', async () => {
    expect.assertions(9);
    const ready = Promise.withResolvers<DevicePrompt>();
    const login = Promise.withResolvers<void>();
    loginDevice.mockImplementation(async (signal: AbortSignal, show: (prompt: DevicePrompt) => void) => {
      signal.addEventListener('abort', () => login.resolve(), { once: true });
      show(await ready.promise);
      return login.promise;
    });
    const app = await openDeviceLogin();
    try {
      const card = app.getComponent(LoginCard);
      expect(card.props('buttonDisabled')).toBeTruthy();
      ready.resolve({ userCode: 'A/B', verificationUrl: 'https://trakt.tv/confirm', interval: 2000, lifetime: 30000, expiresAt: Date.now() + 30000 });
      await vi.advanceTimersByTimeAsync(300);
      expect(card.props('buttonDisabled')).toBeFalsy();
      expect(app.text()).toContain('https://trakt.tv/confirm');
      card.vm.$emit('onSignIn', new MouseEvent('click'));
      expect(openLink).toHaveBeenCalledExactlyOnceWith('https://trakt.tv/confirm/A%2FB', { active: false });
      vi.setSystemTime(Date.now() + 30000);
      card.vm.$emit('onSignIn', new MouseEvent('click'));
      await vi.advanceTimersByTimeAsync(300);
      expect(app.get('input').element.value).toBe('');
      expect(openLink).toHaveBeenCalledTimes(1);
      expect(loginDevice).toHaveBeenCalledTimes(1);
      expect(app.text()).toContain('device_retry');
      expect(app.text()).toContain('device_failed');
    } finally {
      app.unmount();
    }
  });

  it.each([
    { result: 'approved', messageKey: 'device_approved', disabled: true },
    { result: 'failed', messageKey: 'device_failed', disabled: false },
  ] as const)('clears the visible code when sign-in is $result', async ({ result, messageKey, disabled }) => {
    expect.assertions(5);
    const poll = Promise.withResolvers<void>();
    const login = Promise.withResolvers<void>();
    loginDevice.mockImplementation(async (signal: AbortSignal, show: (next: DevicePrompt | undefined) => void) => {
      signal.addEventListener('abort', () => login.resolve(), { once: true });
      show({ userCode: 'ABC', verificationUrl: 'https://auth.trakt.tv/activate', interval: 2000, lifetime: 30000, expiresAt: Date.now() + 30000 });
      await poll.promise;
      show(undefined);
      return login.promise;
    });
    const finish = { approved: () => poll.resolve(), failed: () => poll.reject(new Error('Rejected')) };
    const app = await openDeviceLogin();
    try {
      expect(app.get('input').element.value).toBe('ABC');
      finish[result]();
      await vi.advanceTimersByTimeAsync(300);
      expect(app.get('input').element.value).toBe('');
      expect(app.getComponent(LoginCard).props('buttonDisabled')).toBe(disabled);
      expect(app.text()).toContain(messageKey);
      expect(app.text()).not.toContain('https://auth.trakt.tv/activate');
    } finally {
      app.unmount();
    }
  });

  it('reports a clipboard failure and keeps the code available for manual entry', async () => {
    expect.assertions(4);
    const writeText = vi.fn().mockRejectedValue(new Error('Unavailable'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const login = Promise.withResolvers<void>();
    loginDevice.mockImplementation(async (signal: AbortSignal, show: (next: DevicePrompt) => void) => {
      signal.addEventListener('abort', () => login.resolve(), { once: true });
      show({ userCode: 'ABC', verificationUrl: 'https://auth.trakt.tv/activate', interval: 2000, lifetime: 30000, expiresAt: Date.now() + 30000 });
      return login.promise;
    });
    const app = await openDeviceLogin();
    try {
      await app.get('.input-group button').trigger('click');
      expect(writeText).toHaveBeenCalledExactlyOnceWith('ABC');
      expect(message.success).not.toHaveBeenCalled();
      expect(message.error).toHaveBeenCalledExactlyOnceWith('notification__copy_failed');
      expect(app.get('input').element.value).toBe('ABC');
    } finally {
      app.unmount();
    }
  });
});
