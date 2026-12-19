<script setup lang="ts">
import { getCurrentInstance, onMounted, onUnmounted, ref, watch } from 'vue';
import type { MediaEntry } from '../shared/mediascan';
import { useGalleryStore } from '../stores/gallery';
import { createYielder } from '../shared/yield';

const props = defineProps<{ entries: MediaEntry[]; active: boolean; size: number; first: boolean }>();
const emit = defineEmits<{ (e: 'failed'): void }>();
const gallery = useGalleryStore();
const near = ref(props.first);
const instance = getCurrentInstance();
let observer: UniNamespace.IntersectionObserver | undefined;
onMounted(() => {
  try {
    observer = uni.createIntersectionObserver(instance?.proxy, { thresholds: [0, 0.001] });
    observer.relativeToViewport({ top: 500, bottom: 500 }).observe('.local-thumb-block', (result) => {
      near.value = result.intersectionRatio > 0;
    });
  } catch {
    near.value = true;
  }
});
onUnmounted(() => observer?.disconnect());

// 一个块覆盖约两屏。退出可视区后只保留布局，回滚时可以重新读取被淘汰的图。
watch([near, () => props.active, () => props.entries], async ([visible, active, entries], _, cleanup) => {
  if (!visible || !active || !gallery.canThumb) return;
  let cancelled = false;
  cleanup(() => { cancelled = true; });
  const yielder = createYielder(24);
  let loaded = 0;
  for (const entry of entries) {
    if (cancelled) return;
    if (gallery.thumbUrl(entry)) { loaded++; continue; }
    if (await gallery.loadThumb(entry, props.size)) loaded++;
    await yielder.maybeYield();
  }
  if (!cancelled && !loaded && entries.length) emit('failed');
}, { immediate: true });
</script>

<template>
  <view>
    <view class="local-thumb-block">
      <slot :visible="near && props.active" />
    </view>
  </view>
</template>
