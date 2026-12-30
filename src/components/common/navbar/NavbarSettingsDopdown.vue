<script setup lang="ts">
import { chromeRuntimeId } from '@dvcol/web-extension-utils/chrome/runtime';

import { createTab } from '@dvcol/web-extension-utils/chrome/tabs';

import { NAvatar, NDropdown, NEllipsis, NIcon } from 'naive-ui';

import { computed, h, nextTick, onBeforeUnmount, ref, useTemplateRef } from 'vue';

import { useRouter } from 'vue-router';

import type { ArrayElement } from '@dvcol/common-utils/common';
import type { DropdownOption, DropdownProps } from 'naive-ui';
import type { Component, PropType } from 'vue';

import IconAccount from '~/components/icons/IconAccount.vue';
import IconAccountAdd from '~/components/icons/IconAccountAdd.vue';
import IconExternalLink from '~/components/icons/IconExternalLink.vue';
import IconLogOut from '~/components/icons/IconLogOut.vue';

import { getRouteIcon, Route } from '~/models/router.model';
import { Logger } from '~/services/logger.service';
import { NavbarService } from '~/services/navbar.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { ExternaLinks } from '~/settings/external.links';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStoreRefs } from '~/stores/settings/extension.store';
import { useLogout } from '~/stores/settings/use-logout';
import { defaultUser, useUserSettingsStoreRefs } from '~/stores/settings/user.store';

import { useI18n } from '~/utils/i18n.utils';

import { focusStaysWithin } from '~/utils/window.utils';

const i18n = useI18n('navbar', 'settings');
const loginMessage = useI18n('login');
const router = useRouter();

const { auths, user } = useAuthSettingsStoreRefs();
const { userSetting, userSettings, userSettingLoading } = useUserSettingsStoreRefs();
const { enabledRoutes } = useExtensionSettingsStoreRefs();

const avatar = computed(() => userSetting.value?.user?.images?.avatar?.full);
const username = computed(() => userSetting.value?.user?.username);

const fallback = ref<boolean>(!chromeRuntimeId);
const onAvatarError = (event: Event) => {
  Logger.error('Failed to fetch avatar', event);
  fallback.value = true;
};

const { parentElement, routes } = defineProps({
  parentElement: {
    type: HTMLElement,
    required: true,
  },
  routes: {
    type: Array as PropType<Route[]>,
    required: false,
    default: () => [],
  },
  compact: {
    type: Boolean,
    required: false,
    default: false,
  },
});

const users = computed(() => {
  return Object.keys(auths.value).filter(
    key =>
      auths.value[key]?.trakt?.access_token && key !== user.value && key !== defaultUser,
  );
});

const toOption = (
  key: string,
  icon: Component | string,
  label?: string,
  disabled?: boolean,
): ArrayElement<DropdownProps['options']> => {
  return {
    label: label ?? i18n(key),
    key,
    disabled,
    props: { role: 'menuitem', tabindex: -1, 'aria-disabled': disabled },
    icon: () => {
      if (typeof icon === 'string') {
        return h(NAvatar, { src: icon, size: 16, round: true });
      }
      return h(NIcon, null, { default: () => h(icon) });
    },
  };
};

const { floating, reverse } = useAppStateStoreRefs();
const options = computed<DropdownOption[]>(() => {
  const baseOptions: DropdownOption[] = [
    toOption(Route.Settings, getRouteIcon(Route.Settings)),
    toOption(Route.About, getRouteIcon(Route.About)),
    { type: 'divider', key: 'external-links' },
    toOption('trakt', IconExternalLink),
    { type: 'divider', key: 'session-divider' },
    toOption('login', IconAccountAdd),
    toOption('logout', IconLogOut),
  ];

  const _routes = [];
  if (routes?.length) {
    _routes.push(
      ...routes.map(route =>
        toOption(route, getRouteIcon(route), i18n(route.toLowerCase(), 'route')),
      ),
    );
    _routes.push({ type: 'divider', key: 'routes-divider' });
  }

  if (!users.value.length) return [..._routes, ...baseOptions];
  return [
    ..._routes,
    ...users.value.map(key =>
      toOption(
        `user-${key}`,
        (chromeRuntimeId && userSettings.value[key]?.user?.images?.avatar?.full) ||
          IconAccount,
        userSettings.value[key]?.user?.username ?? key,
        userSettingLoading.value,
      ),
    ),
    { type: 'divider', key: 'users-divider' },
    ...baseOptions,
  ];
});

const optionsReversed = computed(() =>
  reverse.value ? [...options.value].reverse() : options.value,
);

const { loadUser, logout } = useLogout();

const { dropdown } = NavbarService;
const trigger = useTemplateRef<HTMLButtonElement>('trigger');

/** Focus actual options so keyboard navigation stays local to the menu. */
const menuItems = () =>
  Array.from(
    parentElement.querySelectorAll<HTMLElement>(
      '.settings-dropdown [role="menuitem"]:not([aria-disabled="true"])',
    ),
  );

/** Start at the end nearest the trigger when the bar is at the bottom. */
const openMenu = async (event: KeyboardEvent | MouseEvent) => {
  if (event instanceof MouseEvent && event.detail > 0) return;
  event.preventDefault();
  event.stopPropagation();
  if (event instanceof KeyboardEvent && event.repeat) return;

  dropdown.value = true;
  await nextTick();
  let last = reverse.value;
  if (event instanceof KeyboardEvent && event.key.startsWith('Arrow')) {
    last = event.key === 'ArrowUp';
  }
  menuItems()
    .at(last ? -1 : 0)
    ?.focus();
};

/** Leave Tab to the browser after restoring the trigger's place in the tab order. */
const onMenuKey = (event: KeyboardEvent) => {
  const { key, target } = event;
  if (!dropdown.value || !(target instanceof HTMLElement)) return;
  if (key === 'Escape' || key === 'Tab') {
    if (key === 'Escape') event.preventDefault();
    trigger.value?.focus();
    dropdown.value = false;
    return;
  }
  if (key === 'Enter' || key === ' ') {
    event.preventDefault();
    if (!event.repeat) target.click();
    return;
  }
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
  event.preventDefault();
  const items = menuItems();
  const next = items.indexOf(target) + (key === 'ArrowUp' ? -1 : 1);
  items.at(next % items.length)?.focus();
};

/** A delayed pointer exit must not close a keyboard-owned menu. */
const onVisibility = (visible: boolean) => {
  if (!trigger.value) return;
  if (!visible && parentElement.querySelector('.settings-dropdown:focus-within')) return;
  dropdown.value = visible;
};

/** Ignore changes between options in the same menu. */
const onMenuBlur = (event: FocusEvent) => {
  if (!focusStaysWithin(event)) dropdown.value = false;
};

onBeforeUnmount(() => {
  dropdown.value = false;
});

const onSelect: DropdownProps['onSelect'] = async (key: string) => {
  if (parentElement.querySelector('.settings-dropdown:focus-within')) {
    trigger.value?.focus();
  }
  dropdown.value = false;
  switch (key) {
    case 'trakt':
      return createTab({
        url: ExternaLinks.trakt[TraktService.isStaging ? 'staging' : 'production'],
      });
    case 'login':
      try {
        await TraktService.approve({ prompt: true });
      } catch {
        NotificationService.message.error(loginMessage('redirect_failed'));
      }
      return;
    case 'logout':
      return logout();
    default:
      if (Object.values(Route).includes(key as Route)) return router.push({ name: key });
      if (key.startsWith('user-')) {
        return loadUser(key.slice('user-'.length));
      }
      Logger.error('Unknown key:', key);
  }
};

const placement = computed(() => {
  if (reverse.value) return 'top';
  if (floating.value) return 'bottom';
  return 'bottom-start';
});
</script>

<template>
  <NDropdown
    trigger="hover"
    :delay="0"
    role="menu"
    :aria-label="i18n('settings')"
    :keyboard="false"
    :show="dropdown"
    :options="optionsReversed"
    :to="parentElement"
    :placement="placement"
    size="small"
    class="settings-dropdown"
    :class="{ floating, reverse }"
    :style="{ '--tab-count': enabledRoutes.length + 1 }"
    :on-update:show="onVisibility"
    @select="onSelect"
    @keydown="onMenuKey"
    @focusout="onMenuBlur"
  >
    <button
      ref="trigger"
      type="button"
      class="settings-trigger"
      aria-haspopup="menu"
      :aria-label="i18n('settings')"
      :aria-expanded="dropdown"
      @click="openMenu"
      @keydown.enter.space.up.down="openMenu"
      @keydown.esc.tab="onMenuKey"
    >
      <NEllipsis
        v-if="!compact"
        style="max-width: calc(100vw / 6 - 0.25rem - 3px - 1.75rem); margin-left: 0.25rem"
        :tooltip="{
          to: parentElement,
          placement: 'left',
          delay: 1000,
        }"
      >
        {{ username ?? i18n(Route.Settings.toLowerCase()) }}
      </NEllipsis>

      <NAvatar
        v-if="!fallback && avatar"
        :src="avatar"
        class="avatar"
        round
        size="small"
        color="transparent"
        :style="{ '--n-avatar-size-override': '1.3125rem' }"
        :on-error="onAvatarError"
      />
      <NIcon v-else style="margin-left: -0.25rem" size="1.25em">
        <IconAccount />
      </NIcon>
    </button>
  </NDropdown>
</template>

<style lang="scss">
@use '~/styles/layout' as layout;

.settings-trigger {
  display: flex;
  align-items: center;
  justify-content: space-around;
  gap: 0.75rem;
  padding: 0;
  font: inherit;
  color: inherit;
  background: none;
  border: none;
  cursor: pointer;
}

.settings-trigger:focus-visible,
.settings-dropdown [role='menuitem']:focus-visible {
  outline: 2px solid currentcolor;
  outline-offset: -2px;
}

.settings-dropdown {
  min-width: max(calc(100vw / var(--tab-count)), 8rem);
  max-width: 20rem;
  margin-top: 0.75rem;
  margin-right: -0.25rem;
  text-align: left;

  &.floating {
    min-width: max(calc(#{layout.$floating-navbar-width} / var(--tab-count)), 8rem);
    margin-right: 0;
  }

  &.reverse {
    margin-right: -0.5rem;
  }
}
</style>
