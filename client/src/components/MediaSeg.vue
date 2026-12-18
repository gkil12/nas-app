<script setup lang="ts">
import { haptic } from '../platform/haptic';

/**
 * 媒体三段控件：照片 / 视频 / 音乐。
 *
 * **行为全部交给 `wd-segmented`**：点击、滑块定位、键盘与 aria 都是库的事。
 * 仅显示有内容的计数，避免未读完目录时把「0」误认为整个照片库为空。
 */
export type MediaTab = 'photo' | 'video' | 'music';

const props = defineProps<{
  modelValue: MediaTab;
  /** 各段数量，给了才显示；没给就不显示（0 是噪音，不是信息） */
  counts?: Partial<Record<MediaTab, number>>;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: MediaTab): void }>();

/**
 * `payload` 是库留给插槽的自定义数据；不用 `value` 当文案，
 * 因为 `value` 是程序用的标识，翻译成人话是这一层的事。
 */
const OPTIONS = [
  { value: 'photo', payload: { label: '照片' } },
  { value: 'video', payload: { label: '视频' } },
  { value: 'music', payload: { label: '音乐' } },
];

function onChange(option: { value: string | number }): void {
  const next = option.value as MediaTab;
  if (next === props.modelValue) return;
  haptic();
  emit('update:modelValue', next);
}
</script>

<template>
  <wd-segmented
    class="mseg"
    theme="card"
    :value="modelValue"
    :options="OPTIONS"
    @change="onChange"
  >
    <template #label="{ option }">
      <text>{{ option.payload.label }}</text>
      <text v-if="counts?.[option.value]" class="mseg-n">{{ counts[option.value] }}</text>
    </template>
  </wd-segmented>
</template>
