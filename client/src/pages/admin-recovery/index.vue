<script setup lang="ts">
import { computed, ref } from 'vue';
import { onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { NasError } from '../../api/errors';
import { useConnectionStore } from '../../stores/connection';

const connection = useConnectionStore();
// 固定用户看到的目标，避免网络切换后向不同地址提交。
const address = connection.activeUrl;
const blocked = computed(() => {
  if (!address || !connection.online || address !== connection.activeUrl) return '连接已断开或变更，请重新连接 NAS 后再打开此页。';
  if (!/^https:\/\//i.test(address)) return '当前连接未加密。请切换到 HTTPS 连接后重新打开此页。';
  return '';
});
const token = ref('');
const password = ref('');
const repeat = ref('');
const error = ref('');
const busy = ref(false);
const done = ref(false);
let disposed = false;
function clearFields() {
  token.value = password.value = repeat.value = '';
}
onUnload(() => {
  disposed = true;
  clearFields();
});

async function submit() {
  if (busy.value || blocked.value || done.value || disposed) return;
  if (!token.value.trim()) return error.value = '请输入服务器主令牌';
  if (password.value.length < 6 || password.value.length > 128) return error.value = '新密码需要 6 至 128 个字符';
  if (password.value !== repeat.value) return error.value = '两次输入的新密码不一致';
  const client = connection.withToken(token.value.trim());
  if (!client) return error.value = '请重新连接 NAS';
  busy.value = true;
  error.value = '';
  try {
    const result = await client.setAdminPassword(password.value);
    if (result?.ok !== true) throw new Error();
    clearFields();
    done.value = true;
  } catch (e) {
    token.value = '';
    const status = e instanceof NasError ? e.status : 0;
    if (status === 401 || status === 403) error.value = '验证失败，请核对 NAS 地址和主令牌。成员密钥无法用于重置。';
    else if (status === 429) error.value = '请求过于频繁，请稍后再试。';
    else if (status === 400) error.value = '请检查新密码是否符合要求。';
    else error.value = '未能确认重置结果，请返回尝试用新密码登录。';
  } finally {
    busy.value = false;
  }
}
function back() { uni.navigateBack(); }
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader back title="重置管理员密码" />
      <template v-if="done">
        <view class="note">管理员密码已更新。请返回登录框，使用新密码进入管理模式。</view>
        <button class="btn" @tap="back">返回登录</button>
      </template>
      <view v-else-if="blocked" class="note warn">{{ blocked }}</view>
      <template v-else>
        <view class="sect">核对 NAS 地址</view>
        <view class="card pad address">{{ address }}</view>
        <view class="hint">请确认这是你管理的 NAS。主令牌仅用于本次验证，不会替换本机的连接密钥。</view>
        <view class="sect">验证身份</view>
        <view class="rows">
          <view class="field"><text class="label">主令牌</text><input v-model="token" password :disabled="busy" :maxlength="-1" placeholder="输入服务器主令牌" /></view>
        </view>
        <view class="sect">设置新密码</view>
        <view class="rows">
          <view class="field"><text class="label">新密码</text><input v-model="password" password :disabled="busy" :maxlength="-1" placeholder="6 至 128 个字符" /></view>
          <view class="field"><text class="label">确认密码</text><input v-model="repeat" password :disabled="busy" :maxlength="-1" placeholder="再次输入新密码" /></view>
        </view>
        <view v-if="error" class="note error">{{ error }}</view>
        <button class="btn" :disabled="busy" @tap="submit">{{ busy ? '正在提交…' : '验证并重置密码' }}</button>
      </template>
    </view>
  </view>
</template>

<style scoped>
.address { overflow-wrap: anywhere; font-weight: 600; }
.hint { margin-top: 10px; color: var(--sub); font-size: 13px; line-height: 1.6; }
.error { color: var(--danger); }
.btn { width: 100%; margin-top: 20px; }
</style>
