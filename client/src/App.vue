<script setup lang="ts">
import { onLaunch, onShow, onHide } from '@dcloudio/uni-app';
import { useConnectionStore } from './stores/connection';
import { useSettingsStore } from './stores/settings';
import { useAppearanceStore } from './stores/appearance';
import { useSessionStore } from './stores/session';

/**
 * 应用外壳。
 *
 * 这里只做四件事：恢复本地配置、恢复本地会话与家庭配置缓存、尝试恢复连接、
 * 把同步队列挂上/摘下。所有业务逻辑都在 stores 与 core 里，App.vue 保持薄。
 */
const connection = useConnectionStore();
const settings = useSettingsStore();
const appearance = useAppearanceStore();
const session = useSessionStore();

onLaunch(async () => {
  // 视觉降级排在最前面且不 await：它是同步的，越早生效越好。
  // 放在网络恢复之后的话，中低端机上会先渲染一屏磨玻璃再变实 —— 那一下闪比不做还显眼。
  appearance.init();

  await settings.load();

  // 本地会话 + 家庭配置缓存。**刻意在网络之前**：
  // 有缓存时落点在启动那一刻就是对的，备份队列（冷启动会恢复上次没传完的任务）
  // 不会先按本地旧落点跑几秒再被纠正 —— 那几秒可能已经把文件传到错目录了。
  await session.restore();

  await connection.restore();

  // 冷启动时后台尝试恢复连接，但不阻塞启动：
  // NAS 不在线（在公司、在外网没配对）是完全正常的状态，
  // 让用户先看到界面，再在界面上告诉他「未连接」。
  void connection.tryAutoConnect().then(() => {
    // 只有真连上了才拉配置。没连上时拉只会往 `session.error` 里塞一句
    // 「还没连上 NAS」，而那句话会被界面当成故障展示 —— 其实只是还没连。
    if (connection.online) void session.refresh();
  });
});

onShow(async () => {
  // 从后台回前台：网络环境可能已经从内网切到 4G，重新判定一次
  await connection.revalidate();
  // 每次进前台拉一次家庭配置（方案 3.3）：管理员在另一台机器上改了落点，
  // 家人下次切回 App 就该按新的走，而不是等重启。
  if (connection.online) void session.refresh();
});

onHide(() => {
  // 切后台时把队列的进行中状态落盘，回来才能接上
  void settings.flush();
});
</script>

<style>
/* 全局样式。uni-app 会把 App.vue 的样式注入到所有页面 */
@import './styles/tokens.css';
@import './styles/glass.css';

/* 去掉 H5 端的默认边距与滚动条，避免磨玻璃卡片出现突兀的白边 */
uni-page-body,
page {
  margin: 0;
  padding: 0;
  min-height: 100%;
}

::-webkit-scrollbar {
  width: 0;
  height: 0;
}
</style>
