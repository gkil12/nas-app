<script setup lang="ts">
import { computed } from 'vue';
import { formatDuration } from '../shared/human';
import type { MediaEntry } from '../shared/mediascan';

/**
 * 九宫格选图。
 *
 * 与 `gallery` 页那个时间轴网格**不是一回事**（方案 6.2）：
 * 时间轴是「浏览」（按月分组、点开看大图），这里是「选择发送」——
 * 一个方形密排网格，右上角圆形勾选，底部一个「备份选中的 N 项」。
 * 微信里选图的肌肉记忆就是这个形状，家人不需要学。
 *
 * 布局为什么用 flex + padding 撑高而不是 grid + gap + aspect-ratio：
 * 这套界面在 Android 的 WebView 里跑，机型跨度很大。`gap`（Chrome 84）与
 * `aspect-ratio`（Chrome 88）在老 WebView 上会静默失效 —— 前者让网格粘成一坨，
 * 后者让所有格子高度塌成 0，整页只剩勾选圈浮在空白上。
 * 而这两个属性失效**不会报任何错**，所以用最老派的写法换确定性。
 */
const props = defineProps<{
  entries: MediaEntry[];
  /**
   * 选中表。key = MediaEntry.id。
   *
   * 用普通对象而不是 `Set`：`Set` 经 props 透传后，子组件里 `has()` 的变化
   * 不一定会让父组件重渲染（依赖收集发生在父的渲染函数里，而不是子的）。
   * 表现是「点了没反应」，排查起来很费劲。
   */
  picked: Record<string, boolean>;
  /** 缩略图地址提供者。页面传 gallery store 的 thumbUrl，本组件不管缓存 */
  thumbOf: (e: MediaEntry) => string;
  /** 网格列数。微信是 3~4 列，跟着屏幕宽度走 */
  cols?: number;
}>();

const emit = defineEmits<{
  (e: 'toggle', entry: MediaEntry): void;
  (e: 'open', entry: MediaEntry): void;
}>();

/** 只有 3 列和 4 列两种，用类名切换而不是 CSS 变量：变量在老 WebView 上够用，
 *  但类名是零风险的，而这里省不下什么 */
const cls = computed(() => `cols-${props.cols === 4 ? 4 : 3}`);

/** 百分比宽度要按列数算，写在模板里比拼字符串清楚 */
const widthOf = computed(() => (props.cols === 4 ? '25%' : '33.3333%'));
</script>

<template>
  <view class="pickgrid" :class="cls">
    <view v-for="e in entries" :key="e.id" class="cell-wrap" :style="{ width: widthOf }">
      <view class="cell" @tap="emit('toggle', e)" @longpress="emit('open', e)">
        <image v-if="thumbOf(e)" class="pic" :src="thumbOf(e)" mode="aspectFill" />
        <view v-else class="pic ph">
          <text>{{ e.isVideo ? '▶' : '▣' }}</text>
        </view>

        <view v-if="e.isVideo && e.durationMs" class="dur">
          <text>{{ formatDuration(e.durationMs) }}</text>
        </view>

        <view class="mark" :class="{ on: picked[e.id] }">
          <text v-if="picked[e.id]" class="tick">✓</text>
        </view>
        <view v-if="picked[e.id]" class="veil" />
      </view>
    </view>
  </view>
</template>

<style scoped>
.pickgrid {
  display: flex;
  flex-wrap: wrap;
  /* 负 margin 抵消 cell-wrap 的 padding —— 等价于 gap，但 flex 的 gap 在
     Chrome 84 之前不存在，用了会变成「所有格子紧贴」 */
  margin: -2px;
}

.cell-wrap {
  padding: 2px;
  box-sizing: border-box;
}

.cell {
  position: relative;
  width: 100%;
  /* padding-top:100% 撑出正方形。父元素宽度由百分比给出，高度自动跟随 */
  padding-top: 100%;
  border-radius: var(--r-md);
  overflow: hidden;
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
}

.pic {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
}

.ph {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: 18px;
}

.dur {
  position: absolute;
  right: 4px;
  bottom: 4px;
  padding: 1px 5px;
  border-radius: var(--r-sm);
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 10px;
  line-height: 1.5;
}

/* 选中态：一层淡蓝纱 + 右上角圆形勾选，与微信一致。
   顺序上 veil 在 mark 之前渲染（模板里先 mark 后 veil），所以这里用 z-index 明确压住 */
.veil {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: rgba(14, 156, 138, 0.22);
  border: 2px solid var(--primary);
  border-radius: var(--r-md);
  box-sizing: border-box;
}

.mark {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 21px;
  height: 21px;
  border-radius: var(--r-pill);
  border: 1.5px solid rgba(255, 255, 255, 0.9);
  background: rgba(0, 0, 0, 0.28);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2;
  transition: all 0.16s var(--ease-out);
}

.mark.on {
  background: var(--primary);
  border-color: #fff;
}

.tick {
  color: #fff;
  font-size: 12px;
  line-height: 1;
}
</style>
