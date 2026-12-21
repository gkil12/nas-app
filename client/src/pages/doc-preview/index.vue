<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { onLoad, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { startupGate } from '../../core/ready';
import { useSessionStore } from '../../stores/session';
import {
  createDocPreviewApi, docMediaHeaders, docPreviewUrl, markdownToSafeHtml, openDocInBrowser, resolveMediaUrl, type DocKind, type DocPreview,
} from '../../api/docPreview';
import { formatBytes, formatDateTime } from '../../shared/human';
import { canOpen, downloadUrl, openOnDevice, saveToDevice } from '../../platform/save';

const session = useSessionStore();
const filePath = ref('');
const fileName = ref('文档预览');
const state = ref<'loading' | 'ready' | 'error'>('loading');
const doc = ref<DocPreview | null>(null);
const error = ref('');
const loading = ref(false);
const actionBusy = ref(false);
const actionMessage = ref('');
const progress = ref(0);
const usingExternal = ref(false);
const retryable = ref(true);
let revision = 0;
let abort: AbortController | null = null;
let stopStartup: (() => void) | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let iframeMount: { src: string; setAttribute(name: string, value: string): void } | null = null;

const mediaUrl = computed(() => resolveMediaUrl(doc.value?.url, session.authClient?.baseUrl ?? ''));
const markdownHtml = computed(() => doc.value?.kind === 'markdown' && typeof doc.value.content === 'string' ? markdownToSafeHtml(doc.value.content) : '');
const kindLabel: Record<DocKind, string> = { text: '文本', markdown: 'Markdown', pdf: 'PDF', image: '图片', video: '视频', unsupported: '未支持', binary: '二进制' };
const meta = computed(() => {
  const d = doc.value;
  return [d?.size !== undefined ? formatBytes(d.size) : '', d?.mtime ? formatDateTime(d.mtime) : '', d ? kindLabel[d.kind] : ''].filter(Boolean).join(' · ');
});
const safeHeaders = computed(() => docMediaHeaders(session.isAdmin ? session.session?.token ?? '' : (session as unknown as { profile?: { token?: string } }).profile?.token ?? ''));

function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === 'string' ? e : String((e as { message?: string; errMsg?: string })?.message ?? (e as { errMsg?: string })?.errMsg ?? '请求失败，请稍后重试');
}

function cleanupAbort(): void {
  abort?.abort();
  abort = null;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  stopStartup?.();
  stopStartup = null;
}

function teardownExternal(): void {
  iframeMount?.setAttribute('data-doc-src', '');
  iframeMount?.setAttribute('src', 'about:blank');
  iframeMount = null;
}

onLoad((query) => {
  let decoded = '';
  try { decoded = decodeURIComponent(String(query?.path ?? '')); } catch { decoded = String(query?.path ?? ''); }
  // 兼容 uni.navigateTo 已解码与浏览器原始查询两种传参方式。
  filePath.value = decoded.trim();
  fileName.value = filePath.value.split(/[\\/]/).filter(Boolean).pop() || '文档预览';
  void load();
});
onUnload(() => { revision++; cleanupAbort(); teardownExternal(); });

async function load(): Promise<void> {
  const mine = ++revision;
  cleanupAbort();
  teardownExternal();
  doc.value = null;
  error.value = '';
  actionMessage.value = '';
  progress.value = 0;
  usingExternal.value = false;
  if (!filePath.value) { state.value = 'error'; error.value = '未指定要预览的文件路径'; retryable.value = false; return; }
  state.value = 'loading';
  const ready = await startupGate.wait();
  if (mine !== revision) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    state.value = 'error'; error.value = '正在连接 NAS，请稍候…'; retryable.value = true;
    stopStartup = startupGate.onOpen(() => { stopStartup = null; if (mine === revision) void load(); });
    return;
  }
  const client = session.authClient;
  if (!client) { state.value = 'error'; error.value = '尚未连接 NAS，请先在设置中完成连接'; retryable.value = false; return; }
  abort = new AbortController();
  try {
    const response = await createDocPreviewApi(client).preview(filePath.value, abort.signal);
    if (mine !== revision) return;
    doc.value = response;
    state.value = 'ready';
    await nextTick();
    if (response.kind === 'pdf' && typeof document !== 'undefined') {
      const frame = document.querySelector('iframe[data-doc-frame]') as unknown as { src: string; setAttribute(name: string, value: string): void } | null;
      if (frame && mediaUrl.value) {
        iframeMount = frame;
        frame.setAttribute('data-doc-src', mediaUrl.value);
        frame.src = mediaUrl.value;
      }
    }
  } catch (e) {
    if (mine !== revision || abort?.signal.aborted) return;
    state.value = 'error';
    retryable.value = true;
    error.value = describe(e);
  } finally {
    if (mine === revision) abort = null;
  }
}

function openInBrowser(): void {
  const url = mediaUrl.value || (filePath.value && session.authClient?.baseUrl ? docPreviewUrl(session.authClient.baseUrl, filePath.value) : '');
  if (!url) { actionMessage.value = '服务端未返回可打开的文件地址'; return; }
  try { openDocInBrowser(downloadUrl(url)); }
  catch (e) { actionMessage.value = `打开失败：${describe(e)}`; }
}

async function openExternal(): Promise<void> {
  const url = mediaUrl.value;
  if (!url || actionBusy.value) return;
  if (!canOpen()) {
    if (usingExternal.value) { usingExternal.value = false; uni.showToast({ title: '请连接到 NAS 后重试', icon: 'none' }); }
    return;
  }
  if (!usingExternal.value) {
    usingExternal.value = true; actionMessage.value = '已开始下载，完成后会交给系统应用打开';
    return;
  }
  usingExternal.value = false;
  actionBusy.value = true; actionMessage.value = '正在准备文件…';
  try {
    const result = await openOnDevice({
      url, name: doc.value?.name || fileName.value, kind: 'doc',
      onProgress: (v) => { progress.value = v; },
    });
    actionMessage.value = result.message;
    if (result.ok) usingExternal.value = false;
  } finally { actionBusy.value = false; }
}

async function openWithApp(): Promise<void> {
  const url = mediaUrl.value;
  if (!url || actionBusy.value) return;
  if (canOpen()) { await openExternal(); return; }
  if (typeof document !== 'undefined') { openInBrowser(); return; }
  uni.setClipboardData({ data: downloadUrl(url) });
  actionMessage.value = '文件链接已复制，可在系统浏览器中打开';
}

function openMediaBlobInBrowser(): void {
  const url = mediaUrl.value;
  if (!url || typeof window === 'undefined' || typeof document === 'undefined') return;
  // 新标志位沿用既有 openOnDevice，不把授权头写进 URL；若直链已签名则以原地址打开。
  if (canOpen()) { void openExternal(); return; }
  const win = window.open('about:blank', '_blank');
  if (!win) { actionMessage.value = '浏览器拦截了新窗口，请允许弹出窗口后重试'; return; }
  if (/^https?:\/\//.test(url) && !Object.keys(safeHeaders.value).length) { win.location.href = downloadUrl(url); return; }
  actionMessage.value = '正在读取文档…';
  void fetch(url, { headers: safeHeaders.value }).then(async (res) => {
    if (!res.ok) throw new Error(`读取失败（HTTP ${res.status}）`);
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    win.location.href = objectUrl;
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    actionMessage.value = '';
  }).catch((e) => { win.close(); actionMessage.value = describe(e); });
}

async function download(): Promise<void> {
  const url = mediaUrl.value;
  if (!url || actionBusy.value) return;
  actionBusy.value = true; actionMessage.value = '';
  try {
    const result = await saveToDevice({ url, name: doc.value?.name || fileName.value, kind: 'doc' });
    if (result.ok) usingExternal.value = false;
    actionMessage.value = result.message;
  } catch (e) { actionMessage.value = describe(e); }
  finally { actionBusy.value = false; }
}

watch(() => session.authClient?.baseUrl, () => { if (filePath.value) void load(); });
</script>

<template>
  <view class="page doc-page">
    <view class="body doc-body">
      <AppHeader :title="doc?.name || fileName" subtitle="文档预览" back />
      <view v-if="state === 'ready' && doc && meta" class="meta">{{ meta }}</view>

      <view v-if="state === 'loading'" class="state card" role="status">
        <view class="spinner" aria-hidden="true" />
        <text class="state-title">正在加载预览…</text>
        <text class="state-desc">正在读取文档信息，请稍候</text>
      </view>
      <view v-else-if="state === 'error'" class="state card" role="alert">
        <text class="state-title">暂时无法预览</text>
        <text class="state-desc">{{ error }}</text>
        <view v-if="retryable" class="btn primary retry" role="button" tabindex="0" @tap="load">重新加载</view>
      </view>
      <template v-else-if="doc">
        <view v-if="doc.kind === 'text' || doc.kind === 'markdown'" class="card doc-reader">
          <view v-if="doc.truncated" class="notice" role="status">内容过长已截断</view>
          <view v-if="doc.kind === 'markdown'" class="md" v-html="markdownHtml" />
          <text v-else-if="doc.content !== undefined && doc.content.length" class="plain" selectable>{{ doc.content }}</text>
          <view v-else class="empty">{{ doc.message || '这里没有可显示的文本' }}</view>
        </view>
        <view v-else-if="doc.kind === 'pdf'" class="card pdf-card">
          <view class="doc-icon">PDF</view>
          <text class="state-title">PDF 文档</text>
          <text class="state-desc">{{ doc.message || (mediaUrl ? '在浏览器或其他应用中打开，查看完整内容。' : '未获取到可打开的文档地址。') }}</text>
          <template v-if="mediaUrl">
            <!-- #ifdef H5 -->
            <iframe class="pdf-frame" data-doc-frame title="PDF 文档预览" :src="usingExternal ? mediaUrl : ''" />
            <view v-if="!usingExternal" class="btn primary primary-action" role="button" tabindex="0" @tap="openMediaBlobInBrowser">在浏览器中打开</view>
            <!-- #endif -->
            <!-- #ifndef H5 -->
            <view class="btn primary primary-action" role="button" tabindex="0" :aria-disabled="actionBusy" @tap="openWithApp">{{ actionBusy ? '正在打开…' : '用其他应用打开' }}</view>
            <!-- #endif -->
          </template>
        </view>
        <view v-else-if="doc.kind === 'image'" class="card media-card">
          <image v-if="mediaUrl" class="doc-image" :src="mediaUrl" mode="widthFix" :show-menu-by-longpress="true" />
          <view v-else class="empty">{{ doc.message || '未获取到图片预览地址' }}</view>
        </view>
        <view v-else-if="doc.kind === 'video'" class="card media-card">
          <video v-if="mediaUrl" class="doc-video" :src="mediaUrl" :controls="true" object-fit="contain" />
          <view v-else class="empty">{{ doc.message || '未获取到视频预览地址' }}</view>
        </view>
        <view v-else class="card state unsupported">
          <view class="doc-icon secondary-icon">•••</view>
          <text class="state-title">{{ doc.kind === 'binary' ? '这是二进制文件' : '暂不支持在线预览' }}</text>
          <text class="state-desc">{{ doc.message || (doc.kind === 'binary' ? '当前内容无法以文本或媒体形式展示，可在其他应用中打开。' : '暂不能展示此类文件，可在其他应用中打开或下载。') }}</text>
          <text v-if="doc.size !== undefined" class="state-desc">{{ formatBytes(doc.size) }} · {{ doc.name }}</text>
        </view>

        <view v-if="mediaUrl" class="action-row">
          <view v-if="doc.kind !== 'pdf'" class="btn primary action-btn" role="button" tabindex="0" :aria-disabled="actionBusy" @tap="openWithApp">{{ actionBusy ? '正在准备…' : '用其他应用打开' }}</view>
          <view class="btn ghost action-btn" role="button" tabindex="0" :aria-disabled="actionBusy" @tap="openInBrowser">在浏览器中打开</view>
          <view class="btn ghost action-btn" role="button" tabindex="0" :aria-disabled="actionBusy" @tap="download">{{ actionBusy ? (progress > 0 ? `下载中 ${progress}%` : '下载中…') : '下载/用其他应用打开' }}</view>
        </view>
        <view v-else-if="doc.kind !== 'pdf' && doc.kind !== 'text' && doc.kind !== 'markdown'" class="action-row">
          <view class="btn ghost action-btn" role="button" tabindex="0" @tap="download">下载/用其他应用打开</view>
        </view>
        <view v-if="actionMessage" class="action-note" role="status">{{ actionMessage }}</view>
      </template>
    </view>
  </view>
</template>

<style scoped>
.doc-body { padding-top: 0; padding-bottom: calc(24px + var(--safe-b)); }
.meta { margin: -2px 2px 12px; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.state { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 32px 20px; text-align: center; overflow-wrap: anywhere; }
.state-title { font-size: 16px; font-weight: 650; color: var(--text); }
.state-desc { font-size: 13px; line-height: 1.7; color: var(--muted); max-width: 38em; overflow-wrap: anywhere; }
.retry { min-width: 136px; margin-top: 6px; padding: 11px 22px; }
.spinner { width: 26px; height: 26px; border-radius: 50%; border: 3px solid var(--track); border-top-color: var(--primary); animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.doc-reader { min-width: 0; padding: 14px 16px 18px; }
.notice { margin-bottom: 10px; padding: 9px 12px; border-radius: var(--r-sm); background: var(--warn-soft, var(--soft)); color: var(--notice-ink, var(--warn)); font-size: 12px; }
.plain { display: block; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; font: 13px/1.8 var(--mono); color: var(--text); }
.md { min-width: 0; color: var(--text); font-size: 15px; line-height: 1.75; overflow-wrap: anywhere; word-break: break-word; }
.md :deep(.md-h) { margin: 0.65em 0 0.35em; font-weight: 750; line-height: 1.4; color: var(--text); }
.md :deep(.md-h:first-child) { margin-top: 0; }
.md :deep(.md-h1) { font-size: 25px; }
.md :deep(.md-h2) { font-size: 21px; padding-bottom: 5px; border-bottom: 1px solid var(--line); }
.md :deep(.md-h3) { font-size: 18px; }
.md :deep(.md-h4) { font-size: 16px; }
.md :deep(.md-h5) { font-size: 15px; }
.md :deep(.md-h6) { font-size: 14px; color: var(--sub); }
.md :deep(.md-p) { margin: 0.3em 0; }
.md :deep(.md-gap) { height: 10px; }
.md :deep(.md-bullet) { display: flex; align-items: baseline; gap: 8px; padding-left: 8px; margin: 0.15em 0; }
.md :deep(.md-dot) { color: var(--primary-dark); flex: none; }
.md :deep(.md-quote) { margin: 9px 0; padding: 5px 12px; border-left: 3px solid var(--primary-line); color: var(--sub); }
.md :deep(.md-rule) { height: 1px; background: var(--line); margin: 16px 0; }
.md :deep(.md-code) { margin: 11px 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--soft); font: 12px/1.7 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; color: var(--text); }
.md :deep(.md-inline) { padding: 1px 4px; border-radius: 4px; background: var(--soft); font: 0.9em var(--mono); }
.md :deep(.md-link) { color: var(--primary-dark); text-decoration: underline; text-underline-offset: 2px; }
.md :deep(a) { overflow-wrap: anywhere; }
.empty { padding: 14px 0; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.pdf-card { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 26px 18px 20px; text-align: center; }
.doc-icon { display: grid; place-items: center; width: 64px; height: 76px; border-radius: 14px; background: var(--surface-warm, var(--primary-soft)); color: var(--primary-dark); font: 750 15px/1 var(--mono); border: 1px solid var(--line); }
.secondary-icon { width: 60px; height: 60px; font-size: 21px; background: var(--soft); color: var(--sub); }
.primary-action { width: 100%; box-sizing: border-box; padding: 12px 14px; margin-top: 8px; }
.pdf-frame { display: block; width: 100%; height: 55vh; min-height: 280px; border: 0; border-radius: var(--r-md); background: var(--soft); margin-top: 4px; }
.media-card { overflow: hidden; background: var(--soft); display: flex; justify-content: center; }
.doc-image { display: block; max-width: 100%; height: auto; }
.doc-video { display: block; width: 100%; height: 210px; background: #121522; }
.action-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(124px, 1fr)); gap: 8px; margin-top: 14px; }
.action-btn { min-height: 44px; display: flex; align-items: center; justify-content: center; box-sizing: border-box; padding: 10px 8px; font-size: 13px; text-align: center; line-height: 1.4; word-break: break-word; }
.action-note { margin: 10px 2px 0; padding: 10px 12px; border-radius: var(--r-md); color: var(--sub); background: var(--soft); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
</style>
