<script setup lang="ts">
import { hexToRgb } from '@dvcol/common-utils/common/color';
import {
  darkTheme,
  type GlobalThemeOverrides,
  lightTheme,
  NButton,
  NResult,
  NConfigProvider,
  NLoadingBarProvider,
  NMessageProvider,
  NNotificationProvider,
} from 'naive-ui';

import { computed, ref } from 'vue';

import LoadingBarProvider from '~/components/container/LoadingBarProvider.vue';
import MessageProvider from '~/components/container/MessageProvider.vue';
import NotificationProvider from '~/components/container/NotificationProvider.vue';
import RouteRecovery from '~/components/container/RouteRecovery.vue';
// The recovery screen must work before the locale bundle loads.
import startupText from '~/i18n/en/common/startup.json';
import { NavbarService } from '~/services/navbar.service';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useWatchingStoreRefs } from '~/stores/data/watching.store';
import { useExtensionSettingsStoreRefs } from '~/stores/settings/extension.store';
import { lazyComponent } from '~/utils/lazy.utils';
import { loadShell } from '~/web/load-shell';

import '~/styles/properties.css';

const AppComponent = lazyComponent(() =>
  loadShell(() => import('~/components/AppComponent.vue')),
);

const isLight = ref(false); // watchPreferLight(); TODO implement light theme
const theme = computed(() => (isLight.value ? lightTheme : darkTheme));

const override: GlobalThemeOverrides = {
  // TODO light mode
};

const { drawer, open, dropdown } = NavbarService;
const { enabledRoutes, themeColors, brand } = useExtensionSettingsStoreRefs();
const { root, floating, reverse, startupFailure } = useAppStateStoreRefs();
const { isWatching } = useWatchingStoreRefs();

const retryStartup = () => window.location.reload();

const toRgb = (color?: string, alpha?: string) => {
  if (!color || typeof color !== 'string') return;
  const { r, g, b } = hexToRgb(color);
  return `rgb(${r} ${g} ${b}${alpha ? ` / ${alpha}` : ''})`;
};
</script>

<template>
  <div
    id="trakt-extension-root"
    ref="root"
    :style="{
      '--tab-count': enabledRoutes.length + 1,
      '--background-color': themeColors.background,
      '--trakt-color': themeColors.main,
      '--trakt-color-dark': themeColors.dark,
      '--trakt-purple-darker': themeColors.darker,
      '--bg-trakt-color': themeColors.main,
      '--bg-trakt-color-50': toRgb(themeColors.main, '0.5'),
      '--bg-trakt-color-60': toRgb(themeColors.main, '0.6'),
    }"
    :data-brand="brand"
  >
    <NConfigProvider :theme="theme" :theme-overrides="override" abstract>
      <main v-if="startupFailure" class="startup-recovery">
        <NResult
          role="alert"
          status="warning"
          :title="startupText.common__startup__title.message"
          :description="startupText[`common__startup__${startupFailure}`].message"
        >
          <template #footer>
            <NButton type="primary" @click="retryStartup">{{
              startupText.common__startup__retry.message
            }}</NButton>
          </template>
        </NResult>
      </main>
      <AppComponent v-else />
      <RouteRecovery v-if="!startupFailure" />

      <NLoadingBarProvider
        :to="root"
        :loading-bar-style="{ loading: { '--n-color-loading': 'var(--white)' } }"
      >
        <LoadingBarProvider />
      </NLoadingBarProvider>

      <NMessageProvider
        :to="root"
        :max="2"
        :container-class="
          [
            'message-container',
            drawer ? 'has-drawer' : '',
            open ? 'drawer-visible' : '',
            floating ? 'floating' : '',
            reverse ? 'reverse' : '',
            isWatching ? 'watching' : '',
          ]
            .filter(Boolean)
            .join(' ')
        "
      >
        <MessageProvider />
      </NMessageProvider>

      <NNotificationProvider
        :to="root"
        :max="2"
        :container-class="
          [
            'notification-container',
            drawer ? 'has-drawer' : '',
            open ? 'drawer-visible' : '',
            dropdown ? 'dropdown-visible' : '',
            floating ? 'floating' : '',
            reverse ? 'reverse' : '',
            isWatching ? 'watching' : '',
          ]
            .filter(Boolean)
            .join(' ')
        "
      >
        <NotificationProvider />
      </NNotificationProvider>
    </NConfigProvider>
  </div>
</template>

<style lang="scss">
/* stylelint-disable selector-class-pattern -- library class name */

@use '~/styles/base';
@use '~/styles/mixin' as mixin;
@use '~/styles/layout' as layout;

.startup-recovery {
  display: grid;
  box-sizing: border-box;
  min-height: 100%;
  padding: 1.5rem;
  place-items: center;
}

:host {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  height: var(--full-height);
  overflow: hidden;
  font-family:
    Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu,
    Cantarell, 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif;
  font-weight: normal;
  color: var(--color-text);
  transition:
    color 0.5s,
    background-color 0.5s;
  text-rendering: optimizelegibility;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  scrollbar-width: thin;
}

#trakt-extension-root {
  height: 100%;
  background-color: var(--background-color, transparent);
  transition: background-color 0.5s var(--n-bezier);
}

.notification-container.n-notification-container.n-notification-container {
  @include layout.navbar-transition(
    #{top layout.$navbar-transition, right layout.$navbar-transition},
    #{top layout.$navbar-transition-visible, right layout.$navbar-transition-visible},
    #{layout.$navbar-transition-delay, layout.$navbar-transition-delay-visible}
  );

  top: layout.$safe-navbar-height;

  &.drawer-visible {
    top: layout.$safe-header-open-drawer-height;
  }

  &.floating {
    top: layout.$floating-navbar-height;

    &.drawer-visible {
      top: layout.$floating-open-drawer-height;
    }
  }

  &:not(.reverse, .floating) {
    &.dropdown-visible {
      right: max(calc(100vw / var(--tab-count)), 8rem);
    }
  }

  &.reverse {
    top: calc(#{layout.$safe-area-inset-top} + 0.5rem);
  }

  &.watching {
    top: calc(#{layout.$top-safe-watching-height} + 0.5rem);
  }
}

.message-container.n-message-container.n-message-container {
  @include layout.navbar-transition(
    #{top layout.$navbar-transition, right layout.$navbar-transition},
    #{top layout.$navbar-transition-visible, right layout.$navbar-transition-visible},
    #{layout.$navbar-transition-delay, layout.$navbar-transition-delay-visible}
  );

  top: calc(#{layout.$safe-navbar-height} + 12px);

  &.drawer-visible {
    top: calc(#{layout.$safe-header-open-drawer-height} + 12px);
  }

  &.floating {
    top: calc(#{layout.$floating-navbar-height} + 12px);

    &.drawer-visible {
      top: calc(#{layout.$floating-open-drawer-height} + 12px);
    }
  }

  &.reverse {
    top: calc(#{layout.$safe-area-inset-top} + 0.5rem);

    &.watching {
      top: calc(#{layout.$top-safe-watching-height} + 0.5rem);
    }
  }

  &:not(.reverse, .floating) {
    &.dropdown-visible {
      right: max(calc(100vw / var(--tab-count)), 8rem);
    }
  }
}

.n-popover.n-popconfirm {
  @include mixin.hover-background-only(
    $from: var(--bg-color-80),
    $to: var(--bg-color-90)
  );
}

.n-popconfirm .n-popconfirm__action {
  justify-content: space-around;
}

.n-notification-container .n-notification,
.n-message-wrapper .n-message,
.n-dropdown-menu,
.n-date-panel,
.n-virtual-list {
  @include mixin.hover-background(
    $from: var(--custom-bg-color, var(--bg-color-80)),
    $to: var(--custom-bg-color-hover, var(--bg-color-90))
  );
}

.n-message-wrapper .n-message {
  border-radius: 1em;
}

.n-notification-container .n-notification {
  border-radius: 0.5rem;
}

.n-notification-container .n-notification.n-notification--error-type,
.n-message-wrapper .n-message.n-message--error-type {
  --custom-bg-color: var(--bg-color-error-80);
  --custom-bg-color-hover: var(--bg-color-error);
}

.n-notification-container .n-notification.n-notification--success-type,
.n-message-wrapper .n-message.n-message--success-type {
  --custom-bg-color: var(--bg-color-success-80);
  --custom-bg-color-hover: var(--bg-color-success);
}

.n-notification-container .n-notification.n-notification--info-type,
.n-message-wrapper .n-message.n-message--info-type {
  --custom-bg-color: var(--bg-color-info-80);
  --custom-bg-color-hover: var(--bg-color-info);
}

.n-notification-container .n-notification.n-notification--warning-type,
.n-message-wrapper .n-message.n-message--warning-type {
  --custom-bg-color: var(--bg-color-warning-80);
  --custom-bg-color-hover: var(--bg-color-warning);
}

.n-popselect-menu,
.n-select-menu {
  @include mixin.hover-background(
    $from: var(--custom-bg-color, var(--bg-color-60)),
    $to: var(--custom-bg-color-hover, var(--bg-color-80))
  );
}

.n-drawer-mask {
  background: var(--bg-gradient-60-90);
  // stylelint-disable-next-line property-no-vendor-prefix -- necessary for safari
  -webkit-backdrop-filter: blur(var(--bg-blur-20));
  backdrop-filter: blur(var(--bg-blur-20));
}

.n-drawer {
  background: transparent;
}

.n-tooltip.n-tooltip,
.n-popover-arrow.n-popover-arrow.n-popover-arrow {
  background: var(--custom-bg-color, var(--bg-color-60));
  // stylelint-disable-next-line property-no-vendor-prefix -- necessary for safari
  -webkit-backdrop-filter: blur(var(--bg-blur));
  backdrop-filter: blur(var(--bg-blur));

  &:active,
  &:focus-within,
  &:hover {
    background: var(--custom-bg-color-hover, var(--bg-black-90));
    // stylelint-disable-next-line property-no-vendor-prefix -- necessary for safari
    -webkit-backdrop-filter: blur(var(--custom-bg-blur-hover, var(--bg-blur-hover)));
    backdrop-filter: blur(var(--custom-bg-blur-hover, var(--bg-blur-hover)));
  }

  @media (prefers-color-scheme: light) {
    color: var(--black);
  }
}

.n-layout-sider {
  .n-layout-toggle-bar {
    right: -15px;
  }

  .n-anchor .n-anchor-link .n-anchor-link__title {
    padding-right: 0;
  }
}

.n-card {
  border-radius: 0.75rem;
}
</style>
