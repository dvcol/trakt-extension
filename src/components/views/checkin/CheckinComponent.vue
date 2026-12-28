<script lang="ts" setup>
import { formatTime } from '@dvcol/common-utils/common/format';
import { NButton, NIcon, NTooltip } from 'naive-ui';
import { computed } from 'vue';

import { usePanelItem } from '~/components/common/panel/use-panel-item';
import IconCancel from '~/components/icons/IconCancel.vue';
import IconMovie from '~/components/icons/IconMovie.vue';
import IconScreen from '~/components/icons/IconScreen.vue';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import {
  type CheckinQuery,
  isWatchingMovie,
  isWatchingShow,
  useCancelWatching,
  useWatchingProgress,
} from '~/stores/composable/use-watching';
import { useWatchingStore, useWatchingStoreRefs } from '~/stores/data/watching.store';
import { useI18n } from '~/utils/i18n.utils';
import { watchMedia } from '~/utils/window.utils';

const props = defineProps({
  parentElement: {
    type: HTMLElement,
    required: false,
  },
  reverse: {
    type: Boolean,
    required: false,
    default: false,
  },
});

const i18n = useI18n('watching');

const { isWatching, watching, loading, stale, refreshing } = useWatchingStoreRefs();
const { fetchWatching } = useWatchingStore();
const retry = () =>
  fetchWatching().catch(() => Logger.warn('Unable to refresh playback'));

const isTiny = watchMedia('(max-width: 600px)');

const offset = computed(() => {
  if (!props.parentElement) return;
  return (
    Number.parseInt(
      getComputedStyle(props.parentElement).getPropertyValue('--safe-area-inset-bottom'),
      10,
    ) ||
    Number.parseInt(
      getComputedStyle(props.parentElement).getPropertyValue('--safe-area-inset-left'),
      10,
    ) ||
    Number.parseInt(
      getComputedStyle(props.parentElement).getPropertyValue('--safe-area-inset-right'),
      10,
    )
  );
});

const icon = computed(() => (watching.value?.type === 'movie' ? IconMovie : IconScreen));
const fullTitle = computed(() => {
  if (!watching.value) return '';
  if (isWatchingMovie(watching.value)) return watching.value.movie.title;
  return watching.value.episode.title;
});

const title = computed(() => {
  if (isTiny.value && watching.value && isWatchingShow(watching.value))
    return watching.value.show.title;
  return fullTitle.value;
});

const subtitle = computed(() => {
  if (!watching.value) return '';
  if (isWatchingMovie(watching.value)) return watching.value.movie.year;
  if (isWatchingShow(watching.value)) return watching.value.show.title;
  return '';
});

const episode = computed(() => {
  if (!watching.value) return '';
  if (!isWatchingShow(watching.value)) return '';
  const { season, number } = watching.value.episode;

  return `${i18n('season', 'common', 'tag')} ${season} ${i18n(
    'episode',
    'common',
    'tag',
  )} ${number}`;
});

const detailsLabel = computed(() =>
  [fullTitle.value, subtitle.value, episode.value]
    .filter(value => value !== undefined && value !== null && value !== '')
    .join(' — '),
);

const {
  elapsed: elapsedSeconds,
  duration: durationSeconds,
  progress,
} = useWatchingProgress(watching);

const elapsed = computed(() => {
  if (!elapsedSeconds.value) return '';
  return formatTime(elapsedSeconds.value);
});

const duration = computed(() => {
  if (!durationSeconds.value) return '';
  return formatTime(durationSeconds.value);
});

const type = computed(() => {
  if (!watching.value) return '';
  return i18n(watching.value.type);
});

const action = computed(() => {
  if (!watching.value) return '';
  return i18n(watching.value.action);
});

const started = computed(() => {
  if (!watching.value) return '';
  if (!watching.value.started_at) return '';
  return new Date(watching.value.started_at).toLocaleString();
});

const { cancel } = useCancelWatching();

const onCancel = async (event: MouseEvent) => {
  event.stopPropagation();
  const _watching = watching.value;
  if (!_watching) return;
  let query: CheckinQuery<typeof _watching.type>;
  if (isWatchingMovie(_watching)) {
    query = { type: _watching.type, ids: { trakt: _watching.movie.ids.trakt } };
  } else if (isWatchingShow(_watching)) {
    query = {
      type: _watching.type,
      ids: { trakt: _watching.episode.ids.trakt },
      showId: _watching.show.ids.trakt,
    };
  } else {
    Logger.error('Failed to cancel watching', { watching: _watching });
    return NotificationService.error(
      i18n('checkin_failed', 'watching'),
      new Error(`Missing movie id`),
    );
  }
  try {
    await cancel(query);
  } catch (error) {
    Logger.error('Failed to cancel watching', error);
  }
};

const { onItemClick } = usePanelItem();
const onClick = (e: MouseEvent | KeyboardEvent) => {
  if (!watching.value) return;
  if (isWatchingMovie(watching.value))
    onItemClick({
      type: 'movie',
      id: watching.value.movie.ids.trakt,
      force: e.shiftKey,
    });
  if (isWatchingShow(watching.value))
    onItemClick({
      type: 'episode',
      id: watching.value.episode.ids.trakt,
      showId: watching.value.show.ids.trakt,
      seasonNumber: watching.value.episode.season,
      episodeNumber: watching.value.episode.number,
      force: e.shiftKey,
    });
};
</script>

<template>
  <div class="wrapper">
    <div
      class="container"
      :class="{ watching: isWatching || stale, offset: offset, reverse: reverse }"
    >
      <NButton
        v-if="stale"
        class="button"
        block
        quaternary
        :loading="refreshing"
        @click="retry"
      >
        {{ i18n('retry') }}
      </NButton>
      <button
        v-else-if="isWatching"
        type="button"
        class="details"
        :aria-label="detailsLabel"
        @click="onClick"
      >
        <span class="left">
          <NIcon class="icon" :component="icon" />
          <span class="column">
            <span class="top">
              <span class="text primary ellipsis">{{ title }}</span>
              <span class="text tertiary compact">—</span>
              <span class="text secondary compact ellipsis">{{ subtitle }}</span>
              <template v-if="episode">
                <span class="text tertiary">—</span>
                <span class="text secondary ellipsis">{{ episode }}</span>
              </template>
            </span>
            <span v-if="!isTiny" class="bottom">
              <span class="tertiary ellipsis">
                {{ type }} {{ action }} {{ i18n('at') }} {{ started }}
              </span>
            </span>
          </span>
        </span>
        <span class="right">
          <span class="text secondary time">{{ elapsed }}</span>
          <span class="text tertiary compact">/</span>
          <span class="text secondary time compact">{{ duration }}</span>
        </span>
      </button>
      <NTooltip v-if="isWatching" :show-arrow="false" :delay="260" :to="parentElement">
        <span> {{ i18n('cancel', 'common', 'button') }} </span>
        <template #trigger>
          <NButton
            class="button"
            quaternary
            type="tertiary"
            :aria-label="i18n('cancel', 'common', 'button')"
            :disabled="loading"
            @click="onCancel"
          >
            <template #icon>
              <NIcon class="icon" :component="IconCancel" />
            </template>
          </NButton>
        </template>
      </NTooltip>
    </div>
    <div class="background" :style="{ '--progress': `${progress}%` }" />
  </div>
</template>

<style lang="scss" scoped>
@use '~/styles/mixin' as mixin;
@use '~/styles/z-index' as layers;
@use '~/styles/layout' as layout;

.wrapper {
  position: relative;
  backdrop-filter: blur(var(--bg-blur-4));
  transition: backdrop-filter 0.5s var(--n-bezier);

  &:active,
  &:hover {
    backdrop-filter: blur(var(--bg-blur-10));
  }

  .background {
    @include mixin.hover-background(
      $from: var(--bg-trakt-color-50),
      $to: var(--bg-trakt-color-60)
    );

    position: absolute;
    top: 0;
    left: 0;
    width: var(--progress);
    height: 100%;
    transition: width 0.5s linear;
  }

  .container {
    @include mixin.hover-background(
      $from: var(--bg-trakt-color-dark-50),
      $to: var(--bg-trakt-color-dark-60)
    );

    position: relative;
    z-index: layers.$layer-ui;
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    justify-content: space-between;
    height: 0;
    overflow: hidden;
    color: var(--white-70);
    text-wrap: balance;

    .details {
      display: flex;
      flex: 1 1 auto;
      align-items: center;
      gap: 0.25rem;
      min-width: 0;
      height: 100%;
      padding: 0;
      font: inherit;
      text-align: left;
      color: inherit;
      background: transparent;
      border: 0;
      cursor: pointer;
    }

    .left,
    .right {
      height: 100%;
    }

    .left,
    .column {
      overflow: hidden;
    }

    .left,
    .right,
    .top,
    .bottom {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      white-space: nowrap;
      transition: gap 0.5s var(--n-bezier);
    }

    .top,
    .bottom {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .left {
      flex: 1 1 auto;
    }

    .ellipsis {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .column {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      gap: 0.125rem;
      padding-right: 0.5rem;
    }

    .bottom {
      height: 0;
      overflow: hidden;
      font-size: var(--font-size-xs);
      opacity: 0;
      transition:
        height 0.5s var(--n-bezier),
        opacity 0.5s var(--n-bezier);
    }

    .icon {
      padding: 0 0.25rem 0 0.5rem;
      transition:
        scale 0.5s var(--n-bezier),
        padding 0.5s var(--n-bezier);
      scale: 1;
    }

    .button {
      height: 100%;
      flex-shrink: 0;
      padding: 0 0.5rem;
      transition: padding 0.5s var(--n-bezier);

      .icon {
        padding: 0;
        color: var(--white-80);
        scale: 0.8;
      }
    }

    .details:focus-visible,
    .button:focus-visible {
      outline: 2px solid currentcolor;
      outline-offset: -2px;
    }

    .primary {
      font-weight: bold;
    }

    .text {
      font-size: var(--font-size-xs);
    }

    .secondary {
      color: var(--white-80);
    }

    .tertiary {
      overflow: hidden;
      color: var(--white-70);
    }

    .text,
    .secondary,
    .tertiary {
      transition:
        font-size 0.5s var(--n-bezier),
        color 0.25s;
    }

    .time {
      font-variant-numeric: tabular-nums;
    }

    &.watching {
      height: layout.$safe-watching-height;

      &.offset {
        padding: 0
          max(
            calc(#{layout.$safe-area-inset-left} / 2),
            calc(#{layout.$safe-area-inset-right} / 2),
            calc(#{layout.$safe-area-inset-bottom} / 1.5)
          );
      }

      &:active,
      &:focus-within,
      &:hover {
        height: layout.$safe-watching-open-height;
        color: var(--white);

        .icon {
          color: var(--white);
        }

        .bottom {
          height: 1.125rem;
          opacity: 1;
        }

        .left,
        .right,
        .top,
        .bottom {
          gap: 0.5rem;
        }

        .left .icon {
          padding: 0 0.5rem 0 0.75rem;
          scale: 1.5;
        }

        .right .icon {
          scale: 1.2;
        }

        .button {
          padding: 0 0.875rem;
        }

        .text {
          font-size: var(--font-size-sm);
        }

        .text,
        .secondary {
          color: var(--white);
        }

        .tertiary {
          color: var(--white-80);
        }
      }

      &.reverse {
        height: layout.$watching-height;
        padding-top: layout.$safe-area-inset-top;

        &:active,
        &:focus-within,
        &:hover {
          height: layout.$watching-open-height;
        }
      }
    }
  }

  @media (width <= 600px) {
    .compact {
      display: none;
    }
  }
}
</style>
