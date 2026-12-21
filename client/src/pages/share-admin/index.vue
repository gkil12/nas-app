<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useStartupLoad } from '../../platform/startup';
import { haptic } from '../../platform/haptic';
import {
  ShareClient,
  buildShareUrl,
  withShareCode,
  type ShareCreateInput,
  type ShareLink,
  type ShareStatus,
  type ShareVisit,
  type ShareUpdateInput,
} from '../../api/shares';

/**
 * 持久分享管理。
 *
 * 列表只在刷新后变：过期/次数用尽在页面运行时按当前时间推断，不改服务端数据。
 * 新建和编辑共用一份表单状态，提交前转成服务端认识的单路径合同字段。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const startup = useStartupLoad();
const { loading: startupLoading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;

const shares = ref<ShareLink[]>([]);
const listLoading = ref(false);
const listLoaded = ref(false);
const listError = ref('');
const busyId = ref('');
const refreshing = ref(false);
let loadVersion = 0;

const client = computed<ShareClient | null>(() => {
  const auth = session.adminClient;
  if (!connection.activeUrl || !auth) return null;
  return new ShareClient({
    baseUrl: connection.activeUrl,
    http: connection.httpAdapter(),
    token: session.session?.token ?? '',
  });
});

/** 权限边界由真实令牌判定，不能只靠入口的 adminOnly 隐藏。 */
const canManage = computed(() => session.isAdmin && Boolean(session.adminClient));

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function notify(title: string, duration = 2200): void {
  uni.showToast({ title, icon: 'none', duration });
}

async function load(silent = false): Promise<void> {
  const mine = ++loadVersion;
  await startup.run(async (isCurrent) => {
    const s = client.value;
    if (!s) {
      if (isCurrent()) listError.value = '还没有连上 NAS，请先返回「我的」检查连接。';
      return;
    }
    if (!canManage.value) {
      if (isCurrent()) {
        shares.value = [];
        listLoaded.value = true;
        listLoading.value = false;
        listError.value = '需要管理员权限才能管理持久分享。请先在「我的」切换到管理员。';
      }
      return;
    }
    if (!silent) listLoading.value = true;
    if (!silent) listError.value = '';
    try {
      const next = await s.listShares();
      if (isCurrent() && mine === loadVersion) {
        shares.value = next;
        listLoaded.value = true;
        listError.value = '';
      }
    } catch (e) {
      if (isCurrent() && mine === loadVersion) listError.value = errorText(e);
    } finally {
      if (isCurrent() && mine === loadVersion) listLoading.value = false;
    }
  });
}

async function refresh(silent = false): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  listLoading.value = true;
  try {
    await load(silent);
  } finally {
    refreshing.value = false;
    listLoading.value = false;
  }
}

onShow(() => {
  void refresh();
});

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function openMe(): void {
  uni.reLaunch({ url: '/pages/me/index' });
}

// ─────────── 时间与状态的显示 ───────────

function toTime(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function formatTime(value: string | number | null | undefined): string {
  const t = toTime(value);
  if (t === null) return '未记录';
  const d = new Date(t);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function expiryText(value: string | number | null | undefined): string {
  const t = toTime(value);
  if (t === null) return '永不过期';
  return formatTime(t);
}

function localInputValue(value: string | number | null | undefined): string {
  const t = toTime(value);
  if (t === null) return '';
  const d = new Date(t);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusOf(s: ShareLink): ShareStatus {
  const now = Date.now();
  const revoked = toTime(s.revokedAt);
  if (revoked !== null && revoked <= now) return 'revoked';
  const expires = toTime(s.expiresAt);
  if (expires !== null && expires <= now) return 'expired';
  if (s.maxAccess !== null && s.maxAccess > 0 && s.accessCount >= s.maxAccess) return 'exhausted';
  return 'active';
}

const STATUS_LABEL: Record<ShareStatus, string> = {
  active: '有效',
  revoked: '已撤销',
  expired: '已过期',
  exhausted: '已用尽',
  unknown: '状态未知',
};

function statusLabel(s: ShareLink): string {
  return STATUS_LABEL[statusOf(s)];
}

function displayName(s: ShareLink): string {
  if (s.name && s.name.trim()) return s.name.trim();
  const path = s.paths[0] || '';
  const normal = path.replace(/\/+$/, '');
  return normal.split('/').pop() || '未命名分享';
}

function permissionText(s: ShareLink): string {
  const out: string[] = [];
  if (s.allowDownload) out.push('可下载');
  if (s.allowList) out.push('可列目录');
  if (s.allowUpload) out.push('可上传');
  return out.length ? out.join(' · ') : '无开放权限';
}

function accessText(s: ShareLink): string {
  if (s.maxAccess === null) return `${s.accessCount} 次（不限）`;
  return `${s.accessCount} / ${s.maxAccess} 次`;
}

const counts = computed(() => {
  const c = { active: 0, revoked: 0, expired: 0, exhausted: 0 };
  for (const s of shares.value) {
    const status = statusOf(s);
    if (status === 'active') c.active++;
    else if (status === 'revoked') c.revoked++;
    else if (status === 'expired') c.expired++;
    else if (status === 'exhausted') c.exhausted++;
  }
  return c;
});

// ─────────── 新建/编辑表单 ───────────

type ExpiryMode = 'never' | '1' | '7' | '30' | 'custom';

interface FormState {
  mode: 'create' | 'edit';
  id: string;
  token: string;
  path: string;
  name: string;
  accessCode: string;
  expiryMode: ExpiryMode;
  customExpiry: string;
  keepCurrentCode: boolean;
  allowDownload: boolean;
  allowUpload: boolean;
  allowList: boolean;
  maxAccess: string;
  submitting: boolean;
}

const showForm = ref(false);
const formError = ref('');
const form = reactive<FormState>({
  mode: 'create',
  id: '',
  token: '',
  path: '',
  name: '',
  accessCode: '',
  expiryMode: 'never',
  customExpiry: '',
  keepCurrentCode: false,
  allowDownload: true,
  allowUpload: false,
  allowList: true,
  maxAccess: '',
  submitting: false,
});

const formTitle = computed(() => (form.mode === 'create' ? '新建分享' : '编辑分享'));
const shareBase = computed(() => connection.activeUrl);

function openCreate(): void {
  haptic();
  closeResult(false);
  formError.value = '';
  form.mode = 'create';
  form.id = '';
  form.token = '';
  form.path = '';
  form.name = '';
  form.accessCode = '';
  form.expiryMode = 'never';
  form.customExpiry = '';
  form.keepCurrentCode = false;
  form.allowDownload = true;
  form.allowUpload = false;
  form.allowList = true;
  form.maxAccess = '';
  form.submitting = false;
  showForm.value = true;
}

function expiryModeFor(expiresAt: string | number | null): ExpiryMode {
  const t = toTime(expiresAt);
  if (t === null) return 'never';
  const days = (t - Date.now()) / 86_400_000;
  if (Math.abs(days - 1) < 0.01) return '1';
  if (Math.abs(days - 7) < 0.01) return '7';
  if (Math.abs(days - 30) < 0.01) return '30';
  return 'custom';
}

function openEdit(s: ShareLink): void {
  if (statusOf(s) === 'revoked') {
    notify('已撤销的分享不能再编辑。');
    return;
  }
  haptic();
  closeResult(false);
  formError.value = '';
  form.mode = 'edit';
  form.id = s.id;
  form.token = s.token;
  form.path = s.paths[0] ?? '';
  form.name = s.name ?? '';
  form.accessCode = '';
  form.expiryMode = expiryModeFor(s.expiresAt);
  form.customExpiry = localInputValue(s.expiresAt);
  form.keepCurrentCode = s.hasPassword;
  form.allowDownload = s.allowDownload;
  form.allowUpload = s.allowUpload;
  form.allowList = s.allowList;
  form.maxAccess = s.maxAccess === null ? '' : String(s.maxAccess);
  form.submitting = false;
  showForm.value = true;
}

function closeForm(): void {
  if (form.submitting) return;
  showForm.value = false;
  formError.value = '';
}

function pickExpiry(mode: ExpiryMode): void {
  haptic();
  form.expiryMode = mode;
  if (mode === 'custom' && !form.customExpiry) form.customExpiry = localInputValue(Date.now() + 86_400_000);
}

function onCustomExpiry(event: { detail: { value: string } }): void {
  form.customExpiry = String(event.detail.value);
}

function onCustomExpiryInput(event: { detail: { value: string } }): void {
  form.customExpiry = String(event.detail.value);
}

function toggleFlag(key: 'allowDownload' | 'allowUpload' | 'allowList'): void {
  haptic();
  form[key] = !form[key];
}

function toggleKeepCode(): void {
  haptic();
  form.keepCurrentCode = !form.keepCurrentCode;
  if (form.keepCurrentCode) form.accessCode = '';
}

function parseCustomExpiry(value: string): number | null {
  const s = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const t = new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
  const date = new Date(t);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d
    || date.getHours() !== h || date.getMinutes() !== mi) return null;
  return t;
}

/** 把表单转成服务端合同；返回 error 用于就地提示。 */
function buildPayload(): { ok: boolean; error?: string; payload?: ShareCreateInput | ShareUpdateInput } {
  const path = form.path.trim();
  if (!path) return { ok: false, error: '请填写要分享的 NAS 路径，例如 /volume1/family/photos。' };
  if (!path.startsWith('/')) return { ok: false, error: '分享路径需以 / 开头（写 NAS 上的绝对路径）。' };
  if (/[\r\n]/.test(path)) return { ok: false, error: '这条分享一次只能包含一个路径。' };

  let expiresAt: number | null;
  if (form.expiryMode === 'never') {
    expiresAt = null;
  } else if (form.expiryMode === 'custom') {
    const t = parseCustomExpiry(form.customExpiry);
    if (t === null) return { ok: false, error: '请选择自定义过期时间，或输入 YYYY-MM-DD HH:mm。' };
    if (t <= Date.now()) return { ok: false, error: '过期时间需要晚于当前时间。' };
    expiresAt = t;
  } else {
    const days = Number(form.expiryMode);
    if (!Number.isFinite(days) || days <= 0) return { ok: false, error: '无效的有效期。' };
    expiresAt = Date.now() + days * 86_400_000;
  }

  let maxAccess: number | null = null;
  if (form.maxAccess.trim()) {
    const n = Number(form.maxAccess);
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: '访问次数上限需要是大于 0 的整数，留空表示不限。' };
    maxAccess = n;
  }

  const name = form.name.trim();
  const accessCode = form.accessCode;
  const payload: ShareCreateInput = {
    path,
    expiresAt,
    maxAccess,
    allowDownload: form.allowDownload,
    allowUpload: form.allowUpload,
    allowList: form.allowList,
  };
  if (name) payload.name = name;
  if (accessCode) payload.accessCode = accessCode;

  if (form.mode === 'edit') {
    const update: ShareUpdateInput = { path, expiresAt, maxAccess, allowDownload: form.allowDownload, allowUpload: form.allowUpload, allowList: form.allowList };
    update.name = name;
    // 编辑时留空的新访问码＝保留原码（若原码保留开关打开）或清除；输入新码＝替换。
    if (accessCode) update.accessCode = accessCode;
    else if (!form.keepCurrentCode) update.accessCode = '';
    return { ok: true, payload: update };
  }
  return { ok: true, payload };
}

async function submitForm(): Promise<void> {
  if (form.submitting) return;
  const s = client.value;
  if (!s) {
    formError.value = '还没有连上 NAS，请先回到「我的」检查连接。';
    return;
  }
  const draft = buildPayload();
  if (!draft.ok || !draft.payload) {
    formError.value = draft.error ?? '请检查表单。';
    return;
  }
  formError.value = '';
  form.submitting = true;
  try {
    if (form.mode === 'create') {
      const created = await s.createShare(draft.payload as ShareCreateInput);
      form.submitting = false;
      showForm.value = false;
      const url = created.token ? buildShareUrl(created.token, shareBase.value) : '';
      result.value = {
        sourceId: created.id,
        title: '分享已创建',
        name: created.name || displayName(created),
        token: created.token,
        url,
        accessCode: form.accessCode,
        expiresAt: created.expiresAt ?? null,
      };
      resultSaved.value = false;
      showResult.value = true;
      void refresh(true);
      notify('分享已创建');
    } else {
      const updated = await s.updateShare(form.id, draft.payload as ShareUpdateInput);
      form.submitting = false;
      showForm.value = false;
      shares.value = shares.value.map((item) => (item.id === form.id ? { ...item, ...updated, token: updated.token || item.token } : item));
      if (expandedId.value === form.id) detailShare.value = { ...(detailShare.value ?? updated), ...updated };
      notify('分享已更新');
      void refresh(true);
    }
  } catch (e) {
    formError.value = errorText(e);
  } finally {
    form.submitting = false;
  }
}

// ─────────── 撤销 / 删除 ───────────

function confirmRevoke(s: ShareLink): void {
  haptic();
  uni.showModal({
    title: '撤销这条分享？',
    content: `撤销后「${displayName(s)}」的链接会立即失效。记录仍会保留，但暂不支持重新启用。`,
    confirmText: '撤销',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void runAction(s.id, 'revoke');
    },
  });
}

function confirmDelete(s: ShareLink): void {
  haptic();
  uni.showModal({
    title: '永久删除这条分享？',
    content: `「${displayName(s)}」的记录会被永久删除，之后无法查看或恢复。`,
    confirmText: '删除',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void runAction(s.id, 'delete');
    },
  });
}

async function runAction(id: string, kind: 'revoke' | 'delete'): Promise<void> {
  const s = client.value;
  if (!s || busyId.value) return;
  busyId.value = id;
  try {
    if (kind === 'revoke') {
      await s.revokeShare(id);
      notify('分享已撤销');
    } else {
      await s.deleteShare(id);
      shares.value = shares.value.filter((item) => item.id !== id);
      if (expandedId.value === id) {
        expanded.value = false;
        expandedId.value = '';
        detailShare.value = null;
      }
      if (result.value?.sourceId === id) closeResult(false);
      notify('分享已删除');
    }
    void refresh(true);
  } catch (e) {
    notify(errorText(e), 2800);
  } finally {
    busyId.value = '';
  }
}

// ─────────── 详情 / 结果 / 复制 ───────────

const expanded = ref(false);
const expandedId = ref('');
const detailLoading = ref(false);
const detailError = ref('');
const detailShare = ref<ShareLink | null>(null);

async function toggleDetails(s: ShareLink): Promise<void> {
  haptic();
  if (expanded.value && expandedId.value === s.id) {
    expanded.value = false;
    expandedId.value = '';
    detailShare.value = null;
    return;
  }
  expanded.value = true;
  expandedId.value = s.id;
  detailShare.value = s;
  detailError.value = '';
  detailLoading.value = true;
  try {
    const fresh = await client.value?.getShare(s.id);
    if (expanded.value && expandedId.value === s.id && fresh) {
      detailShare.value = fresh;
      shares.value = shares.value.map((item) => (item.id === s.id ? fresh : item));
    }
  } catch (e) {
    if (expanded.value && expandedId.value === s.id) detailError.value = errorText(e);
  } finally {
    if (expanded.value && expandedId.value === s.id) detailLoading.value = false;
  }
}

const detailVisits = computed(() => detailShare.value?.visits ?? detailShare.value?.logs ?? []);

const VISIT_ACTION_LABEL: Record<string, string> = { view: '打开分享页', list: '查看列表', download: '下载', upload: '上传' };
const VISIT_ERROR_LABEL: Record<string, string> = { BAD_ACCESS_CODE: '访问码错误', EXPIRED: '已过期', MAX_ACCESS: '次数已用尽', DENIED: '无权限', NOT_FOUND: '不存在', NOT_FILE: '不是文件' };

function visitActionText(v: ShareVisit): string {
  const action = String(v.action || 'view');
  return VISIT_ACTION_LABEL[action] || action;
}

function visitResultText(v: ShareVisit): string {
  if (v.ok === true || v.result === 'ok') return '成功';
  const code = String(v.code || v.result || '');
  return code ? VISIT_ERROR_LABEL[code] || code : '失败';
}

function shareUrlFor(s: ShareLink): string {
  return s.token ? buildShareUrl(s.token, shareBase.value) : '';
}

function copyData(data: string, message: string): void {
  if (!data) {
    notify('暂无可复制的链接或令牌，请刷新后重试。');
    return;
  }
  uni.setClipboardData({
    data,
    success: () => notify(message),
    fail: () => notify('复制失败，请手动选择文本复制'),
  });
}

interface ResultState {
  sourceId?: string;
  title: string;
  name: string;
  token: string;
  url: string;
  accessCode: string;
  expiresAt: string | number | null;
}

const showResult = ref(false);
const resultSaved = ref(false);
const result = ref<ResultState | null>(null);
const resultFullUrl = computed(() => {
  const r = result.value;
  if (!r) return '';
  if (r.url) return r.url;
  return r.token ? buildShareUrl(r.token, shareBase.value) : '';
});
const resultCodeUrl = computed(() => {
  const r = result.value;
  return r && r.url ? withShareCode(r.token, r.accessCode, shareBase.value) : '';
});

function closeResult(ask = true): void {
  if (!showResult.value) return;
  if (ask && !resultSaved.value) {
    uni.showModal({
      title: '还没有记下令牌？',
      content: '分享令牌不会在列表中以明文重新显示。请先复制链接或令牌；确认不再需要后可关闭此卡片。',
      confirmText: '跳过，直接关闭',
      cancelText: '返回',
      success: (r) => {
        if (r.confirm) finishCloseResult();
      },
    });
    return;
  }
  finishCloseResult();
}

function finishCloseResult(): void {
  showResult.value = false;
  result.value = null;
  resultSaved.value = false;
}

function ackResult(): void {
  resultSaved.value = true;
  finishCloseResult();
}

function openEditResult(): void {
  const r = result.value;
  if (!r) return;
  const src = shares.value.find((s) => s.id === r.sourceId)
    ?? ({ id: r.sourceId ?? '', token: r.token, name: r.name, paths: [], expiresAt: r.expiresAt, hasPassword: Boolean(r.accessCode) } as ShareLink);
  showResult.value = false;
  result.value = null;
  resultSaved.value = false;
  openEdit(src);
}
</script>

<template>
  <view class="page share-admin">
    <view class="body">
      <AppHeader
        back
        title="分享管理"
        :subtitle="listLoaded ? `${counts.active} 条有效 · 共 ${shares.length} 条` : '管理员 · 持久分享'"
        action="⟳"
        action-label="刷新分享列表"
        @action="refresh()"
      />

      <view class="intro card">
        <view class="intro-copy">
          <view class="intro-title">把 NAS 上的一份内容分享出去</view>
          <view class="intro-desc">每次分享只对应一个路径，可设置有效期、访问码、下载和上传权限。</view>
        </view>
        <view v-if="canManage" class="primary-btn new-btn" role="button" aria-label="新建分享" @tap="openCreate">＋ 新建分享</view>
      </view>

      <view v-if="startupWaiting" class="state-card">
        <view class="state-desc">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取连接与权限…' }}</view>
      </view>

      <view v-else-if="!connection.activeUrl" class="state-card">
        <view class="state-title">还没有连上 NAS</view>
        <view class="state-desc">持久分享保存在 NAS 服务端，连接之后才能查看。</view>
        <view class="primary-btn state-action" role="button" @tap="openConnect">去连接</view>
      </view>

      <view v-else-if="!canManage" class="state-card">
        <view class="state-title">需要管理员权限</view>
        <view class="state-desc">请先在「我的」切换到管理员模式，再来管理持久分享。</view>
        <view class="primary-btn state-action" role="button" @tap="openMe">前往「我的」</view>
      </view>

      <template v-else>
        <view v-if="showResult && result" class="result-card" role="region" aria-label="新建的分享">
          <view class="result-head">
            <view>
              <view class="result-eyebrow">{{ result.title }}</view>
              <view class="result-name">{{ result.name }}</view>
            </view>
            <view class="result-close" role="button" aria-label="关闭结果" @tap="closeResult(true)">×</view>
          </view>
          <view class="result-label">分享链接（公开网页，可输入访问码）</view>
          <view class="result-url selectable">{{ resultFullUrl || '连接地址未知，请复制令牌' }}</view>
          <view class="result-actions">
            <view class="primary-btn small" role="button" @tap="copyData(resultFullUrl, '分享链接已复制')">复制链接</view>
            <view class="ghost-btn small" role="button" @tap="copyData(result.token, '分享令牌已复制')">复制令牌</view>
          </view>
          <view class="result-label">分享令牌（请妥善保存，关闭后不再明文显示）</view>
          <view class="result-token selectable">{{ result.token || '服务端没有返回 token' }}</view>
          <view v-if="result.accessCode" class="result-meta">
            访问码已设置；也可复制带访问码的链接：<text class="link-text selectable" @tap="copyData(resultCodeUrl, '带访问码的链接已复制')">{{ resultCodeUrl }}</text>
          </view>
          <view v-if="result.accessCode" class="result-actions">
            <view class="ghost-btn small" role="button" @tap="copyData(resultCodeUrl, '带访问码的链接已复制')">复制带访问码的链接</view>
          </view>
          <view class="result-meta">有效期：{{ expiryText(result.expiresAt) }}</view>
          <view class="result-actions">
            <view class="ghost-btn small" role="button" @tap="openEditResult">编辑设置</view>
            <view class="primary-btn small" role="button" @tap="ackResult">我已保存</view>
          </view>
        </view>

        <view v-if="showForm" class="form-card card" role="region" aria-label="分享表单">
          <view class="form-title">{{ formTitle }}</view>

          <label class="field-label">
            <text>NAS 路径 <text class="required">*</text></text>
            <input
              v-model="form.path"
              class="field"
              placeholder="/volume1/家庭/旅行照片"
              maxlength="512"
            />
            <text class="hint">每一条分享只能填写一个完整路径，需在管理员允许共享的目录内。</text>
          </label>

          <label class="field-label">
            <text>分享标题（可选）</text>
            <input
              v-model="form.name"
              class="field"
              placeholder="留空时使用路径的最后一段"
              maxlength="80"
            />
          </label>

          <view class="field-label">
            <text>有效期</text>
            <view class="chip-row">
              <view class="chip-choice" :class="{ on: form.expiryMode === 'never' }" @tap="pickExpiry('never')">永不过期</view>
              <view class="chip-choice" :class="{ on: form.expiryMode === '1' }" @tap="pickExpiry('1')">1 天</view>
              <view class="chip-choice" :class="{ on: form.expiryMode === '7' }" @tap="pickExpiry('7')">7 天</view>
              <view class="chip-choice" :class="{ on: form.expiryMode === '30' }" @tap="pickExpiry('30')">30 天</view>
              <view class="chip-choice" :class="{ on: form.expiryMode === 'custom' }" @tap="pickExpiry('custom')">自定义</view>
            </view>
          </view>

          <view v-if="form.expiryMode === 'custom'" class="field-label">
            <text>过期时间（本机时间）</text>
            <picker mode="date" :value="form.customExpiry.slice(0, 10)" @change="onCustomExpiry">
              <view class="field picker-value">{{ form.customExpiry ? formatTime(Date.parse(form.customExpiry)) : '选择日期' }}</view>
            </picker>
            <input
              type="text"
              class="field"
              :value="form.customExpiry.replace('T', ' ')"
              placeholder="2026-12-31 18:00"
              maxlength="16"
              @input="onCustomExpiryInput"
            />
            <text class="hint">格式：YYYY-MM-DD HH:mm（或选择日期后保留 00:00）。</text>
          </view>

          <label class="field-label">
            <text>访问码（可选）</text>
            <input
              v-model="form.accessCode"
              class="field"
              :password="true"
              :placeholder="form.mode === 'edit' && form.keepCurrentCode ? '输入新访问码，留空保留原访问码' : '留空表示不设置访问码'"
              maxlength="64"
            />
          </label>
          <view v-if="form.mode === 'edit' && form.keepCurrentCode" class="keep-row" role="button" @tap="toggleKeepCode">
            <view class="keep-toggle" :class="{ on: form.keepCurrentCode }">{{ form.keepCurrentCode ? '✓' : '' }}</view>
            <text>保留当前访问码（取消后留空＝清除访问码；输入新码＝替换）</text>
          </view>
          <view v-if="form.mode === 'edit' && !form.keepCurrentCode" class="keep-row">
            <text>当前没有访问码，或已取消保留；留空保存会清除访问码。</text>
          </view>

          <view class="field-label">
            <text>访问权限</text>
            <view class="perm-grid">
              <view class="perm-toggle" :class="{ on: form.allowDownload }" role="button" @tap="toggleFlag('allowDownload')">
                <view class="perm-check">{{ form.allowDownload ? '✓' : '' }}</view><text>允许下载</text>
              </view>
              <view class="perm-toggle" :class="{ on: form.allowList }" role="button" @tap="toggleFlag('allowList')">
                <view class="perm-check">{{ form.allowList ? '✓' : '' }}</view><text>允许列目录</text>
              </view>
              <view class="perm-toggle" :class="{ on: form.allowUpload }" role="button" @tap="toggleFlag('allowUpload')">
                <view class="perm-check">{{ form.allowUpload ? '✓' : '' }}</view><text>允许上传</text>
              </view>
            </view>
          </view>

          <label class="field-label">
            <text>访问次数上限（可选）</text>
            <input
              v-model="form.maxAccess"
              class="field"
              type="number"
              placeholder="留空表示不限次数"
              maxlength="9"
            />
            <text class="hint">正整数。达到上限后链接会显示为已用尽，不再放行。</text>
          </label>

          <view v-if="formError" class="inline-error">{{ formError }}</view>

          <view class="form-actions">
            <view class="ghost-btn" role="button" @tap="closeForm">取消</view>
            <view class="primary-btn" :class="{ disabled: form.submitting }" role="button" @tap="submitForm">
              {{ form.submitting ? '正在保存…' : form.mode === 'create' ? '创建分享' : '保存修改' }}
            </view>
          </view>
        </view>

        <view class="list-head">
          <view>
            <view class="list-title">全部分享</view>
            <view class="list-sub">{{ refreshing || startupLoading ? '正在同步…' : '点击刷新可更新访问次数与状态' }}</view>
          </view>
          <view class="refresh-link" role="button" @tap="refresh()">{{ refreshing ? '刷新中…' : '刷新' }}</view>
        </view>

        <view v-if="listError" class="inline-error error-block">
          <view>{{ listError }}</view>
          <view class="retry-link" role="button" @tap="refresh()">重试</view>
        </view>

        <view v-if="listLoading && !shares.length && !listLoaded" class="state-card">
          <view class="state-desc">正在加载分享列表…</view>
        </view>

        <EmptyState
          v-else-if="!shares.length && !listLoading && listLoaded && !listError"
          icon="⇅"
          title="还没有分享记录"
          desc="点上方「新建分享」，选择 NAS 路径、有效期和访问权限即可生成一条链接。"
          action-text="新建第一条分享"
          @action="openCreate"
        />

        <view v-for="s in shares" :key="s.id" class="share-card card">
          <view class="share-head">
            <view class="share-main">
              <view class="share-title">{{ displayName(s) }}</view>
              <view class="share-path selectable">{{ s.paths[0] || '路径未知' }}</view>
            </view>
            <view class="status-pill" :class="statusOf(s)">{{ statusLabel(s) }}</view>
          </view>

          <view class="share-meta">
            <view class="meta-line">
              <text class="meta-key">权限</text>
              <text class="meta-val">{{ permissionText(s) }}</text>
            </view>
            <view class="meta-line">
              <text class="meta-key">有效期</text>
              <text class="meta-val">{{ expiryText(s.expiresAt) }}</text>
            </view>
            <view class="meta-line">
              <text class="meta-key">访问次数</text>
              <text class="meta-val">{{ accessText(s) }}</text>
              <text v-if="s.hasPassword" class="code-tag">有访问码</text>
            </view>
            <view class="meta-line">
              <text class="meta-key">创建时间</text>
              <text class="meta-val">{{ formatTime(s.createdAt) }}</text>
            </view>
            <view v-if="s.revokedAt" class="meta-line">
              <text class="meta-key">撤销时间</text>
              <text class="meta-val">{{ formatTime(s.revokedAt) }}</text>
            </view>
          </view>

          <view class="share-actions">
            <view class="action-btn" role="button" @tap="toggleDetails(s)">
              {{ expanded && expandedId === s.id ? '收起详情' : '详情' }}
            </view>
            <view class="action-btn" :class="{ disabled: statusOf(s) !== 'active' }" role="button" @tap="statusOf(s) === 'active' && copyData(shareUrlFor(s), '分享链接已复制')">复制链接</view>
            <view class="action-btn" :class="{ disabled: busyId === s.id }" role="button" @tap="copyData(s.token, '分享令牌已复制')">复制令牌</view>
            <view class="action-btn" role="button" :class="{ disabled: statusOf(s) === 'revoked' || busyId === s.id }" @tap="openEdit(s)">编辑</view>
            <view
              v-if="statusOf(s) !== 'revoked'"
              class="action-btn danger"
              role="button"
              :class="{ disabled: busyId === s.id }"
              @tap="confirmRevoke(s)"
            >撤销</view>
            <view
              class="action-btn danger-text"
              role="button"
              :class="{ disabled: busyId === s.id }"
              @tap="confirmDelete(s)"
            >删除</view>
          </view>

          <view v-if="expanded && expandedId === s.id" class="share-detail">
            <view class="detail-kv">
              <text class="meta-key">分享入口</text>
              <text class="detail-val selectable">{{ shareUrlFor(s) || '无令牌' }}</text>
            </view>
            <view class="detail-kv">
              <text class="meta-key">最近访问</text>
              <text class="detail-val">{{ formatTime(s.lastAccessAt) }}</text>
            </view>
            <view v-if="detailLoading" class="detail-note">正在读取详情…</view>
            <view v-if="detailError" class="inline-error">{{ detailError }}</view>
            <view v-if="detailVisits.length" class="visit-list">
              <view class="visit-title">访问记录（最近 {{ detailVisits.length }} 条）</view>
              <view v-for="(v, idx) in detailVisits" :key="String(v.id ?? idx)" class="visit-row">
                <text>{{ formatTime(v.at ?? v.visitedAt) }}</text>
                <text>{{ visitActionText(v) }}</text>
                <text v-if="v.ip || v.ipAddress">{{ v.ip || v.ipAddress }}</text>
                <text v-if="v.path">/{{ v.path }}</text>
                <text>{{ visitResultText(v) }}</text>
              </view>
            </view>
            <view v-else-if="!detailLoading && !detailError" class="detail-note">
              暂无访问记录。把分享链接发出去后，这里会显示每一次访问的结果。
            </view>
          </view>
        </view>
      </template>
    </view>
  </view>
</template>

<style scoped>
.share-admin { padding-bottom: 12px; }
.intro { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px; margin: 4px 0 14px; }
.intro-copy { flex: 1; min-width: 0; }
.intro-title { color: var(--text); font-size: var(--fs-lg); font-weight: 650; }
.intro-desc { margin-top: 5px; color: var(--muted); font-size: var(--fs-sm); line-height: 1.55; }
.new-btn { flex: none; white-space: nowrap; }
.primary-btn, .ghost-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 42px; padding: 0 16px; border-radius: var(--r-pill); font-size: var(--fs-md); font-weight: 600; box-sizing: border-box; }
.primary-btn { color: #fff; background: var(--primary); }
.ghost-btn { color: var(--sub); background: var(--card); border: 1px solid var(--glass-brd); font-weight: 500; }
.small { min-height: 36px; padding: 0 12px; font-size: var(--fs-sm); }
.disabled { opacity: .5; pointer-events: none; }
.state-card { padding: 20px 16px; margin: 0 0 12px; text-align: center; background: var(--card); border: 1px solid var(--line); border-radius: var(--r-lg); }
.state-title { color: var(--text); font-size: var(--fs-lg); font-weight: 600; }
.state-desc { margin-top: 6px; color: var(--muted); font-size: var(--fs-sm); line-height: 1.6; }
.state-action { margin-top: 12px; }
.result-card { padding: 16px; margin: 0 0 14px; background: var(--primary-soft); border: 1px solid var(--primary-line); border-radius: var(--r-lg); display: flex; flex-direction: column; gap: 9px; }
.result-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.result-eyebrow { color: var(--primary-dark); font-size: var(--fs-xs); font-weight: 600; }
.result-name { margin-top: 2px; color: var(--text); font-weight: 650; font-size: var(--fs-lg); overflow-wrap: anywhere; }
.result-close { width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; border-radius: 50%; color: var(--sub); font-size: 22px; flex: none; }
.result-label { color: var(--muted); font-size: var(--fs-xs); }
.result-url, .result-token { padding: 9px 10px; background: var(--card); border-radius: var(--r-sm); color: var(--text); font-size: var(--fs-sm); overflow-wrap: anywhere; word-break: break-all; }
.result-token { font-family: var(--mono); }
.result-meta { color: var(--sub); font-size: var(--fs-xs); line-height: 1.65; overflow-wrap: anywhere; }
.link-text { color: var(--primary-dark); word-break: break-all; }
.result-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.form-card { padding: 16px; margin: 4px 0 16px; display: flex; flex-direction: column; gap: 13px; }
.form-title { color: var(--text); font-size: var(--fs-xl); font-weight: 650; }
.field-label { display: flex; flex-direction: column; gap: 6px; color: var(--sub); font-size: var(--fs-sm); }
.required { color: var(--danger); }
.field { box-sizing: border-box; width: 100%; height: 44px; padding: 0 12px; border: 1px solid var(--line); border-radius: var(--r-sm); color: var(--text); background: var(--bg); font-size: var(--fs-md); }
.picker-value { display: flex; align-items: center; }
.hint { color: var(--muted); font-size: var(--fs-xs); line-height: 1.55; }
.chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
.chip-choice { padding: 7px 12px; border: 1px solid var(--line); border-radius: var(--r-pill); background: var(--card); color: var(--sub); font-size: var(--fs-sm); }
.chip-choice.on { color: #fff; background: var(--primary); border-color: var(--primary); font-weight: 600; }
.keep-row { display: flex; align-items: flex-start; gap: 8px; margin-top: -3px; color: var(--muted); font-size: var(--fs-xs); line-height: 1.5; }
.keep-toggle, .perm-check { width: 18px; height: 18px; border-radius: 5px; border: 1px solid var(--line); display: inline-flex; align-items: center; justify-content: center; color: #fff; font-size: 12px; flex: none; box-sizing: border-box; }
.keep-toggle.on, .perm-toggle.on .perm-check { background: var(--primary); border-color: var(--primary); }
.perm-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.perm-toggle { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 42px; padding: 0 6px; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--card); color: var(--muted); font-size: var(--fs-sm); }
.perm-toggle.on { color: var(--primary-dark); border-color: var(--primary-line); background: var(--primary-soft); font-weight: 600; }
.form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.inline-error { padding: 10px 12px; color: var(--danger); background: var(--danger-soft); border-radius: var(--r-sm); font-size: var(--fs-sm); line-height: 1.55; overflow-wrap: anywhere; }
.error-block { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 0 0 12px; }
.retry-link { color: var(--danger); font-weight: 600; flex: none; }
.list-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 18px 2px 10px; }
.list-title { color: var(--text); font-size: var(--fs-xl); font-weight: 650; }
.list-sub { margin-top: 3px; color: var(--muted); font-size: var(--fs-xs); }
.refresh-link { color: var(--primary-dark); font-size: var(--fs-sm); font-weight: 600; padding: 8px 0 8px 12px; flex: none; }
.share-card { padding: 16px; margin: 0 0 12px; }
.share-head { display: flex; align-items: flex-start; gap: 10px; }
.share-main { flex: 1; min-width: 0; }
.share-title { color: var(--text); font-size: var(--fs-lg); font-weight: 650; overflow-wrap: anywhere; }
.share-path { margin-top: 4px; color: var(--muted); font-size: var(--fs-xs); overflow-wrap: anywhere; word-break: break-all; }
.status-pill { flex: none; padding: 4px 10px; border-radius: var(--r-pill); font-size: var(--fs-xs); font-weight: 600; color: var(--primary-dark); background: var(--primary-soft); }
.status-pill.revoked, .status-pill.expired, .status-pill.exhausted { color: var(--danger); background: var(--danger-soft); }
.share-meta { margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--hair); display: flex; flex-direction: column; gap: 6px; }
.meta-line { display: flex; align-items: baseline; gap: 8px; font-size: var(--fs-sm); line-height: 1.45; }
.meta-key { color: var(--muted); flex: none; min-width: 56px; }
.meta-val { color: var(--sub); overflow-wrap: anywhere; }
.code-tag { margin-left: auto; padding: 2px 7px; border-radius: var(--r-pill); background: var(--soft); color: var(--sub); font-size: var(--fs-xs); flex: none; }
.share-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 13px; padding-top: 12px; border-top: 1px solid var(--hair); }
.action-btn { padding: 8px 12px; min-height: 22px; border: 1px solid var(--line); border-radius: var(--r-pill); color: var(--sub); background: var(--card); font-size: var(--fs-xs); font-weight: 500; text-align: center; box-sizing: border-box; }
.action-btn.primary-soft { color: var(--primary-dark); border-color: var(--primary-line); background: var(--primary-soft); font-weight: 600; }
.action-btn.danger { color: var(--danger); border-color: var(--danger-line); background: var(--danger-soft); }
.action-btn.danger-text { color: var(--danger); }
.share-detail { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--hair); display: flex; flex-direction: column; gap: 8px; }
.detail-kv { display: flex; gap: 8px; align-items: baseline; font-size: var(--fs-sm); }
.detail-val { min-width: 0; color: var(--sub); overflow-wrap: anywhere; word-break: break-all; }
.detail-note { color: var(--muted); font-size: var(--fs-xs); line-height: 1.6; }
.visit-list { display: flex; flex-direction: column; gap: 6px; }
.visit-title { color: var(--sub); font-size: var(--fs-sm); font-weight: 600; }
.visit-row { display: flex; flex-wrap: wrap; gap: 6px 12px; padding: 7px 9px; border-radius: var(--r-sm); background: var(--bg); color: var(--sub); font-size: var(--fs-xs); overflow-wrap: anywhere; }
@media (max-width: 370px) {
  .intro { flex-direction: column; align-items: stretch; }
  .new-btn { align-self: flex-start; }
  .perm-grid { grid-template-columns: 1fr; }
}
</style>
