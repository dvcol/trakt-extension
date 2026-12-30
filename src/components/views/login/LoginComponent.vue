<script lang="ts" setup>
import {
  NButton,
  NCheckbox,
  NFlex,
  NIcon,
  NInput,
  NInputGroup,
  NProgress,
  NText,
} from 'naive-ui';

import {
  computed,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  ref,
  Transition,
  watch,
} from 'vue';

import { useRoute, useRouter } from 'vue-router';

import type { DevicePrompt } from '~/services/trakt/device';

import GridBackground from '~/components/common/background/GridBackground.vue';
import IconClipboard from '~/components/icons/IconClipboard.vue';
import LoginCard from '~/components/views/login/LoginCard.vue';
import { Route } from '~/models/router.model';
import { loginDestination, rememberLogin } from '~/router/launch';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useOpenLink } from '~/stores/composable/use-links';
import {
  useAuthSettingsStore,
  useAuthSettingsStoreRefs,
} from '~/stores/settings/auth.store';
import { useI18n } from '~/utils/i18n.utils';

const openLink = useOpenLink();
const i18n = useI18n('login');

const route = useRoute();
const router = useRouter();

const { isAuthenticated, recovery, loading } = useAuthSettingsStoreRefs();
const { importAuth } = useAuthSettingsStore();

const recoveryMessages = {
  retry: 'restore_failed',
  'sign-in': 'login_required',
  unsaved: 'save_pending',
  'other-window': 'save_elsewhere',
} as const;

const show = ref(false);

const onRedirect = () => {
  if (!isAuthenticated.value || route.name !== Route.Login) return;
  const destination = loginDestination(router, route.query.redirect);
  router
    .replace(destination ?? { name: 'root' })
    .catch(() => Logger.warn('Unable to resume navigation after sign-in'));
};

watch(isAuthenticated, onRedirect);
onActivated(() => {
  onRedirect();
  show.value = !isAuthenticated.value;
});

const signUp = ref(false);
const useSession = ref(false);

const onSignIn = async () => {
  try {
    rememberLogin(router, route.query.redirect);
    await TraktService.approve({
      signup: signUp.value,
      prompt: !useSession.value,
    });
  } catch {
    rememberLogin(router);
    NotificationService.message.error(i18n('redirect_failed'));
  }
};

const useCode = ref(false);
const deviceState = ref<'request' | 'approved' | 'failed' | DevicePrompt>('request');
const prompt = computed(() => {
  const state = deviceState.value;
  return typeof state === 'object' ? state : undefined;
});
const failed = computed(() => deviceState.value === 'failed');
const progress = ref(0);
const code = computed(() => prompt.value?.userCode ?? '');
const deviceMessage = computed(() => {
  if (!useCode.value) return;
  if (failed.value) return i18n('device_failed');
  if (deviceState.value === 'approved') return i18n('device_approved');
  return i18n(code.value ? 'polling_title' : 'device_request');
});
let device: AbortController | undefined;

watch(prompt, (next, _previous, onCleanup) => {
  progress.value = 0;
  if (!next) return;
  const timer = setInterval(() => {
    const remaining = next.expiresAt - Date.now();
    const percentage = Math.round(100 * (1 - remaining / next.lifetime));
    progress.value = Math.min(100, Math.max(1, percentage));
  }, 1000);
  onCleanup(() => clearInterval(timer));
});

const onCancel = () => {
  device?.abort();
  device = undefined;
  deviceState.value = 'request';
};

const getCodes = async () => {
  onCancel();
  const controller = new AbortController();
  device = controller;
  try {
    await TraktService.loginDevice(controller.signal, next => {
      if (!controller.signal.aborted) deviceState.value = next ?? 'approved';
    });
    // Activation can finish with a saved session that still needs a retry.
    if (device === controller && !isAuthenticated.value) useCode.value = false;
  } catch {
    if (controller.signal.aborted) return;
    deviceState.value = 'failed';
    Logger.warn('Device sign-in failed or expired');
  } finally {
    if (device === controller) device = undefined;
  }
};

/** Recheck the clock on interaction in case the browser suspended the polling timer. */
function currentPrompt() {
  if (!prompt.value) return;
  if (Date.now() < prompt.value.expiresAt) return prompt.value;
  onCancel();
  deviceState.value = 'failed';
}

const copyToClipboard = async () => {
  const active = currentPrompt();
  if (!active) return;
  try {
    await navigator.clipboard.writeText(active.userCode);
  } catch {
    if (prompt.value === active) {
      NotificationService.message.error(i18n('notification__copy_failed'));
    }
    return;
  }
  if (prompt.value === active) {
    NotificationService.message.success(i18n('notification__copied'));
  }
};

const openVerification = () => {
  if (failed.value) return getCodes();
  const active = currentPrompt();
  if (!active) return;
  const url = `${active.verificationUrl}/${encodeURIComponent(active.userCode)}`;
  openLink(url, { active: false });
};

const onCheckedToggle = (checked: boolean) => {
  if (checked) return getCodes();
  onCancel();
};

const onClick = () => {
  if (useCode.value) return openVerification();
  return onSignIn();
};

onDeactivated(() => {
  useCode.value = false;
  onCancel();
});
onBeforeUnmount(onCancel);
</script>

<template>
  <NFlex class="login-container" vertical justify="space-around" align="center">
    <GridBackground :size="20" />

    <Transition name="scale" mode="in-out">
      <div v-if="show">
        <LoginCard
          :message="deviceMessage"
          :interval="prompt?.interval"
          :button-text="failed ? i18n('device_retry') : undefined"
          :button-disabled="loading || (useCode && !code && !failed)"
          min-width="16.25rem"
          @on-sign-in="onClick"
        >
          <template v-if="recovery && !useCode" #message>
            <NFlex class="recovery" vertical align="center" role="status">
              <NText>{{ i18n(recoveryMessages[recovery]) }}</NText>
              <NButton
                v-if="recovery !== 'sign-in'"
                :loading="loading"
                @click="importAuth()"
              >
                {{ i18n('retry') }}
              </NButton>
            </NFlex>
          </template>
          <NFlex class="checkboxes" vertical>
            <NCheckbox v-model:checked="signUp" :disabled="useCode">
              {{ i18n('checkbox__sign_up_for') }}
              <NText type="info">{{ i18n('checkbox__new_account') }}</NText>
              !
            </NCheckbox>
            <NCheckbox v-model:checked="useSession" :disabled="useCode">
              {{ i18n('checkbox__use') }}
              <NText type="info">{{ i18n('checkbox__active_user') }}</NText>
              {{ i18n('checkbox__session') }}
            </NCheckbox>

            <NCheckbox v-model:checked="useCode" @update:checked="onCheckedToggle">
              {{ i18n('checkbox__use') }}
              <NText type="info">{{ i18n('checkbox__device_code') }}</NText>
              {{ i18n('checkbox__login') }}
            </NCheckbox>
            <NText v-if="prompt">{{ prompt.verificationUrl }}</NText>
            <div class="code-input" :class="{ show: useCode }">
              <NInputGroup class="input-group">
                <NInput
                  :style="{ '--n-border-radius': '3px 0 0 0' }"
                  :value="code"
                  placeholder="Code"
                  :disabled="!code.length"
                  readonly
                />
                <NButton
                  tertiary
                  type="primary"
                  :disabled="!code.length"
                  @click="copyToClipboard"
                >
                  <template #icon>
                    <NIcon :component="IconClipboard" />
                  </template>
                </NButton>
                <NProgress
                  v-if="code.length"
                  class="timeout-code"
                  type="line"
                  status="success"
                  :percentage="progress"
                  :show-indicator="false"
                  :theme-overrides="{
                    railHeight: 'var(--rail-height)',
                  }"
                />
              </NInputGroup>
            </div>
          </NFlex>
        </LoginCard>
      </div>
    </Transition>
  </NFlex>
</template>

<style lang="scss" scoped>
@use '~/styles/layout' as layout;
@use '~/styles/transition' as transition;
@include transition.scale(0.9);

.login-container {
  margin-top: layout.$header-navbar-height;
}

.recovery {
  align-self: center;
  max-width: 20rem;
  text-align: center;
}

.checkboxes {
  align-self: center;
  width: fit-content;
  margin-bottom: 1.5rem;
}

.code-input {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 0;
  opacity: 0;
  scale: 0.95;
  transition:
    height 1s ease,
    scale 0.5s ease,
    opacity 0.5s ease;

  &.show {
    height: 3rem;
    opacity: 1;
    scale: 1;
    transition:
      height 0.5s ease,
      scale 0.5s ease,
      opacity 0.75s ease;
  }

  .input-group {
    position: relative;
    justify-content: center;
  }

  .timeout-code {
    --rail-height: 2px;

    position: absolute;
    bottom: calc(var(--rail-height) * -1);
    left: 1px; // border width
    border-radius: 0;

    :deep(.n-progress-graph-line-rail),
    :deep(.n-progress-graph-line-rail .n-progress-graph-line-fill) {
      border-radius: 0;
    }
  }
}
</style>
