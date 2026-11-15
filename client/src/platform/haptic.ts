/**
 * 触觉反馈。
 *
 * 只在 App 端生效（uni.vibrateShort），H5 / 小程序没有这个能力时静默跳过。
 * 放在 platform 而不是 shared：内核（core/shared）不得 import uni API，
 * 这是本项目的架构红线。
 */
export function haptic(): void {
  if (typeof uni === 'undefined') return;
  const fn = uni.vibrateShort as unknown as ((opts?: Record<string, unknown>) => void) | undefined;
  if (!fn) return;
  try {
    fn({ type: 'light' });
  } catch {
    try {
      fn();
    } catch {
      /* 彻底没有就不震，别让触觉反馈变成报错来源 */
    }
  }
}
