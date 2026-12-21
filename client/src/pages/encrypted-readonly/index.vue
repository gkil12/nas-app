<script setup lang="ts">
import { ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import {
  displayNameForEncrypted,
  isEncryptedPath,
  readonlyPolicySummary,
  readonlySharePolicy,
} from '../../core/encryptedReadonly';
import { formatBytes } from '../../shared/human';
import type { RemoteFile } from '../../api/types';

/**
 * 加密目录「只读浏览」。
 *
 * 只做三件事：把 listFiles 结果里 .nsn 的密文文件列出来、显示去掉后缀的名字并标注「密文」、
 * 提供「复制只读分享参数」按钮。
 *
 * 页面不输入口令、不调用解密：口令不在服务端，客户端也没有保存主密钥的入口。
 * 所以这里看不到明文；真正解密只能由持有本机主密钥的客户端在内存里做。
 */
const session = useSessionStore();
const connection = useConnectionStore();

const rows = ref<RemoteFile[]>([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref('');
const policyText = readonlyPolicySummary(readonlySharePolicy());

let loadSeq = 0;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function load(): Promise<void> {
  const seq = ++loadSeq;
  loading.value = true;
  error.value = '';
  try {
    // 管理员会话优先；普通成员走连接上的设备令牌。
    const client = session.authClient ?? connection.client;
    if (!client) {
      if (seq === loadSeq) {
        rows.value = [];
        loaded.value = true;
        error.value = '还没有连上 NAS，请先在「我的」里完成连接。';
      }
      return;
    }
    const res = await client.listFiles(undefined, { limit: 200 });
    if (seq !== loadSeq) return;
    rows.value = res.files.filter((f) => isEncryptedPath(f.path || f.name));
    loaded.value = true;
  } catch (e) {
    if (seq === loadSeq) error.value = errorText(e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

onShow(() => {
  void load();
});

function copyReadonlyPolicy(): void {
  uni.setClipboardData({
    data: JSON.stringify(readonlySharePolicy()),
    success: () => uni.showToast({ title: '只读分享参数已复制', icon: 'none' }),
  });
}
</script>

<template>
  <view class="page encrypted-readonly-page">
    <view class="body">
      <AppHeader back title="加密目录" subtitle="只读浏览" />

      <view class="card pad explain-card">
        <view class="explain-title">只读说明</view>
        <view class="explain-text">服务端只保存密文与 .nsn 文件名；只读浏览不会改写、不会上传；聊天/分享链接只给列表，对方没有本机口令看不到内容</view>
        <view class="explain-policy">{{ policyText }}</view>
      </view>

      <button class="btn" @tap="copyReadonlyPolicy">复制只读分享参数</button>

      <view class="sect">
        加密文件
        <text class="count">{{ rows.length }}</text>
      </view>

      <view v-if="error" class="note err">{{ error }}</view>
      <view v-else-if="loading && !loaded" class="note">正在读取…</view>
      <view v-else-if="loaded && !rows.length" class="note">还没有找到 .nsn 加密文件。加密上传的文件会以「原名 + .nsn」出现在这里。</view>
      <view v-else class="rows">
        <view v-for="f in rows" :key="f.path" class="row">
          <view class="main">
            <view class="n">{{ displayNameForEncrypted(f.path || f.name) }}</view>
            <view class="m path">{{ f.path }}</view>
          </view>
          <text class="enc-tag">密文</text>
          <text class="size">{{ formatBytes(f.size) }}</text>
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.explain-card { margin-bottom: 12px; }
.explain-title { font-size: 15px; font-weight: 650; margin-bottom: 6px; }
.explain-text { font-size: 13px; line-height: 1.7; color: var(--text); }
.explain-policy { margin-top: 6px; font-size: 12px; line-height: 1.6; color: var(--sub); }
.count { margin-left: 6px; font-size: 12px; color: var(--muted); font-weight: 400; }
.err { color: var(--danger); }
.path { color: var(--muted); font-size: 12px; word-break: break-all; }
.enc-tag { flex: none; padding: 2px 8px; border-radius: var(--r-pill); font-size: 12px; color: var(--primary-dark); background: var(--soft); }
.size { flex: none; font-size: 12px; color: var(--muted); }
</style>
