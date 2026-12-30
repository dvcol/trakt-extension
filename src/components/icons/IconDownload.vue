<script lang="ts" setup>
defineProps({
  disabled: {
    type: Boolean,
    required: false,
    default: false,
  },
  freeze: {
    type: Boolean,
    required: false,
    default: false,
  },
});
</script>

<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="1em"
    height="1em"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <g
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width="1.5"
    >
      <path
        fill="none"
        :stroke-dasharray="disabled ? 0 : 14"
        :stroke-dashoffset="disabled ? 0 : 14"
        d="M6 19h12"
      >
        <animate
          v-if="!disabled"
          fill="freeze"
          attributeName="stroke-dashoffset"
          dur="0.4s"
          values="14;0"
        />
      </path>
      <path fill="currentColor" d="M12 4 h2 v6 h2.5 L12 14.5M12 4 h-2 v6 h-2.5 L12 14.5">
        <animate
          v-if="!disabled"
          attributeName="d"
          calcMode="linear"
          dur="1.5s"
          keyTimes="0;0.7;1"
          :repeatCount="freeze ? 0 : 'indefinite'"
          values="M12 4 h2 v6 h2.5 L12 14.5M12 4 h-2 v6 h-2.5 L12 14.5;M12 4 h2 v3 h2.5 L12 11.5M12 4 h-2 v3 h-2.5 L12 11.5;M12 4 h2 v6 h2.5 L12 14.5M12 4 h-2 v6 h-2.5 L12 14.5"
        />
      </path>
    </g>
  </svg>
</template>
