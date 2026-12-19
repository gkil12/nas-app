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
// 保留调用页现有的标识，避免依赖手机是否安装了对应的符号字体。
const iconNames: Record<string, string> = {
  '☁': 'server', '⌕': 'search', '▱': 'files', '▤': 'document', '▣': 'media',
  '⇅': 'index', '✓': 'check', '○': 'guest-inbox',
};
const emit = defineEmits<{ (e: 'action'): void }>();

function act(): void {
  haptic();
  emit('action');
}
</script>

<template>
  <view class="empty">
    <view class="empty-art" :class="{ success: icon === '✓' }" aria-hidden="true">
      <image class="action-symbol" :src="`/static/nav/${iconNames[icon] || 'guest-inbox'}.svg`" />
    </view>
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
.empty-art { display: grid; place-items: center; width: 64px; height: 64px; margin: 0 auto 16px; border-radius: 50%; background: var(--surface-warm); }
.empty-art.success { background: var(--surface-cool); }
.empty-art .action-symbol { width: 29px; height: 29px; }
.empty .big { color: var(--text); font-size: 17px; font-weight: 650; line-height: 1.5; }
.desc {
  max-width: 290px;
  margin: auto;
  font-size: 13px;
  line-height: 1.7;
}
.act {
  margin: 18px auto 0;
  max-width: 220px;
}
</style>
