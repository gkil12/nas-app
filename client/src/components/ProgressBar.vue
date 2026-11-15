<script setup lang="ts">
/**
 * 胶囊进度条。
 *
 * 只接收 0–100 的整数，不在组件里做除法——百分比的口径统一由 shared/human.ts#percent
 * 负责，避免「卡片上 51%、详情页 50%」这种对不上的情况。
 */
withDefaults(defineProps<{ percent: number; ok?: boolean }>(), { ok: false });
</script>

<template>
  <view class="prog" :class="{ ok }">
    <view class="bar" :style="{ width: `${Math.max(0, Math.min(100, percent))}%` }" />
  </view>
</template>
