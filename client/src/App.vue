<script setup lang="ts">
import { watch } from 'vue';
import { onLaunch, onShow, onHide } from '@dcloudio/uni-app';
import { startupGate } from './core/ready';
import { watchNetwork } from './platform/network';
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

/**
 * 内外网自动切换：网络一变就重判该走哪条地址。
 *
 * 之前只有「回到前台」会重判，于是「一直在前台、走出家门」这类情况会把请求
 * 打死在已经不通的内网地址上，用户看到的是满屏失败而不是「已自动切到公网」。
 * 断网那一刻不探测（必然失败、白等 4 秒），等网络回来再打。
 * Wi-Fi 与蜂窝连接交替触发时，等最后一条通知稳定后再探测。
 */
let networkTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * 启动序列进行中收到的「网络恢复」通知先记下来，等启动门打开再决定要不要重探。
 * 启动序列自己已经做过一次线路判定：期间浏览器因测速估计变化派发的
 * navigator.connection change（4g↔3g）不是真的换了网络，此时重探只会多打一轮 ping。
 * 但若启动时没连上、期间真的恢复了网络，门开后要补这一次重判。
 */
let networkChangedDuringStartup = false;
watchNetwork((online) => {
  clearTimeout(networkTimer);
  if (!online) return;
  if (!startupGate.isOpen) {
    networkChangedDuringStartup = true;
    return;
  }
  networkTimer = setTimeout(() => {
    if (settings.loaded && settings.hasProfile) void connection.revalidate(true);
  }, 350);
});
startupGate.onOpen(() => {
  if (!networkChangedDuringStartup) return;
  networkChangedDuringStartup = false;
  if (!connection.online && settings.loaded && settings.hasProfile) void connection.revalidate(true);
});

/**
 * 连接状态一变，就重新问一遍「我能往哪儿写」。
 *
 * 真机上撞到的场景：家人在连接页填完地址点「保存并进入」，连接变 online，
 * 但 `session.refresh()` 只在 `onLaunch` 与「回前台」时各跑一次 —— 于是首页
 * 一直挂着「管理员还没给你分配存放位置」，其实目录早分配好了；杀掉重开就正常。
 * 这种「不重启就显示错」最容易被当成家人说瞎话。
 */
watch(
  () => connection.online,
  (online) => {
    if (!online || !startupGate.isOpen) return;
    void session.refresh();
  },
);

onLaunch(async () => {
  // 自绘导航要盖住系统 tabBar：工程里声明原生 tabBar 只是为了拿到 `switchTab`
  // （页面实例得以保留，切页不再销毁重建），视觉上它必须一直藏着。
  // 放在最前面，尽量赶在首帧之前完成，少一次「底下露出一条」的闪。
  uni.hideTabBar({ animation: false, fail: () => {} });

  // 视觉降级排在最前面且不 await：它是同步的，越早生效越好。
  // 放在网络恢复之后的话，中低端机上会先渲染一屏磨玻璃再变实 —— 那一下闪比不做还显眼。
  appearance.init();

  // 下面一整段就是「启动序列」。页面读 `session.authClient` 之前要等这道门
  // （见 `core/ready.ts`）：它们几乎必然跑在这段前面，那一刻客户端还是 null，
  // 而那一看就是终审 —— 页面不会在连上之后被叫回来重跑。
  //
  // `finally` 不是装饰：任何一步抛错门也得开。卡住的门会卡住所有页面，
  // 比界面上少一点数据、多一句可重试的提示糟糕得多。
  try {
    await settings.load();

    // 本地会话 + 家庭配置缓存。**刻意在网络之前**：
    // 有缓存时落点在启动那一刻就是对的，备份队列（冷启动会恢复上次没传完的任务）
    // 不会先按本地旧落点跑几秒再被纠正 —— 那几秒可能已经把文件传到错目录了。
    await session.restore();

    await connection.restore();

    // 冷启动时尝试恢复连接，但不阻塞首屏渲染：
    // NAS 不在线（在公司、在外网没配对）是完全正常的状态，
    // 让用户先看到界面，再在界面上告诉他「未连接」。
    // 这里等的只是「这次尝试有结论了」，不是「连上了」：探测自带超时上限。
    await connection.tryAutoConnect();

    // 只有真连上了才拉配置。没连上时拉只会往 `session.error` 里塞一句
    // 「还没连上 NAS」，而那句话会被界面当成故障展示 —— 其实只是还没连。
    if (connection.online) await session.refresh();
  } finally {
    startupGate.open();
  }
});

onShow(async () => {
  // 首轮 onShow 交给 onLaunch 完成连接和配置恢复；只在之后回前台时重判。
  if (!startupGate.isOpen) return;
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
@import './styles/wot-bridge.css';
@import './styles/mobile.css';
@import './styles/muse-v4.css';

html,
body,
#app,
uni-app,
uni-page-wrapper,
uni-page,
uni-page-body {
  box-sizing: border-box;
  width: 100%;
  min-height: 100%;
  margin: 0;
  padding: 0;
}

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
