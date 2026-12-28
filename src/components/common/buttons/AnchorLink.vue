<script lang="ts" setup>
import { NH2 } from 'naive-ui';

import type { Component, PropType } from 'vue';
import type { AnchorLinkUrl } from '~/models/list-scroll.model';

import { useOpenLink } from '~/stores/composable/use-links';

const openLink = useOpenLink();
const props = defineProps({
  href: { type: String, required: false },
  component: {
    type: Object as PropType<Component>,
    required: false,
    default: NH2,
  },
  label: {
    type: String,
    required: false,
  },
  text: {
    type: Boolean,
    required: false,
  },
  onClick: {
    type: Function as PropType<AnchorLinkUrl['onClick']>,
    required: false,
  },
});

const onTitleClick = (e: MouseEvent) => {
  if (props.onClick) return props.onClick(e, { url: props.href, label: props.label });
  e.preventDefault();
  e.stopPropagation();
  openLink(props.href);
};
</script>

<template>
  <component
    :is="href ? 'a' : 'button'"
    v-if="href || onClick"
    :href="href || undefined"
    :type="href ? undefined : 'button'"
    class="anchor-link"
    :title="label"
    @click="onTitleClick"
    @keydown.enter.stop
  >
    <component :is="component" v-if="!text && component" class="content hover-link">
      <slot />
    </component>
    <slot v-else />
  </component>
  <template v-else>
    <component :is="component" v-if="!text && component" class="content">
      <slot />
    </component>
    <slot v-else />
  </template>
</template>

<style lang="scss" scoped>
@use '~/styles/z-index' as layers;

button.anchor-link {
  padding: 0;
  font: inherit;
  text-align: inherit;
  background: none;
  border: none;
}

.anchor-link {
  z-index: layers.$in-front;
  color: inherit;
  text-decoration: none;
  cursor: pointer;
  transition: color 0.3s var(--n-bezier);
  will-change: color;

  &:focus-visible {
    outline: 2px solid currentcolor;
    outline-offset: -2px;
  }

  .hover-link {
    transition:
      color 0.3s var(--n-bezier),
      filter 0.3s var(--n-bezier);
    will-change: color;

    &:active,
    &:focus-within,
    &:hover,
    &:focus-visible {
      color: var(--trakt-color);
    }

    &:active {
      filter: saturate(1.5);
    }
  }

  &:active,
  &:hover,
  &:focus-visible .hover-link {
    color: var(--trakt-color);
  }

  &:active {
    filter: saturate(1.5);
  }

  .content {
    margin: 0;
  }

  .content:not(.hover-link) {
    text-decoration: underline;
    text-underline-offset: 0.2rem;
  }
}
</style>
