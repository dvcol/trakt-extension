import { mount, shallowMount, type VueWrapper } from '@vue/test-utils';
import { NCheckbox } from 'naive-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, KeepAlive, nextTick, ref } from 'vue';

import LoginCard from './LoginCard.vue';
import LoginComponent from './LoginComponent.vue';

import type { DevicePrompt } from '~/services/trakt/device';
import type { sessionRecovery } from '~/services/trakt/grant-store';

const recovery = ref<ReturnType<typeof sessionRecovery>>();
const { loginDevice, openLink, message, importAuth } = vi.hoisted(() => ({
  loginDevice: vi.fn(),
  importAuth: vi.fn(),
  openLink: vi.fn(),
  message: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }), useRouter: () => ({}) }));
vi.mock('~/router/launch', () => ({ loginDestination: vi.fn(), rememberLogin: vi.fn() }));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(false), recovery, loading: ref(false) }),
  useAuthSettingsStore: () => ({ importAuth }),
}));
vi.mock('~/services/trakt.service', () => ({ TraktService: { loginDevice } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { message } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/stores/composable/use-links', () => ({ useOpenLink: () => openLink }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (value: string) => value }));
vi.mock('~/components/common/background/GridBackground.vue', () => ({ default: { render: () => null } }));

/** Locate the device option by its label so other sign-in options can move independently. */
function deviceCheckbox(app: VueWrapper) {
  const toggle = app.findAllComponents(NCheckbox).find(box => box.text().includes('device_code'));
  if (!toggle) throw new Error('Missing device login checkbox');
  return toggle;
}

/** Exercise the real checkbox and the activated login view. */
async function openDeviceLogin(visible = ref(true)) {
  const app = mount({ render: () => h(KeepAlive, () => (visible.value ? h(LoginComponent) : null)) });
  await nextTick();
  const toggle = deviceCheckbox(app);
  toggle.vm.$emit('update:checked', true);
  await nextTick();
  return app;
}

describe('device sign-in controls', () => {
  beforeEach(() => {
    recovery.value = undefined;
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

  it.each([
    ['unsaved', 'save_pending'],
    ['other-window', 'save_elsewhere'],
    ['retry', 'restore_failed'],
    ['sign-in', 'login_required'],
  ] as const)('#527 explains %s before offering sign-in', async (reason, key) => {
    expect.assertions(4);
    recovery.value = reason;
    const app = mount({ render: () => h(KeepAlive, () => h(LoginComponent)) });
    try {
      await nextTick();
      expect(app.get('[role="status"]').text()).toContain(key);
      expect(app.text()).not.toContain('sub_title');
      const buttons = app.findAll('button:enabled');
      expect(buttons.map(button => button.text())).toStrictEqual(reason === 'sign-in' ? ['sign_in'] : ['retry', 'sign_in']);
      if (reason !== 'sign-in') await buttons[0].trigger('click');
      expect(importAuth).toHaveBeenCalledTimes(reason === 'sign-in' ? 0 : 1);
    } finally {
      app.unmount();
    }
  });

  it('#508 exposes saved-session retry if activation fails after approval', async () => {
    expect.assertions(5);
    loginDevice.mockImplementation(async (_signal: AbortSignal, show: (next: undefined) => void) => {
      show(undefined);
      recovery.value = 'retry';
    });
    const app = await openDeviceLogin();
    try {
      await vi.advanceTimersByTimeAsync(300);
      expect(app.text()).not.toContain('device_approved');
      expect(app.text()).toContain('restore_failed');
      const retry = app.get('[role="status"] button');
      expect(retry.text()).toBe('retry');
      await retry.trigger('click');
      expect(importAuth).toHaveBeenCalledExactlyOnceWith();
      expect(loginDevice).toHaveBeenCalledTimes(1);
    } finally {
      app.unmount();
    }
  });

  it('ignores a late device prompt after deactivation and reopening', async () => {
    expect.assertions(4);
    const visible = ref(true);
    const late = Promise.withResolvers<void>();
    const controller = Promise.withResolvers<AbortSignal>();
    loginDevice.mockImplementation(async (signal: AbortSignal, show: (next: DevicePrompt) => void) => {
      controller.resolve(signal);
      await late.promise;
      show({ userCode: 'OLD', verificationUrl: 'https://trakt.tv/confirm', interval: 2000, lifetime: 30000, expiresAt: Date.now() + 30000 });
    });
    const app = await openDeviceLogin(visible);
    try {
      visible.value = false;
      await nextTick();
      expect((await controller.promise).aborted).toBeTruthy();
      visible.value = true;
      await nextTick();
      late.resolve();
      await vi.advanceTimersByTimeAsync(300);
      expect(app.get('input').element.value).toBe('');
      expect(app.text()).not.toContain('https://trakt.tv/confirm');
      expect(loginDevice).toHaveBeenCalledTimes(1);
    } finally {
      late.resolve();
      app.unmount();
    }
  });

  it('#508 keeps a new attempt visible when a cancelled attempt finishes', async () => {
    expect.assertions(4);
    const late = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    loginDevice.mockReturnValueOnce(late.promise).mockImplementationOnce((_signal: AbortSignal, show: (next: DevicePrompt) => void) => {
      show({ userCode: 'NEW', verificationUrl: 'https://trakt.tv/confirm', interval: 2000, lifetime: 30000, expiresAt: Date.now() + 30000 });
      return current.promise;
    });
    const app = await openDeviceLogin();
    try {
      const toggle = deviceCheckbox(app);
      toggle.vm.$emit('update:checked', false);
      await nextTick();
      toggle.vm.$emit('update:checked', true);
      late.resolve();
      await vi.advanceTimersByTimeAsync(300);
      expect(toggle.props('checked')).toBeTruthy();
      expect(app.get('input').element.value).toBe('NEW');
      expect(app.getComponent(LoginCard).props('buttonDisabled')).toBeFalsy();
      expect(loginDevice).toHaveBeenCalledTimes(2);
    } finally {
      app.unmount();
      late.resolve();
      current.resolve();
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
