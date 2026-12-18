<script setup lang="ts">
/**
 * v4「飞入家庭 NAS」的纯展示层。
 *
 * 只呈现调用方已经确认在传的真实任务（不自己造任务，不轮询计时）；
 * 最多 4 个文件、每个 2 片，共 8 个 .fly 节点，路径、缩放、轻转全走
 * CSS transform / opacity（GPU 合成层），没有 JS 逐帧循环。
 * 页面隐藏或队列暂停时不渲染（v-if 由队列页控制），减弱动效 /
 * 简化材质 / 滚动态由样式停掉动画，留静态轨迹与缩略图。
 */
import { computed } from 'vue';
import TaskPreview from './TaskPreview.vue';
import type { SourceFile } from '../core/source';

const props = defineProps<{ files: SourceFile[] }>();

/** 每条轨迹最多挑 4 个真实文件，两个相位，最多 8 片。 */
const tiles = computed(() => {
  const picked = props.files.filter(f => !!f).slice(0, 4);
  const out: { file: SourceFile; delay: number; phase: number }[] = [];
  for (const [i, file] of picked.entries()) {
    out.push({ file, delay: (i * 0.62) % 2.75, phase: 0 });
    out.push({ file, delay: (i * 0.62 + 1.32) % 2.75, phase: 1 });
  }
  return out;
});

</script>

<template>
  <view v-if="tiles.length" class="flight-scene" aria-hidden="true">
    <view class="flight-track" />
    <view
      v-for="(tile, i) in tiles"
      :key="`${tile.file.key}:${tile.phase}`"
      class="fly"
      :style="{ '--fly-delay': `${tile.delay.toFixed(2)}s`, '--fly-tilt': tile.phase ? '7deg' : '-7deg' }"
    >
      <TaskPreview :file="tile.file" class="fly-picture" />
    </view>
    <image class="flight-nas" src="/static/art/device.svg" mode="aspectFit" />
  </view>
</template>

<style scoped>
.flight-scene {
  position: relative;
  max-width: 380px;
  height: 78px;
  margin: 4px auto 13px;
  overflow: hidden;
  border-radius: 18px;
  border: 1px solid rgba(255, 255, 255, .9);
  background: radial-gradient(ellipse at 86% 42%, rgba(79, 209, 176, .2), transparent 52%), linear-gradient(120deg, rgba(232, 233, 255, .78), rgba(246, 246, 255, .62) 55%, rgba(225, 247, 241, .72));
  pointer-events: none;
}
.flight-track {
  position: absolute;
  left: 5%; right: 22%; top: 22%; bottom: 16%;
  border-radius: 50%;
  border-top: 2px dashed rgba(83, 88, 245, .3);
  border-left: 2px dashed rgba(83, 88, 245, .12);
  transform: rotate(8deg);
}
.flight-nas { position: absolute; right: 11%; bottom: 4px; width: 74px; height: 60px; opacity: .94; filter: drop-shadow(0 7px 9px rgba(87, 85, 200, .18)); }
.fly {
  position: absolute;
  left: 8%;
  top: 25px;
  width: 36px;
  height: 36px;
  border-radius: 11px;
  border: 2px solid rgba(255, 255, 255, .96);
  box-shadow: 0 7px 13px -7px rgba(73, 62, 160, .55);
  will-change: transform, opacity;
  animation: fly-to-nas 2.75s cubic-bezier(.36, .04, .2, 1) var(--fly-delay, 0s) infinite;
}
.fly :deep(.task-preview) { width: 32px; height: 32px; border-radius: 9px; background: #ecebff; }
.fly :deep(.action-symbol) { width: 17px; height: 17px; }

@keyframes fly-to-nas {
  0% { transform: translate(0, 14px) scale(.7) rotate(var(--fly-tilt, -6deg)); opacity: 0; }
  10% { opacity: 1; }
  36% { transform: translate(70px, -5px) scale(.9) rotate(0deg); opacity: 1; }
  72% { transform: translate(150px, 8px) scale(.82) rotate(3deg); opacity: 1; }
  100% { transform: translate(188px, -2px) scale(.34) rotate(8deg); opacity: 0; }
}

/* 减弱动效 / 简化材质 / 滚动态：整块不展示，避免留一个 78px 的空装饰条占位。 */
@media (prefers-reduced-motion: reduce) {
  .flight-scene { display: none; }
}
html[data-mat="simple"] .flight-scene, body.perf-simple .flight-scene, body.perf-low .flight-scene { display: none; }
</style>
