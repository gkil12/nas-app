<script setup lang="ts">
/**
 * 胶囊开关。
 *
 * 三端（H5/App/小程序）都有原生或内置的 switch，但外观不可控：
 * 圆角、尺寸、阴影都是平台定的，跟本产品的胶囊体系对不上。
 * 自绘一个 48×28 的胶囊只是十几行 CSS，换来的是全局一致。
 */
withDefaults(defineProps<{ modelValue: boolean; disabled?: boolean }>(), { disabled: false });
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();

function toggle(disabled: boolean, value: boolean): void {
  if (disabled) return;
  emit('update:modelValue', !value);
}
</script>

<template>
  <view
    class="sw"
    :class="{ off: !modelValue, disabled }"
    role="switch"
    :aria-checked="modelValue"
    @tap="toggle(disabled, modelValue)"
  >
    <view class="knob" />
  </view>
</template>

<style scoped>
.disabled {
  opacity: 0.45;
}
</style>
