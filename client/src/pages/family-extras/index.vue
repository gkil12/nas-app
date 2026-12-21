<script setup lang="ts">
import { ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useSessionStore } from '../../stores/session';
import {
  createFamilyExtrasApi, type OnThisDayResult, type PhotoEvent, type BestResult,
  type SimilarResult, type PhotoMapResult, type PeopleGroup, type CollabAlbum,
} from '../../api/familyExtras';

const session = useSessionStore();
const loading = ref(false);
const error = ref('');
const onThisDay = ref<OnThisDayResult>({ date: '', groups: [] });
const events = ref<PhotoEvent[]>([]);
const best = ref<BestResult>({ month: '', count: 0, items: [] });
const similar = ref<SimilarResult>({ groups: [], scanned: 0, truncated: false });
const photoMap = ref<PhotoMapResult>({ points: [], places: [] });
const people = ref<PeopleGroup[]>([]);
const albums = ref<CollabAlbum[]>([]);
const month = ref('');
const albumName = ref('');
const itemPath = ref('');
const commentText = ref('');

function thisMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function timeText(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString();
}
async function load(): Promise<void> {
  if (!session.authClient) { error.value = '尚未连接 NAS，请先到设置完成连接'; return; }
  loading.value = true; error.value = '';
  try {
    const api = createFamilyExtrasApi(session.authClient);
    if (!month.value) month.value = thisMonth();
    const out = await Promise.all([api.onThisDay(), api.events(30), api.best(month.value), api.similar(30), api.photoMap(), api.people(), api.albums()]);
    onThisDay.value = out[0]; events.value = out[1]; best.value = out[2]; similar.value = out[3]; photoMap.value = out[4]; people.value = out[5]; albums.value = out[6];
  } catch (e) {
    error.value = e instanceof Error ? e.message : '家庭记忆加载失败';
  } finally { loading.value = false; }
}
async function createAlbum(): Promise<void> {
  if (!session.authClient || !albumName.value.trim()) return;
  try { await createFamilyExtrasApi(session.authClient).createAlbum(albumName.value.trim()); albumName.value = ''; await load(); }
  catch (e) { error.value = e instanceof Error ? e.message : '创建协作相册失败'; }
}
async function addItem(id: string): Promise<void> {
  if (!session.authClient || !itemPath.value.trim()) return;
  try { await createFamilyExtrasApi(session.authClient).addItem(id, itemPath.value.trim()); await load(); }
  catch (e) { error.value = e instanceof Error ? e.message : '加入协作相册失败'; }
}
async function comment(id: string): Promise<void> {
  if (!session.authClient || !commentText.value.trim()) return;
  try { await createFamilyExtrasApi(session.authClient).comment(id, commentText.value.trim()); commentText.value = ''; await load(); }
  catch (e) { error.value = e instanceof Error ? e.message : '评论失败'; }
}
onShow(() => { void load(); });
</script>

<template>
  <view class="page family-extras-page">
    <AppHeader title="家庭记忆" subtitle="那年今日 · 事件 · 月度精选 · 手工人物与地图" back />
    <view v-if="loading" class="card state-box" role="status">正在整理家庭记忆…</view>
    <view v-else-if="error" class="card state-box" role="alert">{{ error }} <text class="link" @tap="load">重试</text></view>
    <template v-else>
      <view class="card section">
        <text class="section-title">那年今日 {{ onThisDay.date }}</text>
        <view v-for="g in onThisDay.groups" :key="g.year" class="row"><text>{{ g.year }} 年 · {{ g.count }} 张</text><text class="muted">{{ g.items.map((p) => p.name).join('、') }}</text></view>
        <text v-if="!onThisDay.groups.length" class="muted">今天没有往年同日的照片。</text>
      </view>

      <view class="card section">
        <text class="section-title">事件</text>
        <view v-for="e in events.slice(0, 10)" :key="e.id" class="row"><text>{{ e.title }}</text><text class="muted">{{ e.count }} 张 · {{ timeText(e.start) }}</text></view>
        <text v-if="!events.length" class="muted">还没有可聚合的事件。</text>
      </view>

      <view class="card section">
        <text class="section-title">月度精选（{{ best.month }}）· 本地启发式，不是 AI</text>
        <view class="chips"><text v-for="p in best.items" :key="p.path" class="chip">{{ p.name }}</text></view>
        <text v-if="!best.items.length" class="muted">这个月没有精选照片。</text>
      </view>

      <view class="card section">
        <text class="section-title">相似照片（只报告，不删除）</text>
        <view v-for="g in similar.groups" :key="g.key" class="row"><text>{{ g.count }} 张 · {{ g.reason }}</text><text class="muted">{{ g.items.map((x) => x.name).join('、') }}</text></view>
        <text v-if="!similar.groups.length" class="muted">未发现同尺寸同类型的候选组（扫描 {{ similar.scanned }} 张）。</text>
      </view>

      <view class="card section">
        <text class="section-title">照片地图 · 手工标注，不是识别结果</text>
        <view v-for="p in photoMap.places" :key="p.name" class="row"><text>{{ p.name }}（{{ p.count }} 张）</text><text class="muted">{{ p.lat.toFixed(3) }}, {{ p.lon.toFixed(3) }}</text></view>
        <text v-if="!photoMap.places.length" class="muted">还没有带经纬度的手工地点标注。</text>
      </view>

      <view class="card section">
        <text class="section-title">人物 · 手工标签</text>
        <view v-for="p in people" :key="p.name" class="row"><text>{{ p.name }}</text><text class="muted">{{ p.count }} 张</text></view>
        <text v-if="!people.length" class="muted">还没有手工人物标注。</text>
      </view>

      <view class="card section">
        <text class="section-title">多人协作相册</text>
        <view class="inline-form"><input class="field" :value="albumName" placeholder="新协作相册名称" @input="albumName = ($event.target as HTMLInputElement).value" /><view class="btn" role="button" @tap="createAlbum">创建</view></view>
        <view v-for="a in albums" :key="a.id" class="row album-row">
          <text>{{ a.name }} · {{ a.count ?? a.items?.length ?? 0 }} 张 · {{ a.comments?.length ?? 0 }} 条评论 · {{ a.likes?.length ?? 0 }} 个赞</text>
          <view class="inline-form"><input class="field" :value="itemPath" placeholder="要加入相册的照片路径" @input="itemPath = ($event.target as HTMLInputElement).value" /><view class="btn" role="button" @tap="addItem(a.id)">加入</view></view>
          <view class="inline-form"><input class="field" :value="commentText" placeholder="写评论" @input="commentText = ($event.target as HTMLInputElement).value" /><view class="btn" role="button" @tap="comment(a.id)">发表</view></view>
        </view>
        <text v-if="!albums.length" class="muted">还没有协作相册，创建一个邀请家人一起整理吧。</text>
      </view>
    </template>
  </view>
</template>

<style scoped>
.family-extras-page { padding-bottom: 40rpx; }
.section { margin: 16rpx; padding: 20rpx; }
.section-title { display: block; font-weight: 700; margin-bottom: 12rpx; }
.row { display: flex; flex-direction: column; padding: 10rpx 0; border-bottom: 1px solid rgba(120,120,120,.15); }
.muted { color: var(--muted, #667); font-size: 24rpx; }
.chips { display: flex; flex-wrap: wrap; gap: 8rpx; }
.chip { padding: 6rpx 14rpx; border-radius: 999rpx; background: rgba(120,120,120,.12); font-size: 24rpx; }
.inline-form { display: flex; gap: 10rpx; margin: 10rpx 0; }
.field { flex: 1; border: 1px solid rgba(120,120,120,.3); padding: 10rpx; }
.btn { padding: 10rpx 18rpx; border-radius: 12rpx; border: 1px solid rgba(120,120,120,.3); }
</style>
