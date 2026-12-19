<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import qrcode from 'qrcode-generator';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';
import { encodeInvitePayload, groupInviteCode } from '../shared/pairing';
import { NasError } from '../api/errors';
import type { InviteCreateResponse, InviteRow, NasUser } from '../api/types';

/**
 * 邀请家人的弹层。
 *
 * 这是「一次性邀请码」唯一的出码口 —— 二维码里放的是**一张会过期的票**，
 * 不是任何一把长期令牌。家人扫码时用这张票去换一把属于他自己设备的令牌，
 * 所以管理员事后可以只收掉那一台，而不必换掉全家人的凭据。
 *
 * 三个刻意的设计：
 *
 * ① **两种入口共用一个组件**：`members` 页是「给这位成员出码」（传 `userId`），
 *    `devices` 页是「先选人再出码」（不传，组件内部拉成员列表）。
 *    出码逻辑只写一份 —— 分散写两处，迟早出现一边支持过期时间、另一边不支持。
 *
 * ② **手抄码与二维码同时给**。二维码在某些场合就是扫不了（屏幕反光、摄像头脏、
 *    家人手机没装扫码工具），这时一串 16 位的码是唯一出路。所以它必须
 *    够大、能一键复制，并且一眼能看出「还剩几分钟」。
 *
 * ③ **倒计时用服务端给的 `remainMs` 本地递减**，不轮询。手机时钟不准时，
 *    拿 `expiresAt` 减本机时间会显示成负数或永远用不完。
 */
const props = defineProps<{
  visible: boolean;
  /** 指定成员时直接给 TA 出码（members 页用） */
  userId?: string;
  memberName?: string;
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const connection = useConnectionStore();
const session = useSessionStore();

const members = ref<NasUser[]>([]);
const picked = ref('');
const made = ref<InviteCreateResponse | null>(null);
const qr = ref('');
const invitation = ref('');
const busy = ref(false);
const error = ref('');
const copied = ref(false);
/** 剩余毫秒。初值取服务端的 ttlMs，之后本地每秒减 —— 不往服务端打轮询 */
const remain = ref(0);
const rows = ref<InviteRow[]>([]);

let timer: ReturnType<typeof setInterval> | null = null;

const pickedName = computed(() => {
  if (props.userId) return props.memberName ?? '';
  return members.value.find((m) => m.id === picked.value)?.name ?? '';
});

const remainLabel = computed(() => {
  const s = Math.max(0, Math.round(remain.value / 1000));
  if (s <= 0) return '已过期';
  if (s < 60) return `还剩 ${s} 秒`;
  const m = Math.floor(s / 60);
  return m >= 60 ? `还剩 ${Math.floor(m / 60)} 小时 ${m % 60} 分钟` : `还剩 ${m} 分钟`;
});

function stopTick(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function startTick(): void {
  stopTick();
  timer = setInterval(() => {
    remain.value = Math.max(0, remain.value - 1000);
    if (remain.value <= 0) {
      stopTick();
      // 码刚过期：把二维码撤掉，免得用户继续拿一张废票给人扫
      made.value = null;
      qr.value = '';
      error.value = '这次生成的邀请码已经过期了，重新生成一把。';
      void loadRows();
    }
  }, 1000);
}

function makeQr(text: string): string {
  const qrObj = qrcode(0, 'M');
  qrObj.addData(text);
  qrObj.make();
  return qrObj.createDataURL(6, 2);
}

function errText(e: unknown): string {
  if (e instanceof NasError) return e.hint ? `${e.message}（${e.hint}）` : e.message;
  return e instanceof Error ? e.message : String(e);
}

async function loadMembers(): Promise<void> {
  const c = session.authClient;
  if (!c || props.userId) return;
  try {
    const r = await c.listUsers();
    members.value = r.users ?? [];
    if (!picked.value && members.value.length) picked.value = members.value[0].id;
  } catch {
    members.value = [];
  }
}

/**
 * 进行中的邀请。
 *
 * 只有管理员能看（副模式调这个接口是 403），所以先判 `session.isAdmin` ——
 * 不是为了权限（服务端已经拦了），而是为了不让副模式在控制台里留一堆 403。
 */
async function loadRows(): Promise<void> {
  const c = session.authClient;
  if (!c || !session.isAdmin) {
    rows.value = [];
    return;
  }
  try {
    const r = await c.listInvites();
    rows.value = r.invites.filter((x) => x.status === 'active').slice(0, 4);
  } catch {
    rows.value = [];
  }
}

async function generate(): Promise<void> {
  if (busy.value) return;
  const c = session.authClient;
  if (!c) {
    error.value = '还没连上 NAS，先连接再邀请。';
    return;
  }
  const uid = props.userId ?? picked.value;
  if (!uid) {
    error.value = '先选一位成员，再生成邀请码。';
    return;
  }
  const addresses = connection.inviteAddresses();
  if (!addresses) {
    error.value = '当前没有可用的连接地址，先连一次再来邀请。';
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const r = await c.createInvite(uid, { scope: 'full' });
    made.value = r;
    invitation.value = encodeInvitePayload({ ...addresses, code: r.rawCode, member: r.memberName });
    copied.value = false;
    remain.value = r.ttlMs;
    startTick();
    qr.value = '';
    qr.value = makeQr(invitation.value);
    await loadRows();
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function revoke(row: InviteRow): Promise<void> {
  const c = session.authClient;
  if (!c) return;
  try {
    await c.revokeInvite(row.id);
    uni.showToast({ title: '这把邀请码已作废', icon: 'none' });
    // 如果作废的正好是当前展示的那把，把二维码一起收掉
    if (made.value && row.id === made.value.id) {
      made.value = null;
      qr.value = '';
      stopTick();
    }
    await loadRows();
  } catch (e) {
    uni.showToast({ title: errText(e), icon: 'none', duration: 2600 });
  }
}

function copyCode(): void {
  if (!made.value || !invitation.value) return;
  uni.setClipboardData({
    data: invitation.value,
    success: () => {
      copied.value = true;
      setTimeout(() => (copied.value = false), 1800);
    },
  });
}

function close(): void {
  stopTick();
  made.value = null;
  qr.value = '';
  error.value = '';
  emit('close');
}

watch(
  () => props.visible,
  (v) => {
    if (!v) {
      stopTick();
      return;
    }
    made.value = null;
    qr.value = '';
    error.value = '';
    remain.value = 0;
    if (!props.userId) void loadMembers();
    void loadRows();
  },
);

onUnmounted(stopTick);
</script>

<template>
  <view v-if="visible" class="mask" @tap="close">
    <view class="sheet" @tap.stop>
      <view class="sheet-title">
        邀请{{ pickedName ? `「${pickedName}」` : '家人' }}加入
      </view>

      <!-- 没指定成员时先选人。devices 页走这条 -->
      <template v-if="!userId && members.length">
        <view class="picker">
          <text
            v-for="m in members"
            :key="m.id"
            class="chip"
            :class="{ on: picked === m.id }"
            @tap="picked = m.id"
          >
            {{ m.name }}
          </text>
        </view>
      </template>

      <view v-if="busy" class="note">正在生成邀请码…</view>

      <!-- 出了码 -->
      <template v-else-if="made">
        <view v-if="qr" class="qrwrap">
          <image class="qrimg" :src="qr" mode="aspectFit" />
        </view>

        <view class="codebox" @tap="copyCode">
          <text class="code">{{ groupInviteCode(made.rawCode) }}</text>
          <text class="copytag">{{ copied ? '已复制' : '复制邀请' }}</text>
        </view>

        <view class="rowline">
          <text class="remain" :class="{ soon: remain < 120000 }">{{ remainLabel }}</text>
          <text class="regen" @tap="generate">重新生成</text>
        </view>

        <view class="note">
          家人可扫码或在连接页粘贴完整邀请。邀请包含你已配置的内网和公网地址，加入后会自动选线。
          <text class="blk">这个码<text class="hl">只能用一次</text>，过期自动失效。</text>
          <text class="blk">请只把邀请发给这位家人。</text>
        </view>
      </template>

      <!-- 还没出码 -->
      <template v-else>
        <view class="note">
          生成一串一次性的邀请码，家人扫码后会自动连上你这台 NAS，
          并且只能写进被分配给他的存储文件夹。
        </view>
        <view class="note">
          码只显示在你这台手机上，<text class="hl">别发到群里</text>；
          用掉或过期之后它就失效了。
        </view>
      </template>

      <view v-if="error" class="note err">{{ error }}</view>

      <!-- 进行中的邀请：管理员才能看 -->
      <template v-if="session.isAdmin && rows.length">
        <view class="subhead">还没用掉的邀请</view>
        <view v-for="r in rows" :key="r.id" class="invrow">
          <view class="invmain">
            <text class="invname">{{ r.memberName ?? '（成员已删除）' }}</text>
            <text class="invmeta">{{ r.codePrefix }}···· · {{ Math.round(r.remainMs / 60000) }} 分钟后过期</text>
          </view>
          <text class="tact danger" @tap="revoke(r)">作废</text>
        </view>
      </template>

      <view class="btnrow" style="margin-top: 14px">
        <view class="btn ghost" @tap="close">完成</view>
        <view v-if="!made" class="btn" :class="{ disabled: busy }" @tap="generate">
          {{ busy ? '生成中…' : '生成邀请码' }}
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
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
  max-height: 86vh;
  overflow-y: auto;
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
.picker {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.chip {
  padding: 6px 14px;
  border-radius: var(--r-pill);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
  font-size: 13px;
  color: var(--sub);
}
.chip.on {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.qrwrap {
  display: flex;
  justify-content: center;
  padding: 10px 0 6px;
}
.qrimg {
  width: 232px;
  height: 232px;
  border-radius: var(--r-md);
  background: #ffffff;
}
/*
 * 手抄码。字号刻意放大到 18px + 等宽字体 + 字间距：
 * 它的使用场景是「二维码扫不了，家人照着另一位念」，小字号会直接毁掉这件事。
 */
.codebox {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  margin: 8px 0 4px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
}
.code {
  font-family: var(--mono);
  font-size: 18px;
  letter-spacing: 1.5px;
  font-weight: 500;
}
.copytag {
  font-size: 11px;
  color: var(--primary);
}
.rowline {
  display: flex;
  align-items: center;
  margin: 6px 2px 0;
}
.remain {
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.remain.soon {
  color: var(--warn);
}
.regen {
  margin-left: auto;
  font-size: 12px;
  color: var(--primary);
}
.note {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.7;
  margin-top: 8px;
}
.note .blk {
  display: block;
}
.note.err {
  color: var(--danger);
}
.subhead {
  font-size: 12px;
  color: var(--sub);
  margin: 14px 2px 6px;
}
.invrow {
  display: flex;
  align-items: center;
  padding: 9px 2px;
  border-top: 1px solid var(--hair);
}
.invmain {
  flex: 1;
  min-width: 0;
}
.invname {
  font-size: 13.5px;
  display: block;
}
.invmeta {
  font-size: 11.5px;
  color: var(--muted);
  font-family: var(--mono);
  display: block;
  margin-top: 2px;
}
.tact {
  font-size: 12.5px;
  color: var(--primary);
  padding: 4px 0;
  flex: none;
}
.tact.danger {
  color: var(--danger);
}
</style>
