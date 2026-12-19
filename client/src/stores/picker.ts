import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { TargetSpec } from '../shared/plan';

/**
 * 目录选择器的跨页通信。
 *
 * 为什么不用 uni.$emit：事件是「一次性广播」，页面在后台被系统回收后重新创建时，
 * 事件已经发过了，选择结果就丢了。用 store 存「待领取的结果」，
 * 调用页在 onShow 里 take() 一次，无论中间发生什么都不会丢。
 *
 * 这是这类「弹出二级页选东西再回填」流程最容易踩的坑，
 * 尤其在低端 Android 上（后台页面随时可能被回收）。
 */

export interface PickerRequest {
  uploadOnce?: boolean;
  /** 哪个落点源在请求（相册分组 id / 目录 id），回填时要用 */
  sourceId: string;
  /** 弹层里显示的名字 */
  title: string;
  /** 用户上一次的选择，打开时直接定位过去 */
  initial: TargetSpec;
}

export interface PickerResult {
  sourceId: string;
  spec: TargetSpec;
}

export const usePickerStore = defineStore('picker', () => {
  const request = ref<PickerRequest | null>(null);
  const result = ref<PickerResult | null>(null);

  function open(req: PickerRequest, onFailure?: () => void): void {
    request.value = req;
    result.value = null;
    uni.navigateTo({ url: '/pages/target/index', fail: () => {
      clear();
      onFailure?.();
      uni.showToast({ title: '无法打开目录选择器，请重试', icon: 'none' });
    } });
  }

  /** 由目录选择器页调用 */
  function complete(sourceId: string, spec: TargetSpec): void {
    result.value = { sourceId, spec };
    uni.navigateBack();
  }

  /** 由调用页在 onShow 里调用。取走即清空，避免同一次选择被回填两次 */
  function take(): PickerResult | null {
    const v = result.value;
    result.value = null;
    return v;
  }

  function clear(): void {
    request.value = null;
    result.value = null;
  }

  return { request, result, open, complete, take, clear };
});
