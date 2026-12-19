import { defineStore } from 'pinia';
import { ref } from 'vue';
import { decideSimplified, type PerfMode } from '../shared/perf';
import { applySimpleVisual, deviceSignals, startScrollDegrade } from '../platform/perf';
import { loadAppearance, loadUiTheme, saveAppearance, saveUiTheme } from '../platform/storage';
import type { UiThemePrefs } from '../shared/uiTheme';

/**
 * 外观 / 视觉降级。
 *
 * 为什么单开一个 store 而不是塞进 settings：
 * ① 这是**设备级**偏好 —— 同一台 NAS，平板和老爷机本来就该有不同的选择；
 * ② 它要在冷启动第一帧就生效，否则用户会看到一次「先糊后清」的闪，
 *    而 settings 那个 store 要等连接恢复之后才算完整；
 * ③ 判据（decideSimplified / ScrollPerfGate）是纯逻辑，放在 shared 里可被单测覆盖，
 *    这个 store 只负责「把结论施加到界面上」。
 */
export const useAppearanceStore = defineStore('appearance', () => {
  const mode = ref<PerfMode>('auto');
  const simplified = ref(false);
  /** 当前为什么是/不是简化。手选与自动判定给的理由不同，界面上要如实显示 */
  const reason = ref('');
  const ready = ref(false);
  const theme = ref<UiThemePrefs>(loadUiTheme());

  function applyTheme(): void {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.dataset.th = theme.value.palette;
    root.dataset.mat = theme.value.material;
    if (theme.value.mode === 'system') delete root.dataset.theme;
    else root.dataset.theme = theme.value.mode;
  }

  function setTheme(next: Partial<UiThemePrefs>): void {
    theme.value = { ...theme.value, ...next };
    saveUiTheme(theme.value);
    applyTheme();
  }

  function apply(): void {
    const d = decideSimplified(mode.value, deviceSignals());
    simplified.value = d.simplified;
    reason.value = d.reason;
    applySimpleVisual(d.simplified);
    applyTheme();
  }

  /** 冷启动调用。同步执行，不 await 任何东西 —— 视觉判定不该排在网络后面 */
  function init(): void {
    mode.value = loadAppearance().mode;
    theme.value = loadUiTheme();
    ready.value = true;
    apply();
    startScrollDegrade();
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (event) => {
        if (event.key !== 'nas.uiTheme.v1' || !event.newValue) return;
        try {
          theme.value = JSON.parse(event.newValue) as UiThemePrefs;
          applyTheme();
        } catch {
          // Ignore malformed external storage writes; local theme remains valid.
        }
      });
    }
  }

  function setMode(next: PerfMode): void {
    mode.value = next;
    saveAppearance({ mode: next });
    apply();
  }

  return { mode, simplified, reason, ready, theme, init, apply, setMode, setTheme };
});
