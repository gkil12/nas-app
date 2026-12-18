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
  <view class="prog" :class="{ ok }" role="progressbar" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.max(0, Math.min(100, percent))">
    <wd-progress
      :percentage="Math.max(0, Math.min(100, percent))"
      :color="ok ? 'var(--st-done)' : 'var(--st-running)'"
      :hide-text="true"
      :duration="0"
    />
  </view>
</template>

<style scoped>
/* 外层只留进度轨道的高度，避免组件默认的文字行高把色条推到下边缘。 */
.prog {
  --wot-progress-height: 100%;
  --wot-progress-bar-height: 100%;
  --wot-progress-bg: var(--track);
}
</style>
