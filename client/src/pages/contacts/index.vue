<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import PillSwitch from '../../components/PillSwitch.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { usePickerStore } from '../../stores/picker';
import { formatBytes, formatCount } from '../../shared/human';
import { defaultSpec, previewPath, type TargetSpec } from '../../shared/plan';
import { dedupeContacts, toVCards, utf8Bytes, type Contact } from '../../shared/vcard';
import {
  dropEmptyContacts,
  estimateVCardBytes,
  readContacts,
  selectContactBridge,
  type ContactBridge,
} from '../../platform/native-contacts';

/**
 * 通讯录备份。
 *
 * 为什么值得单独一个页面：通讯录是手机上**唯一一份没法靠重装系统恢复**的数据。
 * 照片有云、聊天记录有迁移，联系人丢了就是一个一个加回来。
 * 而它又小到可以秒级备份完——收益极高、成本极低。
 *
 * 三个刻意的做法：
 *
 * ① **默认去重。** 同一份通讯录在不同时期导出，必然会有「同号码不同姓名」的
 *    脏数据（换机、群组同步、改名）。以号码 + 邮箱为准去重，而不是按姓名——
 *    姓名会改、会重名，号码才是身份。
 *
 * ② **备份的是 vCard 文本，不是某个 App 的私有格式。** vCard 3.0 是所有
 *    通讯录 App 都能导入的格式，用户十年后在别的手机上也能用。
 *
 * ③ **走同一条上传管线。** 通讯录是一份几 KB 的文件，但没必要为它另开一条路——
 *    复用上传队列意味着断点续传、秒传、加密设置自动全都生效。
 */
const connection = useConnectionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();
const picker = usePickerStore();

const bridge = ref<ContactBridge | null>(null);
const contacts = ref<Contact[]>([]);
const rawCount = ref(0);
const reading = ref(false);
const progress = ref(0);
const statusText = ref('');
const dropEmpty = ref(false);
/** 已读了但还没备份时，告诉用户「记得点下面那个按钮」，否则很容易以为已经备好了 */
const dirty = ref(false);

const SOURCE_ID = '通讯录';

onShow(() => {
  if (!bridge.value) bridge.value = selectContactBridge();
  const r = picker.take();
  if (r && r.sourceId === SOURCE_ID) {
    settings.setTarget(SOURCE_ID, r.spec);
    uni.showToast({ title: `已设为 ${r.spec.virtual}`, icon: 'none' });
  }
});

onUnmounted(() => {
  bridge.value?.release();
});

const caps = computed(() => bridge.value?.capabilities() ?? null);
const supported = computed(() => caps.value?.read === true);

const deduped = computed(() => dedupeContacts(contacts.value));
const finalContacts = computed(() => (dropEmpty.value ? dropEmptyContacts(deduped.value) : deduped.value));
const mergedCount = computed(() => Math.max(0, rawCount.value - finalContacts.value.length));

const vcardText = computed(() => (finalContacts.value.length ? toVCards(finalContacts.value) : ''));
// utf8Bytes 自带 TextEncoder 缺失时的兜底：App 端的逻辑层不是 WebView，
// 这类浏览器对象说没就没（AbortController 已经栽过一次），不能直接 new。
const vcardBytes = computed(() =>
  vcardText.value ? utf8Bytes(vcardText.value).length : estimateVCardBytes(finalContacts.value),
);

const spec = computed<TargetSpec>(() => settings.targetOf(SOURCE_ID) ?? defaultSpec(connection.roots[0] ?? '/'));

const fileName = computed(() => {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `contacts-${stamp}.vcf`;
});

const targetPreview = computed(() => {
  try {
    return previewPath(spec.value, {
      fileName: fileName.value,
      albumName: SOURCE_ID,
      deviceName: '我的手机',
      takenAt: Date.now(),
    });
  } catch {
    return '规则不完整';
  }
});

/** 预览用的前几条。只取 5 条——这一页的目的是「确认读对了」，不是「看完整本通讯录」 */
const preview = computed(() => finalContacts.value.slice(0, 5));

function describeContact(c: Contact): string {
  const name =
    c.displayName ||
    [c.lastName, c.firstName].filter(Boolean).join('') ||
    c.org ||
    '未命名';
  const parts: string[] = [];
  const p = c.phones?.[0]?.value;
  if (p) parts.push(p);
  const e = c.emails?.[0]?.value;
  if (e) parts.push(e);
  if (!parts.length && c.org) parts.push(c.org);
  return `${name}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
}

async function doRead(): Promise<void> {
  const b = bridge.value;
  if (!b || reading.value) return;
  if (!supported.value) {
    uni.showToast({ title: caps.value?.note ?? '这个平台读不了通讯录', icon: 'none', duration: 3200 });
    return;
  }
  reading.value = true;
  progress.value = 0;
  statusText.value = '正在申请权限…';
  try {
    const list = await readContacts(b, {
      dropEmpty: false,
      onProgress: (p) => {
        progress.value = p.scanned;
        statusText.value = p.total ? `已读 ${formatCount(p.scanned)} / ${formatCount(p.total)} 行` : `已读 ${formatCount(p.scanned)} 行`;
      },
    });
    contacts.value = list;
    rawCount.value = list.length;
    dirty.value = list.length > 0;
    statusText.value = list.length
      ? `读到 ${formatCount(list.length)} 条，去重后 ${formatCount(dedupeContacts(list).length)} 条`
      : '通讯录是空的';
  } catch (e) {
    statusText.value = '';
    uni.showToast({
      title: e instanceof Error ? e.message : String(e),
      icon: 'none',
      duration: 3600,
    });
  } finally {
    reading.value = false;
  }
}

/** 把 vCard 文本作为一份内存文件入队。传输内核完全不知道它和照片的区别 */
function doBackup(): void {
  const text = vcardText.value;
  if (!text) {
    uni.showToast({ title: '先读一次通讯录', icon: 'none' });
    return;
  }
  if (!connection.client) {
    uni.showToast({ title: '先连上 NAS', icon: 'none' });
    return;
  }

  // 直接登记字节，**不经过 Blob**。App 端没有 Blob（逻辑层不是 WebView），
  // 而这里本来就只需要「一块能被 readRange 切片的字节」——
  // 走 Blob 只是白搭一层依赖，还多一次 toArrayBuffer 的拷贝。
  const bytes = utf8Bytes(text);
  const key = `contacts:${Date.now()}`;

  // H5 的 File/Blob 无法序列化进 SourceFile.key，必须走句柄注册表——
  // 和相册页选的同一套路，因为底层是同一个 SourceAdapter
  tasks.registerHandle(key, { kind: 'bytes', bytes });

  const added = tasks.enqueueFiles(
    SOURCE_ID,
    [
      {
        key,
        name: fileName.value,
        size: bytes.length,
        mtime: Date.now(),
        albumName: SOURCE_ID,
      },
    ],
    spec.value,
  );

  if (!added) {
    uni.showToast({ title: '入队失败，请先连上 NAS', icon: 'none' });
    return;
  }
  dirty.value = false;
  uni.showToast({ title: `已加入队列（${formatBytes(bytes.length)}）`, icon: 'none' });
  tasks.start();
}

function openPicker(): void {
  picker.open({ sourceId: SOURCE_ID, title: '通讯录存到哪儿', initial: spec.value });
}

function copyVCard(): void {
  if (!vcardText.value) return;
  uni.setClipboardData({
    data: vcardText.value,
    success: () => uni.showToast({ title: 'vCard 已复制', icon: 'none' }),
  });
}

function openQueue(): void {
  uni.reLaunch({ url: '/pages/queue/index' });
}

const encryptionOn = computed(() => settings.cryptoEnabled && Boolean(settings.masterKey));
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        back
        title="通讯录备份"
        :subtitle="finalContacts.length ? `${formatCount(finalContacts.length)} 个联系人` : '导出成 vCard'"
        action="⟳"
        action-label="重新读取"
        @action="doRead"
      />

      <!-- 能力说明。读不到时必须说清「为什么」，而不是只显示一个失败的按钮 -->
      <view v-if="!supported" class="banner warn">
        <text class="ico">!</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">这个平台读不了通讯录</view>
          <view class="d">{{ caps?.note ?? '需要 App 端才能读取系统通讯录。' }}</view>
        </view>
      </view>

      <view v-else class="banner ok">
        <text class="ico">☎</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">只读，不改动</view>
          <view class="d">{{ caps?.note }}</view>
        </view>
      </view>

      <!-- ① 读取 -->
      <view class="sect">第一步 · 读出来</view>
      <view class="card pad">
        <view class="note" style="margin-top: 0">
          读完之后会先在本地去重（同号码不同姓名合并成一条），再生成一份 vCard。
          整个过程中<text class="hl">不会修改手机上的通讯录</text>，也不会联网。
        </view>
        <view v-if="reading" class="progbox">
          <view class="prog">
            <view class="bar" :style="{ width: `${progress && rawCount ? Math.min(100, (progress / rawCount) * 100) : 40}%` }" />
          </view>
          <text class="ptext">{{ statusText }}</text>
        </view>
        <view class="btnrow" style="margin-top: 14px">
          <view class="btn" :class="{ disabled: reading || !supported }" @tap="doRead">
            {{ reading ? '正在读取…' : contacts.length ? '重新读取' : '读取通讯录' }}
          </view>
        </view>
      </view>

      <!-- ② 结果 -->
      <template v-if="contacts.length">
        <view class="sect">第二步 · 确认</view>
        <view class="metrics">
          <view class="metric">
            <text class="l">读到</text>
            <text class="v">{{ formatCount(rawCount) }}</text>
          </view>
          <view class="metric">
            <text class="l">去重后</text>
            <text class="v">{{ formatCount(finalContacts.length) }}</text>
          </view>
          <view class="metric">
            <text class="l">合并掉</text>
            <text class="v">{{ formatCount(mergedCount) }}</text>
          </view>
        </view>

        <view class="rows" style="margin-top: 12px">
          <view class="row">
            <view class="main">
              <view class="n">只备份有信息的联系人</view>
              <view class="m">
                默认关闭。打开后只备份有电话、邮箱或公司的联系人——
                适合「历史上同步过各种服务，留下一堆空壳」的情况
              </view>
            </view>
            <PillSwitch :model-value="dropEmpty" @update:model-value="(v: boolean) => (dropEmpty = v)" />
          </view>
        </view>

        <view class="note" style="margin-top: 10px">
          去重以<text class="hl">号码 + 邮箱</text>为准，不按姓名。姓名会改、会重名，号码才是身份。
          合并掉 {{ formatCount(mergedCount) }} 条，也就是说这次少存
          {{ formatCount(mergedCount) }} 条重复记录。
        </view>

        <view class="sect">预览</view>
        <view v-if="preview.length" class="rows">
          <view v-for="(c, i) in preview" :key="c.uid ?? i" class="row">
            <view class="main">
              <view class="n">{{ describeContact(c).split(' · ')[0] }}</view>
              <view class="m">
                {{ describeContact(c).split(' · ').slice(1).join(' · ') || '只有名字' }}
                <template v-if="c.phones && c.phones.length > 1"> · 共 {{ c.phones.length }} 个号码</template>
              </view>
            </view>
          </view>
        </view>
        <view v-if="finalContacts.length > preview.length" class="note">
          还有 {{ formatCount(finalContacts.length - preview.length) }} 个没列出来。
        </view>
      </template>

      <!-- ③ 备份 -->
      <template v-if="finalContacts.length">
        <view class="sect">
          第三步 · 存到 NAS
          <text class="more" @tap="openPicker">改落点</text>
        </view>
        <view class="rows">
          <view class="kv">
            <text>文件名</text>
            <text class="v mono">{{ fileName }}</text>
          </view>
          <view class="kv">
            <text>落点</text>
            <text class="v mono">{{ targetPreview }}</text>
          </view>
          <view class="kv">
            <text>大小</text>
            <text class="v">{{ formatBytes(vcardBytes) }}</text>
          </view>
          <view class="kv">
            <text>加密</text>
            <text class="v" :class="encryptionOn ? '' : 'mutedv'">
              {{ encryptionOn ? '已开启（文件会被加密保存）' : '未开启' }}
            </text>
          </view>
        </view>

        <view class="btnrow" style="margin-top: 14px">
          <view class="btn ghost" @tap="copyVCard">复制联系人文件</view>
          <view class="btn" :class="{ disabled: !connection.client }" @tap="doBackup">
            备份到 NAS
          </view>
        </view>
        <view v-if="dirty" class="note" style="margin-top: 10px">
          已经读出来了但还没存。点上面的「备份到 NAS」才算完成。
        </view>
        <view class="note" style="margin-top: 10px">
          用日期做文件名（{{ fileName }}）而不是覆盖同一个文件：
          通讯录会变，而<text class="hl">旧的版本恰恰是你想找回几天前的联系人时，唯一能救命的东西</text>。
          NAS 上留几份不同日期的 .vcf，成本几乎为零。
        </view>

        <view class="btn ghost" style="margin-top: 12px" @tap="openQueue">看备份队列</view>
      </template>

      <!-- ④ 格式说明 -->
      <view class="sect">这是什么格式？</view>
      <view class="note">
        存成 vCard 3.0 通用格式，iOS、安卓、Outlook、Gmail 通讯录都能直接导入。
        它不是任何一家的私有格式，换平台也不会丢联系人。
      </view>

      <view class="note footer">
        通讯录是手机上唯一一份没法靠重装系统恢复的数据，而且它很小——
        备份成本几乎为零，值得定期跑一次。
      </view>
    </view>
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.banner.ok {
  background: var(--primary-soft);
  border-color: var(--primary-line);
}
.banner.ok .t {
  color: var(--primary-dark);
}
.progbox {
  margin-top: 12px;
}
.ptext {
  display: block;
  margin-top: 7px;
  font-size: 12px;
  color: var(--sub);
  font-variant-numeric: tabular-nums;
}
.kv .v.mutedv {
  color: var(--muted);
}
.footer {
  margin: 18px 0 4px;
  text-align: center;
  line-height: 1.8;
}
</style>
