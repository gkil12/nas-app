<script setup lang="ts">
import { computed, ref } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import { useGuestInboxStore } from '../../stores/guestInbox';
import { type GuestCollection, type GuestCategory, type GuestTheme } from '../../api/guestInbox';
import { formatBytes, formatRelative } from '../../shared/human';
import { startupGate } from '../../core/ready';

const inbox = useGuestInboxStore();
const creating = ref(false);
const editingId = ref('');
const submitting = ref(false);
const title = ref('');
const recipientName = ref('');
const accessCode = ref('');
const totalGb = ref('50');
const fileGb = ref('10');
const maxFiles = ref('1000');
const expiryDays = ref('30');
const category = ref<GuestCategory>('other');
const theme = ref<GuestTheme>('minimal');
const extensions = ref('');
const allowFolders = ref(true);
const showExtra = ref(false);
const categoryValues: GuestCategory[] = ['other', 'photography', 'baby', 'travel', 'project', 'wedding'];
const categoryLabels = ['通用', '照片视频', '成长记录', '旅行活动', '工作项目', '婚礼'];
const themeValues: GuestTheme[] = ['minimal', 'nature', 'warm', 'wedding'];
const themeLabels = ['简约灰蓝', '自然青绿', '暖杏时光', '婚礼花园'];
const expandedId = ref('');
const archiveTarget = ref<Record<string, string>>({});
const busyId = ref('');
let retryAfterStartup: (() => void) | null = null;
let refreshVersion = 0;
const startupPending = ref(!startupGate.isOpen);
const startupNotice = ref('');

const activeCount = computed(() => inbox.collections.filter((item) => item.status === 'open').length);

onShow(() => {
  void refreshIfAdmin();
});
function cancelRefresh(): void {
  refreshVersion++;
  retryAfterStartup?.();
  retryAfterStartup = null;
}
onHide(cancelRefresh);
onUnload(cancelRefresh);

/**
 * 等启动序列跑完再判身份。
 *
 * 冷启动那一刻 `session.mode` 还是 `guest`（本地会话要等 `onLaunch` 里
 * `session.restore()`），直接 `if (inbox.isAdmin)` 会**跳过整次加载** ——
 * 页面空着，且不会自己补上，只能手点切页回来。
 */
async function refreshIfAdmin(): Promise<void> {
  const version = ++refreshVersion;
  retryAfterStartup?.();
  retryAfterStartup = null;
  startupPending.value = !startupGate.isOpen;
  startupNotice.value = '';
  const ready = await startupGate.wait();
  if (version !== refreshVersion) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    startupNotice.value = '正在连接 NAS，请稍候…';
    retryAfterStartup = startupGate.onOpen(() => {
      retryAfterStartup = null;
      void refreshIfAdmin();
    });
    return;
  }
  startupPending.value = false;
  if (!inbox.isAdmin) return;
  await refresh();
}

async function refresh(): Promise<void> {
  try {
    await inbox.load();
  } catch {
    // Store exposes a user-facing error; keep the current view mounted.
  }
}

async function createInvite(): Promise<void> {
  const total = Number(totalGb.value);
  const perFile = Number(fileGb.value);
  const files = Number(maxFiles.value);
  if (!title.value.trim()) {
    inbox.error = '先给这次收件起个名字';
    return;
  }
  if (![total, perFile, files].every(Number.isFinite) || total <= 0 || perFile <= 0 || files < 1 || perFile > total) {
    inbox.error = '请检查容量和文件数量；单文件上限不能超过总容量';
    return;
  }
  submitting.value = true;
  inbox.error = '';
  try {
    const existing = inbox.collections.find((item) => item.id === editingId.value);
    const expiresAt = expiryDays.value === 'keep' ? existing?.expiresAt ?? null : expiryDays.value
      ? new Date(Date.now() + Number(expiryDays.value) * 86_400_000).toISOString()
      : null;
    const draft = {
      title: title.value.trim(),
      recipientName: recipientName.value.trim(),
      ...(!editingId.value || accessCode.value.trim() ? { accessCode: accessCode.value.trim() } : {}),
      maxTotalBytes: Math.floor(total * 1024 ** 3),
      maxFileBytes: Math.floor(perFile * 1024 ** 3),
      maxFiles: Math.floor(files),
      expiresAt,
      allowFolders: allowFolders.value,
      category: category.value,
      theme: theme.value,
      acceptedExtensions: extensions.value.split(/[,，\s]+/).map((value) => value.trim().replace(/^\./, '')).filter(Boolean),
    };
    const item = editingId.value ? await inbox.update(editingId.value, draft) : await inbox.create(draft);
    title.value = '';
    recipientName.value = '';
    accessCode.value = '';
    creating.value = false;
    editingId.value = '';
    uni.setClipboardData({ data: shareUrl(item.slug), success: () => uni.showToast({ title: '收件链接已复制', icon: 'none' }) });
  } catch (e) {
    inbox.error = e instanceof Error ? e.message : String(e);
  } finally {
    submitting.value = false;
  }
}

function shareUrl(slug: string): string {
  return `${inbox.publicBaseUrl}/r/${encodeURIComponent(slug)}`;
}

function editInvite(item: GuestCollection): void {
  editingId.value = item.id;
  title.value = item.title;
  recipientName.value = item.recipientName;
  accessCode.value = '';
  totalGb.value = String(item.maxTotalBytes / 1024 ** 3);
  fileGb.value = String(item.maxFileBytes / 1024 ** 3);
  maxFiles.value = String(item.maxFiles);
  expiryDays.value = 'keep';
  category.value = item.category;
  theme.value = item.theme;
  extensions.value = item.acceptedExtensions.join(', ');
  allowFolders.value = item.allowFolders;
  creating.value = true;
  uni.pageScrollTo({ scrollTop: 0, duration: 150 });
}

function newInvite(): void {
  editingId.value = '';
  title.value = '';
  recipientName.value = '';
  accessCode.value = '';
  totalGb.value = '50'; fileGb.value = '10'; maxFiles.value = '1000'; expiryDays.value = '30';
  category.value = 'other'; theme.value = 'minimal'; extensions.value = ''; allowFolders.value = true;
  creating.value = true;
  inbox.error = '';
}

function copyLink(slug: string): void {
  uni.setClipboardData({ data: shareUrl(slug), success: () => uni.showToast({ title: '链接已复制', icon: 'none' }) });
}

async function toggleInvite(item: (typeof inbox.collections)[number]): Promise<void> {
  busyId.value = item.id;
  inbox.error = '';
  try {
    await inbox.update(item.id, { status: item.status === 'open' ? 'closed' : 'open' });
  } catch (e) {
    inbox.error = e instanceof Error ? e.message : String(e);
  } finally {
    busyId.value = '';
  }
}

async function toggleDetails(id: string): Promise<void> {
  if (expandedId.value === id) {
    expandedId.value = '';
    return;
  }
  expandedId.value = id;
  try {
    await inbox.loadFiles(id);
  } catch (e) {
    inbox.error = e instanceof Error ? e.message : String(e);
  }
}

async function revoke(id: string): Promise<void> {
  const result = await new Promise<boolean>((resolve) => {
    uni.showModal({ title: '撤销访客授权', content: '访客需要重新打开链接并通过访问码获取新身份。', success: (res) => resolve(res.confirm) });
  });
  if (!result) return;
  busyId.value = id;
  try {
    const count = await inbox.revokeSessions(id);
    uni.showToast({ title: `已撤销 ${count} 个会话`, icon: 'none' });
  } catch (e) {
    inbox.error = e instanceof Error ? e.message : String(e);
  } finally {
    busyId.value = '';
  }
}

async function archive(id: string): Promise<void> {
  const target = archiveTarget.value[id]?.trim();
  if (!target) {
    inbox.error = '填写归档子目录，例如：家庭/2026';
    return;
  }
  busyId.value = id;
  inbox.error = '';
  try {
    const moved = await inbox.archive(id, target);
    archiveTarget.value = { ...archiveTarget.value, [id]: '' };
    await inbox.loadFiles(id);
    uni.showToast({ title: `已归档 ${moved} 个文件`, icon: 'none' });
  } catch (e) {
    inbox.error = e instanceof Error ? e.message : String(e);
  } finally {
    busyId.value = '';
  }
}

function openAdminSettings(): void {
  uni.reLaunch({ url: '/pages/me/index' });
}
</script>

<template>
  <view class="page inbox-page">
    <view class="body">
      <AppHeader title="访客收件" :subtitle="inbox.isAdmin ? `${activeCount} 个开放邀请` : '管理分享邀请'" :action="!startupPending && inbox.isAdmin ? '⟳' : ''" action-label="刷新" @action="refresh" />

      <view v-if="startupPending" class="empty-card">{{ startupNotice || '正在读取 NAS 会话…' }}</view>
      <view v-else-if="!inbox.isAdmin" class="login-card">
        <text class="eyebrow">SHIGUANG · NAS</text>
        <text class="login-title">由 NAS 管理员统一管理</text>
        <text class="login-desc">访客邀请已接入 NAS 服务，使用同一个地址和管理员会话，无需额外密码。</text>
        <view class="primary-btn" @tap="openAdminSettings">前往「我的」切换管理员</view>
      </view>

      <template v-else>
        <view class="summary-card">
          <view class="summary-top">
            <view>
              <text class="summary-label">收件区可用空间</text>
              <text class="summary-value">{{ inbox.storage?.storage.available ? formatBytes(inbox.storage.storage.freeBytes) : '暂不可用' }}</text>
            </view>
            <view class="summary-count"><text class="summary-value">{{ inbox.collections.length }}</text><text class="summary-label">份邀请</text></view>
          </view>
          <view class="summary-foot">{{ formatBytes(inbox.storage?.summary.totalBytes ?? 0) }} 已收件 · {{ inbox.storage?.summary.uploadingCount ?? 0 }} 个上传中</view>
        </view>

        <view class="section-heading">
          <view><text class="section-title">收件邀请</text><text class="section-hint">每次交付单独创建，链接可随时关闭</text></view>
          <view class="share-origin">分享域名 <text>{{ inbox.publicBaseUrl || '请先配置 NAS 地址' }}</text></view>
        </view>

        <view v-if="creating" class="form-card">
          <view class="form-title">{{ editingId ? '编辑邀请' : '新建邀请' }}</view>
          <input v-model="title" class="field" placeholder="这次收件的名称" maxlength="120" />
          <input v-model="recipientName" class="field" placeholder="收件人称呼（可选）" maxlength="60" />
          <input v-model="accessCode" class="field" :placeholder="editingId ? '新访问码（留空保留原码）' : '访问码（可选，至少 4 位）'" maxlength="64" />
          <view class="field-pair">
            <label class="field-label">总容量（GiB）<input v-model="totalGb" class="field compact" type="number" /></label>
            <label class="field-label">单文件（GiB）<input v-model="fileGb" class="field compact" type="number" /></label>
          </view>
          <view class="field-pair">
            <label class="field-label">文件数量<input v-model="maxFiles" class="field compact" type="number" /></label>
            <label class="field-label">有效期
              <picker :range="['7 天', '30 天', '90 天', '不限期']" :value="expiryDays === '7' ? 0 : expiryDays === '30' ? 1 : expiryDays === '90' ? 2 : 3" @change="(e: any) => expiryDays = ['7','30','90',''][Number(e.detail.value)]">
                <view class="field compact picker-value">{{ expiryDays === 'keep' ? '保留原有效期' : expiryDays ? `${expiryDays} 天` : '不限期' }}</view>
              </picker>
            </label>
          </view>
          <view class="text-action" @tap="showExtra = !showExtra">{{ showExtra ? '收起更多选项' : '更多选项：场景、主题和文件类型' }}</view>
          <template v-if="showExtra">
            <view class="field-pair">
              <label class="field-label">收件场景<picker :range="categoryLabels" :value="categoryValues.indexOf(category)" @change="(e: any) => category = categoryValues[Number(e.detail.value)]"><view class="field compact picker-value">{{ categoryLabels[categoryValues.indexOf(category)] }}</view></picker></label>
              <label class="field-label">访客页主题<picker :range="themeLabels" :value="themeValues.indexOf(theme)" @change="(e: any) => theme = themeValues[Number(e.detail.value)]"><view class="field compact picker-value">{{ themeLabels[themeValues.indexOf(theme)] }}</view></picker></label>
            </view>
            <input v-model="extensions" class="field" placeholder="允许的扩展名（留空不限，例如 jpg,png,mp4）" />
            <view class="details-meta" @tap="allowFolders = !allowFolders">{{ allowFolders ? '✓' : '○' }} 允许上传整个文件夹</view>
          </template>
          <view class="form-actions">
            <view class="secondary-btn" @tap="creating = false">取消</view>
            <view class="primary-btn" :class="{ disabled: submitting }" @tap="!submitting && createInvite()">{{ submitting ? '正在保存…' : editingId ? '保存邀请' : '创建并复制链接' }}</view>
          </view>
        </view>
        <view v-else class="new-button" @tap="newInvite">＋ 新建收件邀请</view>

        <view v-if="inbox.error" class="inline-error">{{ inbox.error }}</view>
        <view v-if="inbox.loading && !inbox.collections.length" class="empty-card">正在加载邀请…</view>
        <view v-else-if="!inbox.collections.length && !creating" class="empty-card">
          <text class="empty-title">还没有收件邀请</text>
          <text>创建一份邀请，对方就能通过链接上传文件。</text>
        </view>

        <view v-for="item in inbox.collections" :key="item.id" class="invite-card">
          <view class="invite-heading">
            <view class="invite-main">
              <text class="invite-title">{{ item.title }}</text>
              <text class="invite-sub">{{ item.recipientName || '未设置收件人' }} · {{ formatRelative(Date.parse(item.createdAt)) }}创建</text>
            </view>
            <view class="status" :class="item.status">{{ item.status === 'open' ? '开放' : '已关闭' }}</view>
          </view>
          <view class="usage-row"><text>{{ item.fileCount }} 个文件</text><text>{{ formatBytes(item.totalBytes) }} / {{ formatBytes(item.maxTotalBytes) }}</text></view>
          <view class="usage-track"><view class="usage-fill" :style="{ width: `${Math.min(100, item.maxTotalBytes ? item.totalBytes / item.maxTotalBytes * 100 : 0)}%` }" /></view>
          <view class="invite-actions">
            <view class="copy-action" @tap="copyLink(item.slug)">复制分享链接</view>
            <view class="manage-action" @tap="toggleDetails(item.id)">{{ expandedId === item.id ? '收起管理' : '管理与文件' }} <text>{{ expandedId === item.id ? '⌃' : '›' }}</text></view>
          </view>
          <view v-if="expandedId === item.id" class="details">
            <view class="details-meta">链接：{{ shareUrl(item.slug) }}</view>
            <view v-if="item.expiresAt" class="details-meta">截止：{{ new Date(item.expiresAt).toLocaleString() }}</view>
            <view class="manage-row">
              <view class="secondary-btn" @tap="editInvite(item)">编辑邀请配置</view>
              <view class="text-action" :class="{ warn: item.status === 'open' }" @tap="toggleInvite(item)">{{ busyId === item.id ? '处理中…' : item.status === 'open' ? '关闭邀请' : '重新开放' }}</view>
            </view>
            <view v-if="inbox.filesByCollection[item.id]?.length" class="file-list">
              <view v-for="file in inbox.filesByCollection[item.id]" :key="file.id" class="file-row">
                <view class="file-main"><text class="file-name">{{ file.name }}</text><text class="file-meta">{{ file.status === 'complete' ? '已完成' : file.status === 'finalizing' ? '正在校验' : '上传中' }} · {{ formatBytes(file.size) }}</text></view>
                <text v-if="file.archivedAt" class="archived">已归档</text>
              </view>
            </view>
            <view v-else class="details-meta">还没有上传记录</view>
            <view v-if="item.archiveEnabled" class="archive-box">
              <input v-model="archiveTarget[item.id]" class="field archive-field" placeholder="归档子目录，例如：家庭/2026" />
              <view class="secondary-btn" @tap="archive(item.id)">归档已完成文件</view>
            </view>
            <view class="revoke" @tap="revoke(item.id)">撤销现有访客授权</view>
          </view>
        </view>
      </template>
    </view>
    <TabBar current="guest-inbox" />
  </view>
</template>

<style scoped>
.inbox-page { background: var(--bg); }
.login-card, .summary-card, .form-card, .invite-card, .empty-card { background: var(--card); border: 1px solid var(--hair); border-radius: var(--r-lg); }
.login-card { display: flex; flex-direction: column; gap: 14px; padding: 22px 20px; margin-top: 10px; }
.eyebrow { color: var(--primary-dark); font-size: 10px; letter-spacing: 1.2px; font-weight: 600; }
.login-title, .section-title, .form-title { color: var(--text); font-weight: 650; font-size: 19px; letter-spacing: -.3px; }
.login-desc, .section-hint, .summary-label, .summary-foot, .invite-sub, .usage-row, .details-meta, .file-meta { color: var(--muted); font-size: 12px; line-height: 1.55; }
.field { box-sizing: border-box; width: 100%; height: 44px; padding: 0 12px; border: 1px solid var(--hair); border-radius: var(--r-sm); color: var(--text); background: var(--bg); font-size: 14px; }
.primary-btn { display: inline-flex; align-items: center; justify-content: center; padding: 12px 16px; border-radius: 10px; background: var(--primary); color: #fff; font-size: 14px; font-weight: 600; }
.disabled { opacity: .55; }
.summary-card { padding: 16px; margin: 8px 0 22px; }
.summary-top { display: flex; justify-content: space-between; align-items: center; }
.summary-top > view:first-child, .summary-count { display: flex; flex-direction: column; gap: 4px; }
.summary-value { color: var(--text); font-size: 22px; font-weight: 650; letter-spacing: -.3px; }
.summary-count { text-align: right; }
.summary-foot { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--hair); }
.section-heading { display: flex; align-items: center; justify-content: space-between; margin: 0 2px 12px; }
.section-heading > view:first-child { display: flex; flex-direction: column; gap: 3px; }
.section-title { font-size: 16px; }
.section-hint { font-size: 11px; }
.share-origin { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; max-width: 48%; color: var(--muted); font-size: 10px; text-align: right; }
.share-origin text { color: var(--primary-dark); font-size: 11px; overflow-wrap: anywhere; }
.new-button { height: 50px; display: flex; align-items: center; justify-content: center; border: 1px dashed var(--primary-line); border-radius: var(--r-md); color: var(--primary-dark); background: var(--primary-soft); font-size: 14px; font-weight: 600; margin: 0 0 12px; }
.form-card { padding: 16px; margin: 0 0 12px; display: flex; flex-direction: column; gap: 10px; }
.form-title { font-size: 16px; margin-bottom: 2px; }
.field-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.field-label { color: var(--muted); font-size: 11px; display: flex; flex-direction: column; gap: 6px; }
.compact { height: 40px; margin-top: 3px; font-size: 13px; }
.picker-value { display: flex; align-items: center; color: var(--text); background: var(--bg); }
.form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 5px; }
.secondary-btn { display: inline-flex; align-items: center; justify-content: center; padding: 10px 13px; border: 1px solid var(--hair); border-radius: var(--r-sm); color: var(--sub); background: var(--card); font-size: 12px; }
.invite-card { padding: 16px; margin-bottom: 12px; }
.invite-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.invite-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.invite-title { color: var(--text); font-size: 15px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.status { padding: 5px 9px; border-radius: var(--r-pill); font-size: 10px; white-space: nowrap; background: var(--glass-2); color: var(--muted); }
.status.open { background: var(--primary-soft); color: var(--primary-dark); }
.usage-row { display: flex; justify-content: space-between; margin-top: 14px; }
.usage-track { height: 5px; background: var(--track); border-radius: var(--r-pill); margin-top: 7px; overflow: hidden; }
.usage-fill { height: 100%; background: var(--primary); border-radius: inherit; }
.invite-actions { display: grid; grid-template-columns: 1.15fr 1fr; gap: 8px; padding-top: 13px; margin-top: 12px; border-top: 1px solid var(--hair); }
.copy-action, .manage-action { min-height: 42px; display: flex; align-items: center; justify-content: center; gap: 6px; padding: 0 10px; border-radius: var(--r-md); font-size: 12px; font-weight: 600; }
.copy-action { color: #fff; background: var(--primary); }
.manage-action { color: var(--primary-dark); background: var(--primary-soft); }
.manage-action text { font-size: 18px; line-height: 1; }
.text-action { color: var(--primary-dark); font-size: 11px; }
.text-action.warn, .revoke { color: var(--danger); }
.details { margin-top: 13px; padding-top: 12px; border-top: 1px solid var(--hair); display: flex; flex-direction: column; gap: 8px; }
.manage-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--hair); }
.manage-row .secondary-btn { min-height: 44px; }
.manage-row .text-action { min-width: 44px; min-height: 44px; display: inline-flex; align-items: center; justify-content: center; padding: 0 6px; text-align: center; }
.details-meta { font-size: 11px; word-break: break-all; }
.file-list { border: 1px solid var(--hair); border-radius: 9px; overflow: hidden; }
.file-row { display: flex; align-items: center; gap: 8px; justify-content: space-between; padding: 9px 10px; border-bottom: 1px solid var(--hair); }
.file-row:last-child { border-bottom: 0; }
.file-main { display: flex; flex-direction: column; min-width: 0; gap: 2px; }
.file-name { color: var(--text); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.archived { color: var(--primary-dark); font-size: 10px; }
.archive-box { display: flex; flex-direction: column; gap: 8px; padding: 10px; background: var(--glass-2); border-radius: var(--r-md); }
.archive-field { height: 38px; font-size: 12px; }
.revoke { min-height: 44px; display: inline-flex; align-items: center; align-self: flex-start; font-size: 11px; padding: 0 8px; margin-left: -8px; }
.inline-error { padding: 10px 12px; margin: 8px 0 12px; color: var(--danger); background: var(--danger-soft); border-radius: 10px; font-size: 12px; }
.empty-card { padding: 28px 16px; margin-top: 8px; display: flex; flex-direction: column; align-items: center; gap: 7px; color: var(--muted); font-size: 12px; text-align: center; }
.empty-title { color: var(--text); font-size: 15px; font-weight: 600; }
</style>
