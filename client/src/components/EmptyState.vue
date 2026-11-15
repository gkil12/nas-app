<script setup lang="ts">
import { haptic } from '../platform/haptic';

/**
 * 空状态。
 *
 * 空状态是这类工具型 App 里出现频率最高的界面之一（还没配对、还没选目录、
 * 队列是空的），所以给它一个独立组件，把「下一步该做什么」讲清楚。
 * 只写「暂无数据」的空状态等于什么都没说。
 */
withDefaults(
  defineProps<{
    icon?: string;
    title: string;
    desc?: string;
    actionText?: string;
  }>(),
  { icon: '○', desc: '', actionText: '' },
);
const emit = defineEmits<{ (e: 'action'): void }>();

function act(): void {
  haptic();
  emit('action');
}
</script>

<template>
  <view class="empty">
    <view class="ico">{{ icon }}</view>
    <view class="big">{{ title }}</view>
    <view v-if="desc" class="desc">{{ desc }}</view>
    <view
      v-if="actionText"
      class="btn sm act"
      role="button"
      :aria-label="actionText"
      @tap="act"
    >{{ actionText }}</view>
  </view>
</template>

<style scoped>
.ico {
  font-size: 30px;
  color: #c2cad6;
  margin-bottom: 10px;
}
.desc {
  font-size: 12px;
  line-height: 1.8;
}
.act {
  margin: 18px auto 0;
  max-width: 220px;
}
</style>
