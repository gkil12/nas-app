<script setup lang="ts">
import { computed } from 'vue';
import { formatDuration } from '../shared/human';
import { createPressGuard, pointOf } from '../shared/touchGuard';
import type { MediaEntry } from '../shared/mediascan';

/**
 * 九宫格选图。
 *
 * 与 `gallery` 页那个时间轴网格**不是一回事**（方案 6.2）：
 * 时间轴是「浏览」（按月分组、点开看大图），这里是「选择发送」——
 * 一个方形密排网格，右上角圆形勾选，底部一个「备份选中的 N 项」。
 * 微信里选图的肌肉记忆就是这个形状，家人不需要学。
 *
 * 点格子 = 看大图（`open`），点右上角圆圈 = 选中（`toggle`）。
 * 早先是「整格点一下就是选中」，用户反馈「点了想看大图，结果只是勾上了」——
 * 选中是不可见的心理动作，看图才是点击时最想干的事，所以把点击让给看图，
 * 选中收进圆圈里（圆圈本来就有 44px 的点击热区）。长按仍然切换选中。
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
  visible?: boolean;
  previewOnly?: boolean;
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

// 手指在格子上滑动时，系统仍可能在 touchend 之后补一个 tap。
// 用位移守卫把「滑」和「点」分开：滑过的这一次不触发 open/toggle。
const press = createPressGuard();
function onTouchStart(e: unknown): void {
  const p = pointOf(e);
  press.start(p.x, p.y);
}
function onTouchMove(e: unknown): void {
  const p = pointOf(e);
  press.move(p.x, p.y);
}
function onTouchEnd(): void {
  press.end();
}
function onTouchCancel(): void {
  press.cancel();
}
function onCellTap(e: MediaEntry): void {
  if (!press.wasTap()) return;
  emit('open', e);
}
function onMarkTap(e: MediaEntry): void {
  if (!press.wasTap()) return;
  emit('toggle', e);
}
function onCellLongPress(e: MediaEntry): void {
  if (press.isMoved()) return;
  emit('toggle', e);
}
</script>

<template>
  <view class="pickgrid" :class="cls">
    <view v-for="e in entries" :key="e.id" class="cell-wrap" :style="{ width: widthOf }">
      <view class="cell" :class="{ selected: picked[e.id] }"
        @touchstart="onTouchStart" @touchmove="onTouchMove" @touchend="onTouchEnd" @touchcancel="onTouchCancel"
        @tap="onCellTap(e)" @longpress="!previewOnly && onCellLongPress(e)">
        <image v-if="visible !== false && thumbOf(e)" class="pic" :src="thumbOf(e)" mode="aspectFill" />
        <view v-else-if="visible !== false" class="pic ph">
          <view v-if="e.isVideo" class="play" />
          <image v-else class="action-symbol" src="/static/nav/media.svg" aria-hidden="true" />
        </view>

        <view v-if="e.isVideo && e.durationMs" class="dur">
          <text>{{ formatDuration(e.durationMs) }}</text>
        </view>

        <view v-if="!previewOnly" class="mark" :class="{ on: picked[e.id] }" role="checkbox" :aria-label="`选择 ${e.name}`"
          :aria-checked="!!picked[e.id]" @tap.stop="onMarkTap(e)">
          <view v-if="picked[e.id]" class="tick" />
        </view>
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
  margin: -1px;
}

.cell-wrap {
  padding: 1px;
  box-sizing: border-box;
}

.cell {
  position: relative;
  width: 100%;
  /* padding-top:100% 撑出正方形。父元素宽度由百分比给出，高度自动跟随 */
  padding-top: 100%;
  /* v4：圆角缩略图，选中时只把缩略图内缩一圈露出一道靛蓝描边，动画只动 transform。 */
  border-radius: 10px;
  overflow: hidden;
  background: var(--glass-2);
  border: 0;
  transition: transform .18s ease;
}

.cell-wrap:active .cell { transform: scale(.98); }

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
  opacity: .42;
}
.play { border: 7px solid transparent; border-left: 11px solid var(--muted); margin-left: 8px; }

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

/* 缩进缩略图露出选框，保持原片颜色和触控区域。 */
.selected { background: var(--cta-bg); }
.selected .pic { inset: 3px; top: 3px; left: 3px; width: calc(100% - 6px); height: calc(100% - 6px); border-radius: 8px; }

.mark::before { content: ''; position: absolute; top: -8px; right: -8px; width: 44px; height: 44px; }
.mark {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 21px;
  height: 21px;
  border-radius: var(--r-pill);
  border: 1.5px solid rgba(255, 255, 255, 0.92);
  background: rgba(20, 24, 50, 0.26);
  box-shadow: 0 2px 6px rgba(20, 20, 60, .2);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2;
  transition: background-color var(--dur-1), transform .24s cubic-bezier(.34, 1.56, .64, 1);
}

.mark.on {
  background: var(--cta-bg);
  border-color: #fff;
  transform: scale(1.1);
}

.tick {
  width: 5px;
  height: 9px;
  margin-top: -2px;
  border: solid var(--cta-fg);
  border-width: 0 2px 2px 0;
  transform: rotate(45deg) scale(1);
  opacity: 0;
  transition: opacity .12s ease, transform .24s cubic-bezier(.34, 1.56, .64, 1);
}

.mark.on .tick { opacity: 1; transform: rotate(45deg) scale(1.12); }
</style>
