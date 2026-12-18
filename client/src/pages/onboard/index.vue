<script setup lang="ts">
/**
 * 首次引导：三步，一次只回答一个问题。
 *
 * 三个原则：
 * 1. **不给假开关** —— 第 3 步只说明默认备份哪三类，真正的开关在「我的 → 备份偏好」。
 *    这里摆一组开关，就得再造一份与备份逻辑同名的状态，两处必然打架。
 * 2. **随时能走** —— 右上「跳过」、第 2 步「先跳过连接」都直接完成引导，
 *    引导没走完不该卡住任何功能。
 * 3. **连上了就少一步** —— 已经在线时第 2 步的按钮直接是「下一步」，
 *    不逼用户再点一次「扫码」。
 */
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useConnectionStore } from '../../stores/connection';
import { markOnboarded } from '../../platform/storage';
import {
  BACKUP_ROWS, ONBOARD_STEPS, dotState, isLastStep, nextStep, prevStep,
  type OnboardStep,
} from '../../shared/onboard';

const connection = useConnectionStore();

const step = ref<OnboardStep>(1);
const current = computed(() => ONBOARD_STEPS[step.value - 1]);
const dots = computed(() => dotState(step.value));
const online = computed(() => connection.online);
const primaryLabel = computed(() => {
  if (step.value === 1) return '开始';
  if (step.value === 2) return online.value ? '下一步' : '扫码加入';
  return '开始使用';
});

function go(target: OnboardStep) {
  step.value = target;
}

function back() {
  go(prevStep(step.value));
}

function openConnect() {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function primary() {
  if (step.value === 1) return go(2);
  if (step.value === 2) return online.value ? go(3) : openConnect();
  finish();
}

/** 完成引导：先落标记再回首页。标记只影响首页那句入口文案 */
function finish() {
  markOnboarded();
  uni.reLaunch({ url: '/pages/index/index' });
}

function skip() {
  finish();
}

/** 从连接页回来时，连上了就自动进第 3 步，省一次点击 */
onShow(() => {
  if (step.value === 2 && connection.online) go(3);
});
</script>

<template>
  <view class="page">
    <view class="ob-hd">
      <view class="ob-dots">
        <view
          v-for="(d, i) in dots"
          :key="i"
          class="ob-dot"
          :class="{ on: d.active, done: d.done }"
        />
      </view>
      <text class="ob-skip" @tap="skip">跳过</text>
    </view>

    <view class="ob-body">
      <text class="ob-badge">第 {{ step }} 步 / 共 3 步</text>
      <text class="ob-title">{{ current.title }}</text>
      <text class="ob-hint">{{ current.hint }}</text>

      <!-- 第 1 步：先说清这软件到底干什么，不解释任何技术名词 -->
      <view v-if="step === 1" class="ob-card">
        <view class="ob-row">
          <text class="ob-ico">📷</text>
          <view class="ob-copy">
            <text class="ob-n">照片视频自动传回家</text>
            <text class="ob-m">手机上拍完不用管，连上家里的网就自己备份</text>
          </view>
        </view>
        <view class="ob-line" />
        <view class="ob-row">
          <text class="ob-ico">👨‍👩‍👧</text>
          <view class="ob-copy">
            <text class="ob-n">每个人一个自己的文件夹</text>
            <text class="ob-m">家人之间互相看不到对方的内容，除非你主动分享</text>
          </view>
        </view>
        <view class="ob-line" />
        <view class="ob-row">
          <text class="ob-ico">💻</text>
          <view class="ob-copy">
            <text class="ob-n">电脑手机都能看</text>
            <text class="ob-m">在家里的电脑上打开 NAS，手机传的东西就在里面</text>
          </view>
        </view>
      </view>

      <!-- 第 2 步：只回答「连上了吗」，连上就往前走 -->
      <view v-else-if="step === 2" class="ob-card">
        <view class="ob-state" :class="{ ok: online }">
          <text class="ob-state-ico">{{ online ? '✓' : '⌗' }}</text>
          <view class="ob-copy">
            <text class="ob-n">{{ online ? '已经连上了' : '还没连上' }}</text>
            <text class="ob-m">{{ online ? connection.message || '可以继续下一步' : '让管理员生成一次邀请码，扫码就能加入' }}</text>
          </view>
        </view>
        <view class="ob-line" />
        <text class="ob-note">
          连上之后，这个页面会自动跳到下一步；也可以先跳过，之后在「我的」里随时再连。
        </text>
      </view>

      <!-- 第 3 步：只说明默认值，不造假开关 -->
      <view v-else class="ob-card">
        <view v-for="(row, i) in BACKUP_ROWS" :key="row.key" class="ob-item">
          <view v-if="i > 0" class="ob-line" />
          <view class="ob-row">
            <view class="ob-copy">
              <text class="ob-n">{{ row.name }}<text class="ob-on">默认备份</text></text>
              <text class="ob-m">{{ row.note }}</text>
            </view>
            <text class="ob-check">✓</text>
          </view>
        </view>
      </view>

      <text v-if="step === 2 && !online" class="ob-later" @tap="go(3)">先跳过连接，稍后在「我的」里连 ›</text>
    </view>

    <view class="ob-ft">
      <view v-if="step !== 1" class="ob-btn ghost" @tap="back">上一步</view>
      <view class="ob-btn" :class="{ solo: step === 1 }" @tap="primary">{{ primaryLabel }}</view>
    </view>
  </view>
</template>

<style scoped>
.page {
  min-height: 100vh;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  padding: calc(16px + env(safe-area-inset-top)) 20px calc(20px + env(safe-area-inset-bottom));
  box-sizing: border-box;
}

.ob-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;
}

.ob-dots {
  display: flex;
  gap: 8px;
}

.ob-dot {
  width: 22px;
  height: 6px;
  border-radius: 999px;
  background: var(--line);
  transition: background 0.24s var(--ease-out), width 0.24s var(--ease-out);
}

.ob-dot.done {
  background: var(--primary-soft, var(--sage));
}

.ob-dot.on {
  width: 34px;
  background: var(--primary);
}

.ob-skip {
  font-size: var(--fs-sm);
  color: var(--sub);
  padding: 6px 4px;
}

.ob-body {
  flex: 1;
  padding-top: 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ob-badge {
  font-size: var(--fs-xs);
  color: var(--sub);
  letter-spacing: 0.06em;
}

.ob-title {
  font-size: var(--fs-hero);
  line-height: 1.25;
  font-weight: 700;
  color: var(--ink);
  font-family: var(--serif);
}

.ob-hint {
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--sub);
  margin-bottom: 6px;
}

.ob-card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  padding: 4px 16px;
  box-shadow: var(--sh-in);
}

.ob-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 0;
}

.ob-item .ob-row {
  padding-bottom: 4px;
}

.ob-item:last-child .ob-row {
  padding-bottom: 14px;
}

.ob-ico {
  font-size: 20px;
  line-height: 1;
}

.ob-copy {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.ob-n {
  font-size: var(--fs-md);
  color: var(--ink);
  font-weight: 600;
}

.ob-on {
  margin-left: 8px;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--primary-dark, var(--sage));
  background: var(--primary-soft);
  border-radius: var(--r-pill);
  padding: 2px 8px;
}

.ob-m {
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--sub);
}

.ob-line {
  height: 1px;
  background: var(--line-soft);
}

.ob-check {
  color: var(--primary);
  font-size: var(--fs-md);
}

.ob-state {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px 0 12px;
}

.ob-state-ico {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--soft);
  color: var(--sub);
  font-size: 16px;
}

.ob-state.ok .ob-state-ico {
  background: var(--primary-soft);
  color: var(--primary-dark, var(--sage));
}

.ob-note {
  display: block;
  padding: 12px 0 16px;
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--sub);
}

.ob-later {
  align-self: center;
  padding: 12px 6px;
  font-size: var(--fs-sm);
  color: var(--sub);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.ob-ft {
  display: flex;
  gap: 10px;
  padding-top: 12px;
}

.ob-btn {
  flex: 1;
  height: 48px;
  border-radius: var(--r-pill);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-md);
  font-weight: 600;
  background: var(--primary);
  color: #fff;
  box-shadow: 0 10px 24px -12px var(--primary);
}

.ob-btn.ghost {
  flex: 0 0 38%;
  background: var(--soft);
  color: var(--ink);
  box-shadow: none;
}

.ob-btn.solo {
  flex: 1;
}
</style>
