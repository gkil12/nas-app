import { ref } from 'vue';
import { onHide, onUnload } from '@dcloudio/uni-app';
import { startupGate } from '../core/ready';

/** 响应回来后先检查这一轮是否仍有效，避免离页或新加载之后被旧结果覆盖。 */
export type StartupLoad = (isCurrent: () => boolean, waitedForStartup: boolean) => Promise<void>;

/** 页面级启动等待；不持有连接或业务数据，只管理这一页的加载生命周期。 */
export function useStartupLoad() {
  const loading = ref(false);
  const waiting = ref(!startupGate.isOpen);
  const timedOut = ref(false);
  let version = 0;
  let retryAfterStartup: (() => void) | null = null;

  function cancel(): void {
    version++;
    retryAfterStartup?.();
    retryAfterStartup = null;
    loading.value = false;
    waiting.value = false;
    timedOut.value = false;
  }

  onHide(cancel);
  onUnload(cancel);

  async function perform(load: StartupLoad, waitedForStartup: boolean): Promise<void> {
    const mine = ++version;
    const isCurrent = (): boolean => mine === version;
    retryAfterStartup?.();
    retryAfterStartup = null;
    loading.value = true;
    waiting.value = !startupGate.isOpen;
    timedOut.value = false;

    const ready = await startupGate.wait();
    if (!isCurrent()) return;
    if (ready === 'timeout' && !startupGate.isOpen) {
      loading.value = false;
      timedOut.value = true;
      retryAfterStartup = startupGate.onOpen(() => {
        retryAfterStartup = null;
        void perform(load, waitedForStartup);
      });
      return;
    }

    waiting.value = false;
    try {
      await load(isCurrent, waitedForStartup);
    } finally {
      if (isCurrent()) loading.value = false;
    }
  }

  function run(load: StartupLoad): Promise<void> {
    return perform(load, !startupGate.isOpen);
  }

  return { loading, waiting, timedOut, run, cancel };
}
