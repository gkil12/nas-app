/**
 * 网络连通性变化的监听。
 *
 * 为什么需要它：`resolveConnection()` 会同时探内网和公网两个地址，但**探完就不再看**。
 * 用户带着手机出门，WiFi 掉了、切到 4G 的那一刻，内网地址立刻失效，
 * 而 App 里所有请求还指着那条已经不通的地址 —— 要等到下一次切前台才会重判。
 * 这条监听把「网络变了」这件事喂给 `connection.revalidate()`，
 * 让内外网切换发生在**用户还停在当前页面时**，而不是等他杀进程重进。
 *
 * 三个平台各有一套通知机制，这里统一成一个回调：
 * - App / 小程序：`uni.onNetworkStatusChange`（有 `isConnected`，也能拿到 `networkType`）
 * - H5：`window` 的 `online` / `offline` 事件
 * - Node（测试）：都没有，返回一个什么都不做的 handle
 */
export interface NetworkWatcher {
  stop(): void;
}

type UniNetwork = {
  onNetworkStatusChange?: (handler: (res: { isConnected?: boolean; networkType?: string }) => void) => void;
  offNetworkStatusChange?: (handler: (res: { isConnected?: boolean; networkType?: string }) => void) => void;
};

type WindowLike = {
  addEventListener?: (type: string, handler: () => void) => void;
  removeEventListener?: (type: string, handler: () => void) => void;
};

/**
 * 订阅连通性变化。
 *
 * 只在**恢复连通**时回调 true：断网瞬间回调 false 没有用武之地（此时探测必然失败，
 * 徒增一次注定超时的往返），等网络回来再重判才是有意义的时刻。
 */
export function watchNetwork(onChange: (online: boolean) => void): NetworkWatcher {
  // 浏览器在 Wi-Fi / 蜂窝之间无缝切换时不会触发 offline/online。
  const network = (globalThis as { navigator?: { connection?: WindowLike; onLine?: boolean } }).navigator;
  const changed = () => onChange(network?.onLine !== false);
  network?.connection?.addEventListener?.('change', changed);
  const cleanup = () => network?.connection?.removeEventListener?.('change', changed);
  const uni = (globalThis as { uni?: UniNetwork }).uni;
  if (uni && typeof uni.onNetworkStatusChange === 'function') {
    let stopped = false;
    const handler = (res: { isConnected?: boolean }): void => {
      if (stopped) return;
      // isConnected 缺省时按「连上了」处理：宁可多探一次，也别漏掉回家的那一刻
      onChange(res?.isConnected !== false);
    };
    uni.onNetworkStatusChange(handler);
    return {
      stop(): void {
        stopped = true;
        uni.offNetworkStatusChange?.(handler);
        cleanup();
      },
    };
  }

  const win = (globalThis as { window?: WindowLike }).window;
  if (win && typeof win.addEventListener === 'function') {
    let stopped = false;
    const online = (): void => {
      if (!stopped) onChange(true);
    };
    const offline = (): void => {
      if (!stopped) onChange(false);
    };
    win.addEventListener('online', online);
    win.addEventListener('offline', offline);
    return {
      stop(): void {
        stopped = true;
        win.removeEventListener?.('online', online);
        win.removeEventListener?.('offline', offline);
        cleanup();
      },
    };
  }

  return { stop: cleanup };
}
