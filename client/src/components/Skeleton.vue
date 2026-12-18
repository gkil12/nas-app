<script setup lang="ts">
/**
 * 骨架屏。
 *
 * 数据回来之前用一组微光占位块代替「正在读取…」纯文字。
 * 行数由调用方按「真实内容大概有几行」给，避免占位块数量和真实内容
 * 差太多，导致加载完成时页面突然跳一下。
 *
 * 与 EmptyState 的分工：骨架屏是「正在等」，空状态是「等完了发现没有」，
 * 两者都不该出现「空白一片」。
 */
withDefaults(defineProps<{ rows?: number }>(), { rows: 3 });
</script>

<template>
  <view class="rows skelwrap" aria-label="加载中" role="progressbar">
    <view v-for="i in rows" :key="i" class="skel-row">
      <view class="skel r" />
      <view class="skelwrap-main">
        <view class="skel t" />
        <view class="skel m" />
      </view>
    </view>
  </view>
</template>

<style scoped>
.skelwrap {
  background: var(--glass);
  border-radius: var(--r-xl);
}
.skelwrap-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.skel-row .skel.m {
  width: 62%;
}
</style>
