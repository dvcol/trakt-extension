<script setup lang="ts">
import { NButton, NButtonGroup, NIcon } from 'naive-ui';

import { useTemplateRef } from 'vue';

import IconClose from '~/components/icons/IconCloseSmall.vue';
import IconPencil from '~/components/icons/IconPencil.vue';
import { useI18n } from '~/utils/i18n.utils';

const { fallback } = defineProps({
  inputId: {
    type: String,
    required: true,
  },
  label: {
    type: String,
    required: true,
  },
  border: {
    type: String,
    required: false,
  },
  fallback: {
    type: String,
    required: false,
  },
});

const color = defineModel<string>();

const i18n = useI18n('common', 'button');

const picker = useTemplateRef<HTMLInputElement>('picker');
const onColor = () => {
  picker.value?.focus();
  picker.value?.click();
};
</script>

<template>
  <div class="form-button">
    <input :id="inputId" ref="picker" v-model="color" type="color" class="color-picker" />
    <NButtonGroup
      class="color-picker-button-group"
      :style="{ '--color-picker': color ?? border }"
    >
      <NButton
        round
        tertiary
        :aria-label="i18n({ key: 'picker_for', substitutions: [label] })"
        @click="onColor"
      >
        {{ i18n('picker') }}
        <template #icon>
          <NIcon><IconPencil /></NIcon>
        </template>
      </NButton>
      <NButton
        circle
        tertiary
        type="error"
        :aria-label="i18n({ key: 'reset_color', substitutions: [label] })"
        @click="color = fallback"
      >
        <template #icon>
          <NIcon><IconClose /></NIcon>
        </template>
      </NButton>
    </NButtonGroup>
  </div>
</template>

<style scoped lang="scss">
.form-switch {
  display: flex;
  flex: 1 1 auto;
  justify-content: center;
  min-width: 5rem;
  padding: 0 0.5rem;
  font-size: 0.75rem;
}

.color-picker {
  width: 0;
  height: 2.5rem;
  padding: 0;
  border: none;
  border-radius: 0;

  &-button-group {
    button {
      border: 2px solid var(--color-picker, transparent);
      transition: border-color 0.3s var(--n-bezier);

      i {
        margin-left: -2px;
      }
    }

    :first-child {
      border-right: none;
    }

    :last-child {
      border-left: none;
    }
  }

  // The native color well has no visible width. Indicate its focus on the adjacent picker.
  &:focus-visible + .color-picker-button-group,
  &-button-group button:focus-visible {
    outline: 2px solid currentcolor;
    outline-offset: 2px;
  }
}
</style>
