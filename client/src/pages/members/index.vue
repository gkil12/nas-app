<script setup lang="ts">
import { ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import InviteSheet from '../../components/InviteSheet.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { NasError } from '../../api/errors';
import type { NasUser } from '../../api/types';

/**
 * 家庭成员管理（多用户）。
 *
 * 服务端把「成员」和「设备令牌」分开：成员决定「数据归谁」，
 * 令牌决定「谁能进」。一把令牌绑一个成员，于是不同家人各看各的、
 * 互不可见，而主令牌（家庭管理员）看全量。
 *
 * 这里只做成员的增删改；把令牌归到某个成员在「设备与令牌」页的
 * 签发/改名里做（那把令牌绑给谁，就是谁的独立空间）。
 *
 * 内置「家庭」成员是升级迁移锚点：升级前的所有数据与旧令牌都归它，
 * 删了等于丢历史，所以服务端禁止删除/改名，这里也置灰。
 */
const connection = useConnectionStore();
const session = useSessionStore();

const users = ref<NasUser[]>([]);
const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;
const loadError = ref('');
const busyId = ref('');

/** 只读/不可用：成员管理接口一律要求主令牌 */
const rootOnlyBlocked = ref(false);

const showCreate = ref(false);
const newName = ref('');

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
      const r = await client.listUsers();
      if (isCurrent()) users.value = r.users;
    } catch (e) {
      if (!isCurrent()) return;
      if (e instanceof NasError && (e.code === 'ROOT_ONLY' || e.status === 403)) {
        rootOnlyBlocked.value = true;
        return;
      }
      loadError.value = e instanceof Error ? e.message : String(e);
    }
  });
}

function openCreate(): void {
  newName.value = '';
  showCreate.value = true;
}

async function create(): Promise<void> {
  const client = session.authClient;
  const name = newName.value.trim();
  if (!client || !name) return;
  busyId.value = 'create';
  try {
    await client.createUser(name);
    showCreate.value = false;
    await load();
    uni.showToast({ title: '已添加', icon: 'none' });
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
  } finally {
    busyId.value = '';
  }
}

function rename(u: NasUser): void {
  const client = session.authClient;
  if (!client || u.builtin) return;
  uni.showModal({
    title: '重命名成员',
    editable: true,
    placeholderText: u.name,
    success: (r) => {
      if (!r.confirm) return;
      const name = String(r.content ?? '').trim();
      if (!name || name === u.name) return;
      void (async () => {
        try {
          await client.renameUser(u.id, name);
          await load();
        } catch (e) {
          uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2800 });
        }
      })();
    },
  });
}

function remove(u: NasUser): void {
  const client = session.authClient;
  if (!client || u.builtin) return;
  uni.showModal({
    title: '删除成员',
    content:
      `「${u.name}」会被删除。他名下的文件不会再显示（仍占 NAS 空间，只是看不到了）。` +
      '如果只是想让某台设备停用，去「设备与令牌」移除那台设备更合适。',
    confirmText: '删除',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void (async () => {
        busyId.value = u.id;
        try {
          await client.deleteUser(u.id);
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

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

/**
 * 给这位成员出邀请码。
 *
 * 「邀请」挂在成员行上而不是放在页头做成一个泛化的「邀请家人」：
 * 邀请的对象**就是某一位成员**（码绑定了他的存储文件夹归属），
 * 让管理员先点邀请再选人，等于多问一遍他已经点过的那件事。
 */
const inviteFor = ref<NasUser | null>(null);

function openInvite(u: NasUser): void {
  inviteFor.value = u;
}

function closeInvite(): void {
  inviteFor.value = null;
}

/**
 * 这位成员能写在 NAS 的哪儿（方案 3.6）。
 *
 * 单独一页而不是在这一页内联编辑：分配要处理「多目录、嵌套冲突、
 * 目录还没建出来」三件事，塞进一个连名字和删除挤在一行的列表里，
 * 管理员只会填错。列表这一行只负责把他带过去。
 */
function openDirs(u: NasUser): void {
  uni.navigateTo({
    url: `/pages/dirs/index?id=${encodeURIComponent(u.id)}&name=${encodeURIComponent(u.name)}`,
  });
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        back
        title="家庭成员"
        :subtitle="users.length ? `${users.length} 位成员` : '—'"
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
        desc="成员记在 NAS 上，连上之后才能管理。"
        action-text="去连接"
        @action="openConnect"
      />

      <template v-else>
        <view v-if="loadError" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">读不到成员列表</view>
            <view class="d">{{ loadError }}</view>
          </view>
        </view>

        <view v-if="rootOnlyBlocked" class="banner warn">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">当前用的是家人账号</view>
            <view class="d">
              管理成员需要用管理员账号连接——否则任何一台手机都能给自己开独立空间、或删掉别人的成员。
              请换管理员账号连接后再操作。
            </view>
          </view>
        </view>

        <template v-if="!rootOnlyBlocked">
          <view class="sect">
            成员
            <text class="more" @tap="openCreate">添加成员</text>
          </view>

          <view v-if="users.length" class="rows">
            <view v-for="u in users" :key="u.id" class="row" :class="{ off: u.builtin }">
              <view class="main">
                <view class="n">
                  {{ u.name }}
                  <text v-if="u.builtin" class="badge">不可删</text>
                </view>
                <view class="m">
                  <template v-if="u.builtin">全家共享的空间</template>
                  <template v-else>独立空间</template>
                </view>
              </view>
              <view class="tacts">
                <text class="tact" @tap="openDirs(u)">存储位置</text>
                <text class="tact" @tap="openInvite(u)">邀请</text>
                <template v-if="!u.builtin">
                  <text class="tact" @tap="rename(u)">改名</text>
                  <text class="tact danger" @tap="busyId === u.id ? undefined : remove(u)">
                    {{ busyId === u.id ? '删除中…' : '删除' }}
                  </text>
                </template>
              </view>
            </view>
          </view>
          <view v-else class="note">
            还没有添加过成员。默认只有「家庭」一位——全家共享一个空间。想给某个家人单独的空间，
            点右上角「添加成员」。
          </view>

          <view class="note" style="margin-top: 14px">
            不同成员各看各的、互不可见，管理员能看到全部。「家庭」是默认空间，不可删除。
            给家人开独立空间：在这里「添加成员」，再到「设备与令牌」把他的设备关联到这个成员。
            最后用每行的<text class="hl">存储位置</text>决定他能写在 NAS 的哪个文件夹 ——
            没分配，他就什么都传不上来（这是刻意的，不是故障）。
          </view>
        </template>
      </template>
    </view>

    <!-- 添加成员对话框 -->
    <view v-if="showCreate" class="mask" @tap="showCreate = false">
      <view class="sheet" @tap.stop>
        <view class="sheet-title">添加成员</view>
        <view class="note" style="margin-top: 0">
          给这个成员起个名字（比如「孩子」「老婆」）。之后去「设备与令牌」把他的设备
          关联到这个成员，他上传的数据就归到独立空间了。
        </view>
        <view class="field">
          <text class="label">成员名</text>
          <input v-model="newName" placeholder="例如：孩子" maxlength="60" />
        </view>
        <view class="btnrow" style="margin-top: 14px">
          <view class="btn ghost" @tap="showCreate = false">取消</view>
          <view
            class="btn"
            :class="{ disabled: !newName.trim() || busyId === 'create' }"
            @tap="create"
          >
            {{ busyId === 'create' ? '添加中…' : '添加' }}
          </view>
        </view>
      </view>
    </view>
    <InviteSheet
      :visible="Boolean(inviteFor)"
      :user-id="inviteFor?.id"
      :member-name="inviteFor?.name"
      @close="closeInvite"
    />
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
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
.row .n .badge {
  margin-left: 6px;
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
</style>
