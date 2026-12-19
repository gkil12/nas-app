<script setup lang="ts">
/**
 * 组件库对照页（临时验收页，合并前删除）。
 *
 * 目的只有一个：证明 `wot-bridge.css` 那张翻译表真的把库组件染成了本产品的颜色。
 * 这一页刻意不改任何组件级变量，全部靠 tokens → --wot-* 的语义映射生效；
 * 如果这里能看到蓝色按钮，就说明映射漏了色阶或漏了某一层。
 */
import { ref } from 'vue';
import MediaSeg, { type MediaTab } from '../../components/MediaSeg.vue';

const demoPercent = 62;
const seg = ref<MediaTab>('photo');
</script>

<template>
  <view class="wrap">
    <view class="hd">组件库对照 · 临时验收页</view>

    <view class="box">
      <view class="cap">wd-button · 实心 / 朴素 / 描边</view>
      <view class="row">
        <wd-button type="primary">开始备份</wd-button>
        <wd-button type="primary" plain>次要</wd-button>
        <wd-button type="primary" variant="text">文字</wd-button>
      </view>
    </view>

    <view class="box">
      <view class="cap">wd-progress · 8px 胶囊（对照自研 ProgressBar）</view>
      <wd-progress :percentage="demoPercent" :stroke-width="8" :show-text="false" />
    </view>

    <view class="box">
      <view class="cap">wd-switch / wd-tag / wd-badge</view>
      <view class="row">
        <wd-switch :model-value="true" />
        <wd-switch :model-value="false" />
        <wd-tag type="primary">照片</wd-tag>
        <wd-tag type="warning">待备份</wd-tag>
        <wd-badge :value="3">
          <view class="ph" />
        </wd-badge>
      </view>
    </view>

    <view class="box">
      <view class="cap">MediaSeg · 自研媒体三段（唯一的品牌件，对照上面的 wd-segmented）</view>
      <MediaSeg v-model="seg" :counts="{ photo: 1204, video: 86, music: 312 }" />
      <view class="hint">当前：{{ seg }}</view>
    </view>

    <view class="box">
      <view class="cap">wd-segmented · 页内分段（库自带，未被页面采用）</view>
      <wd-segmented :options="['照片', '视频', '音乐']" :model-value="0" />
    </view>

    <view class="box">
      <view class="cap">wd-skeleton</view>
      <wd-skeleton :rows="2" />
    </view>

    <view class="box">
      <view class="cap">wd-empty（对照自研 EmptyState）</view>
      <wd-empty description="还没有配对你的 NAS" />
    </view>

    <view class="box">
      <view class="cap">wd-cell-group</view>
      <wd-cell-group border>
        <wd-cell title="落点目录" value="/family/手机备份" />
        <wd-cell title="仅 Wi-Fi 上传" value="已开启" />
      </wd-cell-group>
    </view>
  </view>
</template>

<style scoped>
.wrap {
  padding: 18px;
}
.hd {
  font-size: 20px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 14px;
}
.box {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--r-xl);
  padding: 14px;
  margin-bottom: 12px;
}
.cap {
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin-bottom: 10px;
}
.hint {
  margin-top: 9px;
  font-size: 11px;
  color: var(--sub);
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.ph {
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--glass-2);
  border: 1px solid var(--line);
}
</style>
