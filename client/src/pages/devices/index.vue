<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useSettingsStore } from '../../stores/settings';
import { formatCount, formatRelative } from '../../shared/human';
import { NasError } from '../../api/errors';
import type { DeviceToken, PairedDevice, NasUser } from '../../api/types';
import InviteSheet from '../../components/InviteSheet.vue';

/**
 * 设备与令牌。
 *
 * 这个页面的存在理由是「手机丢了怎么办」。在那之前，用户手上只有一把
 * 塞在 App 设置里的令牌，唯一的补救手段是去 NAS 上改环境变量重启服务——
 * 而那时候他多半没有 NAS 的访问条件。
 *
 * 所以本页的核心是**一处集中管理**：
 *   令牌列表回答「谁能进」，设备列表回答「谁在用、用了多少」。
 *
 * 两个刻意的设计：
 *
 * ① **令牌明文只出现一次，且必须由用户手动确认已保存。**
 *    服务端只存 sha256，界面上如果一闪而过地显示然后自动关掉，
 *    用户没来得及复制就只能重新签发。所以这里要求点「我已保存」才关闭。
 *
 * ② **默认只吊销、不删除。** 对安全事件来说，「知道有哪台设备曾经连过」
 *    比省一行数据重要得多。彻底删除需要显式再确认一次。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const settings = useSettingsStore();

const tokens = ref<DeviceToken[]>([]);
const meta = ref<{ count: number; active: number; max: number } | null>(null);
const devices = ref<PairedDevice[]>([]);
const members = ref<NasUser[]>([]);
const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;
const loadError = ref('');
const busyId = ref('');

/** 只读/不可用：设备管理接口一律要求主令牌 */
const rootOnlyBlocked = ref(false);
/** 刚签发/轮换出来的明文令牌。只能显示一次 */
const freshToken = ref<{ name: string; token: string; warning: string } | null>(null);
const savedAck = ref(false);

const showCreate = ref(false);
const newName = ref('');
/** 新令牌归属哪个成员。默认「家庭」（服务端 DEFAULT_USER_ID） */
const newUserId = ref('family');

/**
 * 邀请家人。
 *
 * 出码与展示全在 `InviteSheet` 里，这一页只留一个开关。
 *
 * 早先这里自己建一把令牌、自己编二维码 —— 两个后果：一是「邀请家人」与
 * 「签发新令牌」变成两个入口做同一件事；二是发出去的其实是**管理员自己那把
 * 凭据**，家人手机拿着一把和他一样的令牌，出了事没法只收掉那一台。
 */
const showInvite = ref(false);

onShow(() => {
  void load();
});

async function load(): Promise<void> {
  await startup.run(async (isCurrent) => {
    const client = session.authClient;
    if (!client) return;
    loadError.value = '';
    rootOnlyBlocked.value = false;
    try {
      const [t, d, u] = await Promise.all([
        client.listTokens(),
        client.listDevices().catch(() => ({ devices: [] })),
        client.listUsers().catch(() => ({ users: [] })),
      ]);
      if (!isCurrent()) return;
      tokens.value = t.tokens;
      meta.value = { count: t.count, active: t.active, max: t.max };
      devices.value = d.devices;
      members.value = u.users;
    } catch (e) {
      if (!isCurrent()) return;
      // 当前用设备令牌时保留原有权限指引，并读取可见设备。
      if (e instanceof NasError && (e.code === 'ROOT_ONLY' || e.status === 403)) {
        rootOnlyBlocked.value = true;
        try {
          const d = await client.listDevices();
          if (isCurrent()) devices.value = d.devices;
        } catch {
          if (isCurrent()) devices.value = [];
        }
        return;
      }
      loadError.value = e instanceof Error ? e.message : String(e);
    }
  });
}

// —— 列表派生 ——

const activeTokens = computed(() => tokens.value.filter((t) => !t.revoked));
const revokedTokens = computed(() => tokens.value.filter((t) => t.revoked));
const showRevoked = ref(false);

const usagePercent = computed(() => {
  const m = meta.value;
  if (!m || !m.max) return 0;
  return Math.min(100, Math.round((m.count / m.max) * 100));
});

function lastSeenText(t: DeviceToken): string {
  if (!t.lastSeenAt) return '从未使用过';
  return `${formatRelative(t.lastSeenAt)}用过${t.lastIp ? ` · ${t.lastIp}` : ''}`;
}

/** 当前这台设备用的令牌是哪把。靠前缀匹配，因为明文只在设置里存着 */
const currentTokenPrefix = computed(() => (settings.profile?.token ?? '').slice(0, 12));
function isCurrent(t: DeviceToken): boolean {
  const head = currentTokenPrefix.value;
  return Boolean(head) && t.tokenPrefix.startsWith(head.slice(0, 8));
}

/** 令牌所属成员名。找不到（成员已被删）就按「家庭」显示 */
function memberName(id: string): string {
  const m = members.value.find((x) => x.id === id);
  return m ? m.name : '家庭';
}

// —— 操作 ——

function openCreate(): void {
  newName.value = defaultDeviceName();
  newUserId.value = 'family';
  showCreate.value = true;
}

/** 用型号做默认名，用户多半不用改就能提交 */
function defaultDeviceName(): string {
  try {
    const info = uni.getSystemInfoSync() as { brand?: string; model?: string; platform?: string };
    const brand = info.brand ?? '';
    const model = info.model ?? '';
    const name = `${brand} ${model}`.trim();
    if (name) return name.slice(0, 60);
    return info.platform ?? '新设备';
  } catch {
    return '新设备';
  }
}

async function create(): Promise<void> {
  const client = session.authClient;
  const name = newName.value.trim();
  if (!client || !name) return;
  busyId.value = 'create';
  try {
    const r = await client.createToken(name, settings.isApp ? 'app' : 'web', { userId: newUserId.value });
    showCreate.value = false;
    freshToken.value = { name: r.name, token: r.token, warning: r.warning };
    savedAck.value = false;
    await load();
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
  } finally {
    busyId.value = '';
  }
}

async function rotate(t: DeviceToken): Promise<void> {
  const client = session.authClient;
  if (!client) return;
  busyId.value = t.id;
  try {
    const r = await client.rotateToken(t.id);
    freshToken.value = { name: r.name, token: r.token, warning: r.warning };
    savedAck.value = false;
    await load();
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
  } finally {
    busyId.value = '';
  }
}

function revoke(t: DeviceToken): void {
  const client = session.authClient;
  if (!client) return;
  uni.showModal({
    title: '吊销这把令牌',
    content:
      `「${t.name}」会立刻失效。这台设备下次同步会收到「令牌已吊销」，` +
      '需要你重新签发一把并填进它的设置里。记录会保留，随时可以解除吊销。',
    confirmText: '吊销',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void (async () => {
        busyId.value = t.id;
        try {
          await client.revokeToken(t.id);
          await load();
          uni.showToast({ title: '已吊销', icon: 'none' });
        } catch (e) {
          uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
        } finally {
          busyId.value = '';
        }
      })();
    },
  });
}

async function restore(t: DeviceToken): Promise<void> {
  const client = session.authClient;
  if (!client) return;
  busyId.value = t.id;
  try {
    await client.restoreToken(t.id);
    await load();
    uni.showToast({ title: '已解除吊销', icon: 'none' });
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
  } finally {
    busyId.value = '';
  }
}

function purge(t: DeviceToken): void {
  const client = session.authClient;
  if (!client) return;
  uni.showModal({
    title: '彻底删除记录',
    content:
      `「${t.name}」的记录会被永久抹掉，包括「它曾经连过、用了多少次」这些痕迹。` +
      '如果只是想让它失效，用「吊销」就够了。',
    confirmText: '永久删除',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void (async () => {
        busyId.value = t.id;
        try {
          await client.purgeToken(t.id);
          await load();
          uni.showToast({ title: '已删除', icon: 'none' });
        } catch (e) {
          uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
        } finally {
          busyId.value = '';
        }
      })();
    },
  });
}

async function rename(t: DeviceToken): Promise<void> {
  const client = session.authClient;
  if (!client) return;
  uni.showModal({
    title: '重命名',
    editable: true,
    placeholderText: t.name,
    success: (r) => {
      if (!r.confirm) return;
      const name = String(r.content ?? '').trim();
      if (!name || name === t.name) return;
      void (async () => {
        try {
          await client.renameToken(t.id, name);
          await load();
        } catch (e) {
          uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
        }
      })();
    },
  });
}

function copyToken(): void {
  const t = freshToken.value?.token;
  if (!t) return;
  uni.setClipboardData({
    data: t,
    success: () => uni.showToast({ title: '已复制到剪贴板', icon: 'none' }),
  });
}

/** 关掉明文弹层。必须点过「我已保存」，否则一旦关了就只能重新签发 */
function closeFresh(): void {
  if (!savedAck.value) return;
  freshToken.value = null;
  savedAck.value = false;
}

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function openMembers(): void {
  uni.navigateTo({ url: '/pages/members/index' });
}

// —— 邀请家人 ——
// 出码一律走 `InviteSheet`（一次性邀请码，家人扫码时才换取属于他那台设备的令牌）。
// 这一页不再自己建长期令牌：那等于把「邀请」和「签发凭据」混成同一个动作。

function openInvite(): void {
  showInvite.value = true;
}

function closeInvite(): void {
  showInvite.value = false;
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        back
        title="设备与令牌"
        :subtitle="meta ? `${meta.active} 把在用 / 上限 ${meta.max}` : '—'"
        action="⟳"
        action-label="刷新"
        @action="load"
      />

      <view v-if="startupWaiting" class="card startup-state">
        <view class="note" style="margin: 0">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取…' }}</view>
      </view>
      <EmptyState
        v-else-if="!connection.client"
        icon="☁"
        title="还没有连上 NAS"
        desc="设备与令牌都记在 NAS 上，连上之后才能管理。"
        action-text="去连接"
        @action="openConnect"
      />

      <template v-else>
        <view v-if="loadError" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">读不到令牌列表</view>
            <view class="d">{{ loadError }}</view>
          </view>
        </view>

        <!-- 设备令牌需要主令牌才能管理。这不是缺陷，是刻意的权限边界，
             但用户看到 403 时必须有能照着做的一步 -->
        <view v-if="rootOnlyBlocked" class="banner warn">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">当前用的是设备令牌</view>
            <view class="d">
              签发和吊销令牌需要主令牌——否则任何一台手机丢了，都能顺手把别的设备踢出去。
              在 NAS 上执行 <text class="mono">node src/cli.js token</text> 可以查看主令牌。
            </view>
          </view>
        </view>

        <!-- ① 成员（多用户：数据归谁） -->
        <template v-if="!rootOnlyBlocked">
          <view class="sect">
            家庭成员
            <text class="more" @tap="openMembers">{{ members.length }} 位 · 管理 →</text>
          </view>
          <view class="note" style="margin-top: 6px">
            数据按成员隔离，不同成员各看各的。给家人开独立空间：先去「管理」添加成员，
            再在下方签发令牌时绑到这位成员名下。
          </view>

          <view class="sect">
            设备令牌
            <view class="sect-actions">
              <text class="more" @tap="openInvite">邀请家人</text>
              <text class="more" @tap="openCreate">签发新令牌</text>
            </view>
          </view>

          <view v-if="meta" class="card pad tight">
            <view class="caprow">
              <text class="capl">{{ meta.count }} / {{ meta.max }} 把</text>
              <text class="capn">{{ activeTokens.length }} 把在用</text>
            </view>
            <view class="prog" :class="usagePercent >= 90 ? 'bad' : usagePercent >= 70 ? 'warn' : ''">
              <view class="bar" :style="{ width: `${usagePercent}%` }" />
            </view>
          </view>

          <view v-if="activeTokens.length" class="rows" style="margin-top: 12px">
            <view v-for="t in activeTokens" :key="t.id" class="row">
              <view class="main">
                <view class="n">
                  {{ t.name }}
                  <text v-if="isCurrent(t)" class="badge g">本机</text>
                </view>
                <view class="m">
                  <text class="mono">{{ t.tokenPrefix }}…</text> ·
                  归「{{ memberName(t.userId) }}」 · {{ lastSeenText(t) }} · 用过 {{ formatCount(t.useCount) }} 次
                </view>
              </view>
              <view class="tacts">
                <text class="tact" @tap="rename(t)">改名</text>
                <text class="tact" @tap="busyId === t.id ? undefined : rotate(t)">轮换</text>
                <text class="tact danger" @tap="revoke(t)">吊销</text>
              </view>
            </view>
          </view>
          <view v-else class="note">
            还没有签发过设备令牌。当前用的是主令牌——它写在 NAS 的配置文件里，
            没法单独吊销。建议给每台手机签一把，手机丢了只吊销那一把。
          </view>

          <!-- 已吊销：默认收起。它存在的意义是「查得到」，不是「天天看」 -->
          <template v-if="revokedTokens.length">
            <view class="sect">
              已吊销
              <text class="more" @tap="showRevoked = !showRevoked">
                {{ showRevoked ? '收起' : `${revokedTokens.length} 把` }}
              </text>
            </view>
            <template v-if="showRevoked">
              <view class="rows">
                <view v-for="t in revokedTokens" :key="t.id" class="row off">
                  <view class="main">
                    <view class="n">{{ t.name }}</view>
                    <view class="m">
                      <text class="mono">{{ t.tokenPrefix }}…</text> ·
                      {{ t.revokedAt ? `${formatRelative(t.revokedAt)}吊销` : '已吊销' }}
                    </view>
                  </view>
                  <view class="tacts">
                    <text class="tact" @tap="restore(t)">解除</text>
                    <text class="tact danger" @tap="purge(t)">删除</text>
                  </view>
                </view>
              </view>
              <view class="note" style="margin-top: 10px">
                吊销是软操作：记录留着，所以「有哪台设备曾经连过」这件事查得到。
                解除吊销后原令牌<text class="hl">立刻又能用</text>——前提是它没被轮换过。
              </view>
            </template>
          </template>
        </template>

        <!-- ② 设备 -->
        <view class="sect">用过的设备</view>
        <view v-if="devices.length" class="rows">
          <view v-for="d in devices" :key="d.id" class="row">
            <view class="main">
              <view class="n">{{ d.name }}</view>
              <view class="m">
                <text class="mono">{{ d.id }}</text>
                <template v-if="d.platform"> · {{ d.platform }}</template>
              </view>
            </view>
            <text class="seen">{{ d.lastSeenAt ? formatRelative(d.lastSeenAt) : '—' }}</text>
          </view>
        </view>
        <view v-else class="note">
          还没有设备上传过文件。每台手机第一次上传时由客户端自己登记，
          不需要在这里预先添加。
        </view>

        <view class="note" style="margin-top: 18px">
          令牌的明文<text class="hl">只在签发那一刻出现一次</text>，服务端只保存它的哈希。
          这不是洁癖：本项目的备份方式就是把 NAS 上的 data 目录整个拷走，
          明文入库等于备份介质一旦泄露，所有设备凭据一起泄露。
        </view>
      </template>
    </view>

    <!-- 签发对话框 -->
    <view v-if="showCreate" class="mask" @tap="showCreate = false">
      <view class="sheet" @tap.stop>
        <view class="sheet-title">签发新令牌</view>
        <view class="note" style="margin-top: 0">
          给这台设备起个名字。将来在列表里要能一眼认出「哪把是旧手机」——
          手机丢了要吊销的就是它。
        </view>
        <view class="field">
          <text class="label">设备名</text>
          <input v-model="newName" placeholder="例如：我的手机" maxlength="60" />
        </view>
        <view class="field">
          <text class="label">归属成员</text>
          <view class="chips">
            <view
              v-for="m in members"
              :key="m.id"
              class="chip"
              :class="{ on: newUserId === m.id }"
              @tap="newUserId = m.id"
            >
              {{ m.name }}
            </view>
          </view>
        </view>
        <view class="note" style="margin-top: 10px">
          绑到谁，这台设备上传的数据就归谁的独立空间。默认「家庭」是全家共享。
        </view>
        <view class="btnrow" style="margin-top: 14px">
          <view class="btn ghost" @tap="showCreate = false">取消</view>
          <view
            class="btn"
            :class="{ disabled: !newName.trim() || busyId === 'create' }"
            @tap="create"
          >
            {{ busyId === 'create' ? '签发中…' : '签发' }}
          </view>
        </view>
      </view>
    </view>

    <!-- 明文令牌。不能点背景关闭——用户没存下来就只能重新签发 -->
    <view v-if="freshToken" class="mask">
      <view class="sheet" @tap.stop>
        <view class="sheet-title">这是「{{ freshToken.name }}」的令牌</view>
        <view class="tokbox" @tap="copyToken">
          <text class="tok">{{ freshToken.token }}</text>
        </view>
        <view class="note">
          {{ freshToken.warning }} 点上面的框可以复制。
        </view>
        <view class="chk" :class="{ on: savedAck }" @tap="savedAck = !savedAck">
          <text class="tick">{{ savedAck ? '✓' : '' }}</text>
          <text>我已经把它保存到这台设备的设置里了</text>
        </view>
        <view class="btnrow" style="margin-top: 12px">
          <view class="btn ghost" @tap="copyToken">复制</view>
          <view class="btn" :class="{ disabled: !savedAck }" @tap="closeFresh">
            {{ savedAck ? '完成' : '请先确认已保存' }}
          </view>
        </view>
      </view>
    </view>

    <InviteSheet :visible="showInvite" @close="closeInvite" />
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.card.pad.tight {
  padding: 12px 14px;
}
.caprow {
  display: flex;
  align-items: baseline;
  margin-bottom: 8px;
}
.capl {
  font-size: 13px;
  color: var(--sub);
  font-variant-numeric: tabular-nums;
}
.capn {
  margin-left: auto;
  font-size: 12px;
  color: var(--muted);
}
.prog.warn .bar {
  background: var(--warn);
}
.prog.bad .bar {
  background: var(--danger);
}

.tacts {
  display: flex;
  align-items: center;
  gap: 14px;
  flex: none;
}
.tact {
  font-size: 12.5px;
  color: var(--primary);
  padding: 4px 0;
}
.tact.danger {
  color: var(--danger);
}
.seen {
  flex: none;
  font-size: 12px;
  color: var(--muted);
}
.row .n .badge {
  margin-left: 6px;
}

.sect-actions {
  display: flex;
  gap: 16px;
  flex: none;
}

.note.err {
  color: var(--danger);
}

/* —— 弹层 —— */
.mask {
  position: fixed;
  inset: 0;
  background: rgba(16, 24, 40, 0.32);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  z-index: 60;
}
.sheet {
  width: 100%;
  max-width: 420px;
  background: var(--glass-hi);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  border: 1px solid var(--glass-brd);
  border-radius: var(--r-xl);
  box-shadow: var(--sh-2);
  padding: 20px;
}
.sheet-title {
  font-size: 16px;
  font-weight: 500;
  margin-bottom: 10px;
}
.tokbox {
  margin: 12px 0;
  padding: 14px;
  border-radius: var(--r-md);
  background: var(--primary-soft);
  border: 1px solid var(--primary-line);
}
.tok {
  display: block;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.7;
  color: var(--primary-dark);
  word-break: break-all;
  user-select: all;
}
.chk {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: var(--r-md);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
  font-size: 12.5px;
  color: var(--sub);
}
.chk .tick {
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: var(--r-pill);
  border: 1px solid var(--glass-brd);
  background: #fff;
  text-align: center;
  line-height: 18px;
  font-size: 12px;
  color: #fff;
}
.chk.on .tick {
  background: var(--primary);
  border-color: var(--primary);
}
</style>
