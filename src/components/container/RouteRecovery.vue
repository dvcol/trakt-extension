<script setup lang="ts">
import { RouterLink } from 'vue-router';

import startupText from '~/i18n/en/common/startup.json';
import { useRouterStoreRefs } from '~/stores/router.store';

const { retryRoute } = useRouterStoreRefs();
</script>

<template>
  <aside v-if="retryRoute" class="route-recovery" role="alert">
    <span>{{ startupText.common__startup__route.message }}</span>
    <RouterLink :to="retryRoute">{{
      startupText.common__startup__retry.message
    }}</RouterLink>
  </aside>
</template>

<style lang="scss">
.route-recovery {
  position: fixed;
  right: 1rem;
  bottom: calc(1rem + env(safe-area-inset-bottom));
  left: 1rem;
  z-index: 3000;
  display: flex;
  align-items: center;
  gap: 1rem;
  box-sizing: border-box;
  max-width: 32rem;
  margin: auto;
  padding: 1rem;
  font-size: 0.875rem;
  line-height: 1.4;
  color: var(--color-text);
  background: var(--background-color, #181818);
  border: 1px solid currentcolor;
  border-radius: 0.5rem;

  a {
    flex-shrink: 0;
    padding: 0.5rem;
    color: inherit;
    text-decoration: underline;
  }
}
</style>
