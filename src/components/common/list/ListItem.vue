<script setup lang="ts">
import { NButtonGroup, NEmpty, NFlex, NSkeleton, NTime, NTimelineItem } from 'naive-ui';

import { computed, onBeforeUnmount, onMounted, type PropType, ref, toRefs } from 'vue';

import type { PosterItem } from '~/models/poster.model';

import ListItemPanel from '~/components/common/list/ListItemPanel.vue';
import PosterComponent from '~/components/common/poster/PosterComponent.vue';
import {
  type ListScrollItem,
  ListScrollItemType,
  type RowHighlight,
} from '~/models/list-scroll.model';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useI18n } from '~/utils/i18n.utils';

const props = defineProps({
  item: {
    type: Object as PropType<ListScrollItem>,
    required: true,
  },
  height: {
    type: Number,
    required: false,
  },
  poster: {
    type: String,
    required: false,
  },
  backdrop: {
    type: Boolean,
    required: false,
  },
  posterType: {
    type: String as PropType<PosterItem['type']>,
    required: false,
  },
  color: {
    type: String,
    required: false,
  },
  lineType: {
    type: String as PropType<'dashed' | 'default'>,
    required: false,
    default: 'default',
  },
  noHeader: {
    type: Boolean,
    required: false,
  },
  nextHasHeader: {
    type: Boolean,
    required: false,
  },
  hideDate: {
    type: Boolean,
    required: false,
  },
  hideTime: {
    type: Boolean,
    required: false,
  },
  hidePoster: {
    type: Boolean,
    required: false,
  },
  contentHeight: {
    type: Number,
    required: false,
    default: 1,
  },
  hover: {
    type: Boolean,
    required: false,
  },
  scrollIntoView: {
    type: Boolean,
    required: false,
  },
  showProgress: {
    type: Boolean,
    required: false,
    default: false,
  },
  showPlayed: {
    type: Boolean,
    required: false,
    default: false,
  },
  showCollected: {
    type: Boolean,
    required: false,
    default: false,
  },
  showWatching: {
    type: Boolean,
    required: false,
    default: false,
  },
  showTagLoader: {
    type: Boolean,
    required: false,
  },
});

const emit = defineEmits<{
  (e: 'highlight', event: RowHighlight): void;
  (e: 'onItemClick', event: { item: ListScrollItem; force?: boolean }): void;
  (e: 'onScrollIntoView', event: { item: ListScrollItem; ref?: HTMLDivElement }): void;
  (e: 'onScrollOutOfView', event: { item: ListScrollItem; ref?: HTMLDivElement }): void;
}>();

const i18n = useI18n('list', 'item');

const { item, noHeader, nextHasHeader, poster, hideDate, scrollIntoView, height, color } =
  toRefs(props);

const { root } = useAppStateStoreRefs();
const itemRef = ref<
  Omit<InstanceType<typeof NTimelineItem>, '$el'> & { $el?: HTMLDivElement }
>();
const buttons = ref<InstanceType<typeof NButtonGroup> & { $el?: HTMLDivElement }>();

const focusin = ref(false);
const focusTimeout = ref<ReturnType<typeof setTimeout>>();
const toggleFocusin = (focus: boolean) => {
  clearTimeout(focusTimeout.value);
  if (focus) {
    focusin.value = true;
    return;
  }
  focusTimeout.value = setTimeout(() => {
    focusin.value = false;
  }, 100);
};

const open = ref(false);
const dragged = ref(0);

const hoverTimeout = ref<ReturnType<typeof setTimeout>>();
const overOpen = (e: MouseEvent) => {
  clearTimeout(hoverTimeout.value);
  if (open.value) return;
  if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
  const offsetWidth = (root.value?.clientWidth ?? window.innerWidth) - e.clientX;
  if (offsetWidth > 50) return;
  hoverTimeout.value = setTimeout(() => {
    open.value = true;
  }, 100);
};

const date = computed(() => item.value.date?.current);

/** Leave the focused date highlighted even when the pointer leaves the list. */
const onHover = (event: MouseEvent, active: boolean) => {
  emit('highlight', { date, source: 'pointer', active });
  open.value = active && (event.altKey || event.ctrlKey);
  if (active) return overOpen(event);
  dragged.value = 0;
  clearTimeout(hoverTimeout.value);
};

const onFocus = (active: boolean) => {
  emit('highlight', { date, source: 'focus', active });
};

const touchStart = ref<TouchEvent>();
const initialDrag = ref(0);

const onTouchStart = (e: TouchEvent) => {
  touchStart.value = e;
  initialDrag.value = dragged.value;
};

const onToucheMove = (e: TouchEvent) => {
  const _width = buttons.value?.$el?.clientWidth;
  if (!_width) return;
  const _start = touchStart.value?.targetTouches?.[0].clientX;
  if (!_start) return;
  const _end = e.changedTouches?.[0].clientX;
  if (!_end) return;
  const diff = _start - _end;
  const initial = initialDrag.value;
  const percent = initial + (diff / _width) * 100;
  dragged.value = Math.min(100, Math.max(0, percent));
};

const onTouchEnd = (e: TouchEvent) => {
  if (dragged.value > 50) dragged.value = 100;
  else dragged.value = 0;
};

const noHead = computed(
  () => !hideDate.value && (noHeader.value || item?.value?.date?.sameDayAsPrevious),
);
const nextHasHead = computed(
  () => hideDate.value || nextHasHeader.value || !item?.value?.date?.sameDayAsNext,
);

const isToday = computed(
  () => date.value?.toLocaleDateString() === new Date().toLocaleDateString(),
);

const year = new Date().getFullYear();
const sameYear = computed(() => date.value?.getFullYear() === year);
const loading = computed(() => item?.value?.loading);

onMounted(() => {
  if (!scrollIntoView.value) return;
  emit('onScrollIntoView', {
    item: item?.value,
    ref: itemRef.value?.$el,
  });
});

onBeforeUnmount(() => {
  clearTimeout(hoverTimeout.value);
  clearTimeout(focusTimeout.value);
  // A virtual row can disappear without a blur or mouseleave event.
  onFocus(false);
  emit('highlight', { date, source: 'pointer', active: false });
  if (!scrollIntoView.value) return;
  emit('onScrollOutOfView', {
    item: item?.value,
    ref: itemRef.value?.$el,
  });
});

const itemHeight = computed(() => (height?.value ? `${height.value}px` : undefined));

const onClick = (e: MouseEvent | KeyboardEvent) =>
  emit('onItemClick', { item: item.value, force: e.shiftKey });

/** Only the row itself owns these shortcuts. Links and quick actions handle their own keys. */
const onRowKey = (event: KeyboardEvent) => {
  if (event.isComposing || event.defaultPrevented) return;
  // A held Enter can open another tab on every repeat, even if a link stops propagation.
  if (event.repeat) {
    if (event.key === 'Enter') event.preventDefault();
    return;
  }
  if (event.target !== event.currentTarget) return;
  if (event.key === 'Enter') return onClick(event);
  if (event.key === 'Alt' || event.key === 'Control') open.value = !open.value;
};
</script>

<template>
  <NTimelineItem
    ref="itemRef"
    :key="item.key"
    tabindex="0"
    class="timeline-item"
    :class="{
      'no-header': noHead,
      'next-has-header': nextHasHead,
      'show-date': !hideDate,
    }"
    :style="{
      '--list-item-height': itemHeight,
    }"
    :data-id="item.id"
    :data-index="item.index"
    :data-key="item.key"
    :data-type="item.type"
    :aria-label="item.title"
    :line-type="loading ? 'dashed' : lineType"
    :color="loading ? 'grey' : 'var(--trakt-color-dark)'"
    @click="onClick"
    @click.middle="open = !open"
    @keydown.capture="onRowKey"
    @focusin="onFocus(true)"
    @focusout="onFocus(false)"
    @mouseenter.passive="onHover($event, true)"
    @mouseleave.passive="onHover($event, false)"
    @mousemove.passive="overOpen"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onToucheMove"
    @touchend.passive="onTouchEnd"
  >
    <template #icon>
      <slot name="tag" />
    </template>
    <template #header>
      <slot name="before" />
    </template>
    <template #default>
      <NFlex
        class="content"
        :class="{ 'no-border': noHead }"
        size="small"
        :theme-overrides="{ gapSmall: '0' }"
        :wrap="false"
        align="center"
      >
        <NFlex
          v-if="!hideDate"
          class="header"
          :class="{ hover: hover, today: isToday }"
          vertical
          justify="flex-start"
          align="center"
          size="small"
          :theme-overrides="{ gapSmall: '0.25rem' }"
        >
          <Transition v-if="!noHead && date" name="fade">
            <div v-if="loading" class="column">
              <NSkeleton class="loading month" text round />
              <NSkeleton class="loading day" text round />
              <NSkeleton class="loading week" text round />
            </div>
            <div v-else class="column">
              <NTime class="month" :time="date" format="MMM" />
              <NTime class="day" :time="date" format="dd" />
              <NTime class="week" :time="date" format="eee" />
              <NTime v-if="!sameYear" class="year" :time="date" format="yyyy" />
            </div>
          </Transition>
        </NFlex>

        <slot v-if="item.type === ListScrollItemType.Placeholder">
          <NFlex class="placeholder" align="center" justify="center" :wrap="false">
            <NEmpty size="large" :description="i18n('placeholder_empty')" />
          </NFlex>
        </slot>
        <NFlex v-else class="tile" :wrap="false" align="center">
          <PosterComponent
            v-if="!hidePoster"
            :item="item as PosterItem"
            :poster="poster"
            :type="posterType"
            :backdrop="backdrop"
          />
          <ListItemPanel
            :item="item"
            :loading="loading"
            :hide-date="hideDate"
            :hide-time="hideTime"
            :content-height="contentHeight"
            :show-progress="showProgress"
            :show-played="showPlayed"
            :show-collected="showCollected"
            :show-watching="showWatching"
            :show-tag-loader="showTagLoader"
          >
            <slot :item="item" :loading="loading" />
          </ListItemPanel>
          <NButtonGroup
            v-if="$slots.buttons"
            ref="buttons"
            class="tile-buttons"
            :class="{
              open: open,
              dragged: dragged > 0 && dragged < 100,
              progress: showProgress,
            }"
            :style="{ '--dragged': `${dragged}%` }"
            vertical
            @focusin="toggleFocusin(true)"
            @focusout="toggleFocusin(false)"
          >
            <slot
              name="buttons"
              :item="item"
              :open="open"
              :dragged="dragged"
              :focusin="focusin"
              :loading="loading"
            />
          </NButtonGroup>
        </NFlex>
      </NFlex>
    </template>
    <template #footer>
      <slot name="after" />
    </template>
  </NTimelineItem>
</template>

<style lang="scss" scoped>
@use '~/styles/mixin' as mixin;
@use '~/styles/z-index' as layers;
@use '~/styles/transition' as transition;
@include transition.fade;

.timeline-item {
  height: var(--list-item-height, 145px);
  margin: 0 1rem;
  outline: none;

  &.show-date {
    margin-left: 4rem;
  }

  .content {
    height: 100%;

    .tile {
      @include mixin.hover-background(
        $from: transparent,
        $to: var(--bg-color-20),
        $transition: 0.3s var(--n-bezier)
      );

      position: relative;
      flex: 1 1 auto;
      margin: 0.25rem 0;
      padding: 0.3rem 0.25rem 0.25rem;
      overflow: hidden;
      border-radius: 0.75rem;

      &-buttons {
        position: absolute;
        right: 0;
        z-index: layers.$in-front;
        box-sizing: border-box;
        min-width: min(20vw, 10rem);
        height: calc(var(--list-item-height, 100%) - 0.5rem);
        translate: calc(100% - var(--dragged));

        &:not(.dragged) {
          transition: translate 0.3s var(--n-bezier);
        }

        &:focus-within {
          transition: translate 0s;
        }

        &:focus-within,
        &.open {
          translate: 0;
        }

        &.progress {
          background: linear-gradient(to right, transparent 10%, var(--bg-black) 100%);
        }

        :first-child {
          border-top-right-radius: 0.75rem;
        }

        :last-child {
          border-bottom-right-radius: 0.75rem;
        }
      }
    }

    .placeholder {
      flex: 1 1 auto;
    }
  }

  &:focus-visible .content .tile {
    background-color: var(--bg-color-20);
    // stylelint-disable-next-line property-no-vendor-prefix -- necessary for safari
    -webkit-backdrop-filter: var(--bg-blur-hover);
    backdrop-filter: var(--bg-blur-hover);
  }

  .content .tile:active:not(:has(button:active)) {
    background-color: var(--bg-color-30);
    box-shadow: var(--inset-box-shadow);
  }

  .header {
    position: absolute;
    top: 0;
    left: -3.75rem;
    width: 3.5rem;
    min-height: 5rem;
    font-size: 14px;
    color: var(--n-text-color);
    border-top: 1px solid var(--border-grey);
    transition:
      color 0.2s var(--n-bezier),
      border 0.2s var(--n-bezier);
    pointer-events: none;

    &.today {
      color: var(--color-warning);
    }

    &.hover {
      color: var(--trakt-color);
    }

    .column {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      align-items: center;
      justify-content: space-around;
      margin-top: 0.75rem;
    }

    .month {
      font-weight: bold;
    }

    .day {
      font-size: 1.5rem;
      font-weight: bold;
    }

    .year {
      margin-top: 0.25rem;
      opacity: 0.5;
    }

    .loading {
      margin-bottom: 0.25rem;

      &.month {
        width: 1.5rem;
        height: 1rem;
      }

      &.day {
        width: 2rem;
        height: 1.25rem;
      }

      &.week {
        width: 1.6rem;
        height: 0.9rem;
      }
    }
  }

  &.no-header {
    .header {
      border-top: 1px solid transparent;
    }
  }
}
</style>

<style lang="scss">
/* stylelint-disable selector-class-pattern -- library class name */

.n-timeline.n-timeline--left-placement .timeline-item.n-timeline-item {
  .n-timeline-item-timeline {
    --n-icon-size: 12px;

    top: calc(0% - var(--n-icon-size) / 2);
  }

  &.no-header .n-timeline-item-timeline {
    &__line {
      top: 0;
    }

    &__circle {
      display: none;
    }
  }

  &:last-child .n-timeline-item-timeline {
    &__line {
      display: block;
    }
  }

  .n-timeline-item-content {
    height: 100%;
    margin-left: calc(var(--n-icon-size) + 0.125rem);
    border-top: 1px solid transparent;
    transition: border 0.2s var(--n-bezier);

    &__content {
      height: 100%;
    }

    &__meta {
      margin: 0;
    }

    &__title {
      margin: 0;
    }
  }

  &:not(.no-header) .n-timeline-item-content {
    border-top: 1px solid var(--border-grey);
  }
}
</style>
