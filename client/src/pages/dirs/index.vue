<script setup lang="ts">
import { computed, ref } from 'vue';
import { onLoad, onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import {
  conflictsWithin,
  dirLabel,
  normalizeRelDirInput,
  relOverlaps,
  type DirEntry,
} from '../../shared/familyConfig';

/**
 * 某成员的「存储文件夹」分配（方案 3.6 / 3.6.1）。
 *
 * 这一页只做一件事：决定**这位家人能写在 NAS 的哪个位置**。
 * 它是整个数据隔离的入口，所以界面上有三条不能含糊的话：
 *
 *   ① **创建权在管理员**。副模式不产生任何目录。所以这里的按钮是
 *      「创建并分配」——`fs/mkdir` 建目录 + `PUT /users/:id/dirs` 记分配，一次点完。
 *      只建不分配、或只分配不建，都会变成「配了却传不上去」的错觉。
 *   ② **配好不等于建好**。目录不存在时如实写「还没有建好」，并把按钮亮出来，
 *      而不是标红说「错误」—— 那是一个**待办**，不是**故障**。
 *   ③ **默认是第一个**。家人的照片会落到列表第一项里；想换就把它移到最前。
 *
 * 不在这一页做「浏览 NAS 挑目录」的完整目录树：那会把一件「起个名字」的事
 * 变成「理解目录结构」。根下已有的目录用一行候选列出来，点一下即可。
 */

const connection = useConnectionStore();
const session = useSessionStore();

const userId = ref('');
const userName = ref('');

/** 本地草稿（相对目录，有序，第一个是默认） */
const draft = ref<string[]>([]);
/** 服务端当前的样子。用来显示 exists 状态与「有没有改动」 */
const saved = ref<DirEntry[]>([]);

const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;
const busy = ref(false);
const error = ref('');
const notice = ref('');

const newDir = ref('');
const showAdd = ref(false);
/** 根下已有的目录，供「挑一个」用 */
const candidates = ref<string[]>([]);

const client = computed(() => session.adminClient ?? connection.client);
const rootVirtual = computed(() => session.rootVirtual || connection.roots[0] || '');

/** 草稿里每一项的 exists 状态：在服务端那份里找得到就沿用它的结论 */
const rows = computed(() =>
  draft.value.map((rel, i) => {
    const hit = saved.value.find((d) => d.dir === rel);
    return {
      rel,
      index: i,
      label: dirLabel(rel),
      isDefault: i === 0,
      /** null = 这一项还没保存过，状态未知 */
      exists: hit ? hit.exists : null,
      isRoot: rel === '',
    };
  }),
);

const conflicts = computed(() => conflictsWithin(draft.value));

const dirty = computed(
  () => draft.value.join('\u0000') !== saved.value.map((d) => d.dir).join('\u0000'),
);

/** 还没建出来的那些。副模式上传会撞 409，所以这里要主动说出来 */
const notCreated = computed(() => rows.value.filter((r) => r.exists === false || r.exists === null));

onLoad((q) => {
  userId.value = String(q?.id ?? '');
  userName.value = String(q?.name ?? '这位成员');
});

onShow(() => {
  void load();
});

async function load(): Promise<void> {
  await startup.run(async (isCurrent) => {
    const c = client.value;
    if (!c || !userId.value) return;
    error.value = '';
    const dirs = await session.loadMemberDirs(userId.value);
    if (!isCurrent()) return;
    if (dirs === null) {
      error.value = session.error || '读不到分配情况';
      return;
    }
    saved.value = dirs;
    draft.value = dirs.map((d) => d.dir);
    await loadCandidates(isCurrent);
  });
}

/**
 * 根下已有的目录。只为「挑一个」服务，拉不到就不显示这一块 ——
 * 输入框照样能用手打，不该因为一个便利功能失败而挡住主流程。
 */
async function loadCandidates(isCurrent: () => boolean): Promise<void> {
  const c = client.value;
  const root = rootVirtual.value;
  if (!c || !root || !isCurrent()) return;
  try {
    const r = await c.listDir(root);
    if (!isCurrent()) return;
    candidates.value = r.entries
      // 只列**可写**的目录：列出一个不可写的，管理员点了、建了、家人传不上去，
      // 报错还会是「权限」—— 而问题其实在更早一步就注定了
      .filter((e) => e.type === 'dir' && e.writable)
      .map((e) => e.name)
      .filter((name) => name && name !== '.' && name !== '..')
      .slice(0, 40);
  } catch {
    if (isCurrent()) candidates.value = [];
  }
}

function openAdd(prefill = ''): void {
  newDir.value = prefill;
  notice.value = '';
  showAdd.value = true;
}

function doAdd(): void {
  const n = normalizeRelDirInput(newDir.value);
  if (!n.ok) {
    notice.value = n.reason;
    return;
  }
  // 空相对目录 = 根目录本身。只对内置「家庭」成员合法（服务端也会拦），
  // 这里提前说清楚，免得管理员配完才发现被拒。
  if (n.rel === '') {
    notice.value = '不能再分配一次根目录本身。要给它单独的位置，请填一个目录名，比如「孩子」。';
    return;
  }
  if (draft.value.includes(n.rel)) {
    notice.value = '这个文件夹已经分配过了';
    return;
  }
  if (!withinRoot(n.rel)) {
    notice.value = '这个位置不在 NAS 的家庭根目录里';
    return;
  }
  const clash = draft.value.find((d) => relOverlaps(d, n.rel));
  if (clash) {
    notice.value = `「${dirLabel(clash)}」和「${dirLabel(n.rel)}」互相嵌套，分给同一个人会让隔离出现重叠`;
    return;
  }
  draft.value = [...draft.value, n.rel];
  showAdd.value = false;
  newDir.value = '';
  notice.value = '';
}

/**
 * 只做「不能是绝对路径 / 不能带 ..」之外的形态判断。
 * 真正「在不在唯一根内」由服务端说了算（客户端根本不知道磁盘长什么样），
 * 这里只挡掉肉眼可见的错，不假装自己是权威。
 */
function withinRoot(rel: string): boolean {
  return !rel.startsWith('/') && !rel.split('/').includes('..');
}

function removeAt(i: number): void {
  draft.value = draft.value.filter((_, idx) => idx !== i);
}

function makeDefault(i: number): void {
  if (i === 0) return;
  const next = [...draft.value];
  const [item] = next.splice(i, 1);
  draft.value = [item, ...next];
}

function revert(): void {
  draft.value = saved.value.map((d) => d.dir);
  notice.value = '';
}

/** 只改白名单，不碰磁盘。家人下次上传就会按新的范围走 */
async function saveOnly(): Promise<void> {
  busy.value = true;
  notice.value = '';
  try {
    const dirs = await session.saveMemberDirs(userId.value, draft.value);
    if (dirs === null) {
      notice.value = session.error || '保存失败';
      return;
    }
    saved.value = dirs;
    draft.value = dirs.map((d) => d.dir);
    uni.showToast({ title: '已保存', icon: 'none' });
  } finally {
    busy.value = false;
  }
}

/**
 * 「创建并分配」：先逐段建好目录，再写分配。
 *
 * 顺序先建后分配，是因为反过来最差的中间态是「已分配但目录不存在」——
 * 家人那边立刻就会看到「存放位置没准备好」，而管理员以为自己已经配完。
 * 先建后分配最差只是 NAS 上多一个空文件夹，重试一次就补上。
 */
async function createAndAssign(): Promise<void> {
  if (conflicts.value.length) {
    notice.value = '有几项互相嵌套，先改好再创建';
    return;
  }
  busy.value = true;
  notice.value = '';
  try {
    const r = await session.createAndAssign(userId.value, draft.value);
    if (r.failed.length) {
      notice.value = r.failed.map((f) => `${f.dir}：${f.reason}`).join('；');
    }
    const dirs = await session.loadMemberDirs(userId.value);
    if (dirs) {
      saved.value = dirs;
      draft.value = dirs.map((d) => d.dir);
    }
    if (!r.failed.length) {
      uni.showToast({ title: r.created.length ? `已建好 ${r.created.length} 个目录` : '已分配', icon: 'none' });
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        back
        :title="`${userName}的存储位置`"
        :subtitle="rootVirtual || '—'"
        action="⟳"
        action-label="重新读取"
        @action="load"
      />

      <view v-if="startupWaiting" class="card startup-state">
        <view class="note" style="margin: 0">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取…' }}</view>
      </view>
      <view v-else-if="!client" class="banner warn">
        <text class="ico">!</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">需要管理员身份</view>
          <view class="d">分配存储位置只有管理员能做。请先用管理员密码进入主模式。</view>
        </view>
      </view>

      <template v-else>
        <view v-if="error" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">读不到分配情况</view>
            <view class="d">{{ error }}</view>
          </view>
        </view>

        <view class="sect">允许写入的文件夹</view>

        <view v-if="loading && !rows.length" class="card">
          <view class="note" style="margin: 0">正在读取…</view>
        </view>

        <template v-else>
          <view v-if="rows.length" class="rows">
            <view v-for="r in rows" :key="r.rel + r.index" class="row">
              <view class="main">
                <view class="n">
                  {{ r.label }}
                  <text v-if="r.isDefault" class="badge b">默认</text>
                </view>
                <view class="m">
                  <template v-if="r.exists === true">已有内容</template>
                  <template v-else-if="r.isRoot">家庭根目录，全部家人共用</template>
                  <template v-else>还没有建好 · 点「创建并分配」建好它</template>
                </view>
              </view>
              <view class="tacts">
                <text v-if="!r.isDefault" class="tact" @tap="makeDefault(r.index)">设为默认</text>
                <text class="tact danger" @tap="removeAt(r.index)">移除</text>
              </view>
            </view>
          </view>

          <view v-else class="card">
            <view class="note" style="margin: 0">
              还没有分配任何文件夹。这样{{ userName }}<text class="hl">什么都传不上来</text>——
              这是「先冻结、想好了再给」的合法状态，不是故障。
            </view>
          </view>

          <view v-if="conflicts.length" class="banner err" style="margin-top: 12px">
            <text class="ico">!</text>
            <view style="flex: 1; min-width: 0">
              <view class="t">有文件夹互相嵌套</view>
              <view class="d">
                {{ conflicts.map((c) => `${c.a} / ${c.b}`).join('；') }}。
                嵌套会让隔离出现重叠——两者都能写到同一批文件，等于没隔离。
              </view>
            </view>
          </view>

          <view v-if="notCreated.length" class="banner info" style="margin-top: 12px">
            <text class="ico">i</text>
            <view style="flex: 1; min-width: 0">
              <view class="t">有 {{ notCreated.length }} 个还没在 NAS 上建出来</view>
              <view class="d">
                不建好，{{ userName }}备份时会收到「管理员还没有创建存放位置」。
                点下面的「创建并分配」一次建好。
              </view>
            </view>
          </view>

          <view class="chips" style="margin-top: 12px">
            <view class="chip" @tap="openAdd('')">+ 添加文件夹</view>
            <view v-if="dirty" class="chip" @tap="revert">撤销改动</view>
          </view>

          <view v-if="candidates.length" class="cand">
            <view class="sect" style="margin-top: 18px">根目录下已有的</view>
            <view class="chips">
              <view v-for="c in candidates" :key="c" class="chip" @tap="openAdd(c)">{{ c }}</view>
            </view>
          </view>

          <view v-if="dirty || notCreated.length" class="btnrow" style="margin-top: 16px">
            <view class="btn ghost" :class="{ disabled: busy }" @tap="saveOnly">
              {{ dirty ? '只保存分配' : '保存' }}
            </view>
            <view class="btn" :class="{ disabled: busy || !draft.length }" @tap="createAndAssign">
              {{ busy ? '处理中…' : '创建并分配' }}
            </view>
          </view>

          <view class="note" style="margin-top: 16px">
            默认落点是列表里的第一项：{{ userName }}的照片会落到它下面，再按落点规则分层。
            只改分配不会动 NAS 上的任何文件；「创建并分配」只会新建文件夹，不会删东西。
          </view>
        </template>
      </template>
    </view>

    <!-- 添加文件夹 -->
    <view v-if="showAdd" class="mask" @tap="showAdd = false">
      <view class="sheet" @tap.stop>
        <view class="sheet-title">添加文件夹</view>
        <view class="note" style="margin-top: 0">
          填<text class="hl">根目录下</text>的相对路径，比如「孩子」或「共享/孩子」。
          不要填 / 开头的完整路径。
        </view>
        <view class="field">
          <text class="label">相对路径</text>
          <input v-model="newDir" placeholder="例如：孩子" @confirm="doAdd" />
        </view>
        <view v-if="notice" class="note" style="color: var(--danger)">{{ notice }}</view>
        <view class="btnrow" style="margin-top: 14px">
          <view class="btn ghost" @tap="showAdd = false">取消</view>
          <view class="btn" @tap="doAdd">添加</view>
        </view>
      </view>
    </view>

    <view v-if="notice && !showAdd" class="toast">
      <text>{{ notice }}</text>
      <text class="x" @tap="notice = ''">×</text>
    </view>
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
  gap: 12px;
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
.cand .chips {
  padding-bottom: 4px;
}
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
/* 这一页的提示是「必须被看到」的，所以不用 toast 一闪而过 */
.toast {
  position: fixed;
  left: 16px;
  right: 16px;
  bottom: calc(18px + var(--safe-b));
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--r-lg);
  background: var(--danger-soft);
  border: 1px solid var(--danger-line);
  color: var(--danger);
  font-size: 13px;
  line-height: 1.5;
  z-index: 70;
  box-shadow: var(--sh-2);
}
.toast .x {
  flex: none;
  font-size: 18px;
  line-height: 1;
  padding: 0 2px;
}
</style>
