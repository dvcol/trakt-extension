<script lang="ts" setup>
import { wait } from '@dvcol/common-utils/common/promise';
import { NProgress, NSkeleton, NSpin } from 'naive-ui';

import {
  computed,
  onBeforeUnmount,
  onMounted,
  type PropType,
  ref,
  toRefs,
  watch,
} from 'vue';

import AnimatedNumber from './AnimatedNumber.vue';

import { Rating } from '~/models/rating.model';
import { debounce } from '~/utils/debounce.utils';

const props = defineProps({
  from: {
    type: Number,
    required: false,
    default: 0,
  },
  progress: {
    type: Number,
    required: true,
  },
  progressStep: {
    type: Number,
    required: false,
    default: 10,
  },
  duration: {
    type: Number,
    required: false,
    default: 1000,
  },
  delay: {
    type: Number,
    required: false,
    default: 50,
  },
  precision: {
    type: Number,
    required: false,
    default: 0,
  },
  unit: {
    type: String,
    required: false,
  },
  loading: {
    type: Boolean,
    required: false,
    default: false,
  },
  editable: {
    type: Boolean,
    required: false,
    default: false,
  },
  container: {
    type: Object as PropType<HTMLElement>,
    required: false,
  },
  transform: {
    type: Function as PropType<(progress: number) => number>,
    required: false,
  },
});

const emit = defineEmits<{
  (e: 'onEditing', editing: boolean): void;
  (e: 'onEdit', progress: number): void;
  (e: 'onEditProgress', progress: number): void;
}>();

const { progress, delay, container, duration, editable, transform } = toRefs(props);

const _progress = ref(0);

const progressRef = ref<InstanceType<typeof NProgress>>();
const containerRef = computed(() => container?.value ?? progressRef.value?.$el);

const editing = ref(false);
const angleProgress = ref(_progress.value);

const emitProgress = computed(() => {
  if (!transform?.value || typeof transform.value !== 'function') {
    return angleProgress.value;
  }
  return transform.value(angleProgress.value);
});

const dirtyProgress = computed(() => emitProgress.value !== _progress.value);

const debounceEmitProgress = debounce(
  () => emit('onEditProgress', angleProgress.value),
  500,
);

const editProgress = computed(() => {
  if (!dirtyProgress.value) return _progress.value;
  debounceEmitProgress();
  return angleProgress.value;
});

const progressDuration = computed(() =>
  editing.value ? 100 : duration.value - delay.value,
);

const color = computed(() => {
  if (editProgress.value <= Rating.Bad * 10) return 'color-error';
  if (editProgress.value <= Rating.Mediocre * 10) return 'color-warning';
  if (editProgress.value <= Rating.Good * 10) return 'color-info';
  return 'color-primary';
});

const preview = ({ clientX, clientY }: MouseEvent | Touch) => {
  if (!progressRef.value?.$el) return;
  // Get the bounding rectangle of the tracking box
  const rect = progressRef.value?.$el.getBoundingClientRect();

  // Calculate the mouse position relative to the tracking box
  const mouseX = clientX - (rect.left + rect.width / 2);
  const mouseY = rect.top + rect.height / 2 - clientY;

  // Convert (x, y) to angle in radians then in degrees
  let degrees = Math.atan2(mouseX, mouseY) * (180 / Math.PI) - 180;

  // Adjust angle to 0-360° range
  if (degrees < 0) degrees += 360;
  angleProgress.value = Math.round(degrees / 3.6);
};

let dragging = false;
const resetPreview = () => {
  dragging = false;
  editing.value = false;
  emit('onEditing', false);
  angleProgress.value = _progress.value;
};

const onProgress = (value: number) => {
  if (!editable.value || props.loading) return;
  if (editing.value) resetPreview();
  angleProgress.value = Math.min(100, Math.max(0, value));
};

/** Drop the preview before submitting. A rejected score can leave both focus and the saved value unchanged. */
const submit = () => {
  const score = emitProgress.value;
  resetPreview();
  if (score !== _progress.value) emit('onEdit', score);
};

const onEnter = (event: KeyboardEvent) => {
  if (!editable.value || props.loading || event.repeat) return;
  submit();
};

const beginPreview = () => {
  editing.value = true;
  emit('onEditing', true);
  progressRef.value?.$el?.focus();
};

const onMouseMove = (event: MouseEvent) => {
  if (editing.value && !dragging) preview(event);
};

/** A tap already produces a click. Use its position before deciding which score to submit. */
const onClick = (event: MouseEvent) => {
  if (!editable.value || props.loading) return;
  const confirming = editing.value;
  if (!confirming) beginPreview();
  preview(event);
  if (confirming) submit();
};

/** Only a drag that began on this dial owns the touch release. */
const onTouchMove = (event: TouchEvent) => {
  if (!editable.value || props.loading || !event.cancelable) return;
  if (event.touches.length !== 1) return resetPreview();
  event.preventDefault();
  if (!editing.value) beginPreview();
  dragging = true;
  preview(event.touches[0]);
};

const onTouchEnd = (event: TouchEvent) => {
  if (!dragging) return;
  event.preventDefault();
  if (event.touches.length || event.changedTouches.length !== 1) return resetPreview();
  preview(event.changedTouches[0]);
  submit();
};

onMounted(async () => {
  watch(
    () => props.loading,
    loading => {
      if (loading && editable.value) resetPreview();
    },
  );
  watch(
    progress,
    async val => {
      if (!editable.value) await wait(delay.value);
      _progress.value = val;
      if (!editing.value) angleProgress.value = val;
    },
    { immediate: true },
  );
  watch(
    containerRef,
    (_new, _old) => {
      _old?.removeEventListener('mousemove', onMouseMove);
      if (editable.value) _new?.addEventListener('mousemove', onMouseMove);
    },

    { immediate: true },
  );
});

onBeforeUnmount(() => {
  _progress.value = 0;
  containerRef.value?.removeEventListener('mousemove', onMouseMove);
});
</script>

<template>
  <NSpin v-show="loading" class="spin" size="large">
    <NProgress class="progress" type="circle">
      <NSkeleton class="skeleton" text round />
    </NProgress>
  </NSpin>
  <NProgress
    v-show="!loading"
    ref="progressRef"
    class="progress custom-color"
    :class="{ editing, editable }"
    type="circle"
    :percentage="editProgress"
    :style="{
      '--duration': `${progressDuration}ms`,
      '--custom-progress-color': `var(--${color})`,
    }"
    :tabindex="editable ? 0 : undefined"
    @click="onClick"
    @keydown.enter="onEnter"
    @keydown.up.prevent="onProgress(emitProgress + progressStep)"
    @keydown.down.prevent="onProgress(emitProgress - progressStep)"
    @keydown.esc="resetPreview"
    @touchmove="onTouchMove"
    @touchend="onTouchEnd"
    @touchcancel.passive="resetPreview"
    @blur="resetPreview"
  >
    <span v-if="editing">{{ emitProgress }}</span>
    <AnimatedNumber
      v-else
      :from="from"
      :to="editProgress"
      :duration="duration"
      :precision="precision"
      :disabled="!_progress"
      :unit="unit"
    />
  </NProgress>
</template>

<style lang="scss" scoped>
.spin,
.progress {
  --progress-size: 3.7rem !important;

  &.editable {
    cursor: grab;
  }

  &.editing {
    cursor: grabbing;
  }
}

.custom-color {
  --n-fill-color: var(--custom-progress-color, var(--color-info)) !important;
}

.spin {
  --n-opacity-spinning: 1 !important;
  --n-size: var(--progress-size) !important;
  --n-color: var(--text-color-disabled) !important;

  .skeleton {
    width: 2ch;
  }
}

.progress {
  width: var(--progress-size) !important;
  border: 2px solid transparent;
  border-radius: 50%;
  outline: none;

  &:focus-visible {
    border: 2px solid var(--custom-progress-color, var(--color-info));
  }

  :deep(path.n-progress-graph-circle-fill) {
    transition:
      opacity var(--duration) var(--n-bezier),
      stroke var(--duration) var(--n-bezier),
      stroke-dasharray var(--duration) var(--n-bezier) !important;
  }

  :deep(.n-statistic .n-statistic-value) {
    margin: 0;
  }
}

.statistics {
  --n-value-font-size: 1rem !important;

  font-variant-numeric: tabular-nums;
  align-self: center;

  .unit {
    padding-left: 0.125rem;
    color: var(--white-50);
  }

  &.disabled {
    --n-value-text-color: var(--text-color-disabled) !important;
  }
}
</style>
