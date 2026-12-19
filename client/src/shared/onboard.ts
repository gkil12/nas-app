/**
 * 首次使用的三步引导。纯数据 + 纯函数，页面只负责把字摆上去。
 *
 * 为什么要有这一层：引导里的步骤、按钮文案、选项默认值都是「产品决定」，
 * 放进页面就得靠读模板猜；放这里能被单测钉住（步进夹取、跳过、默认全开）。
 */

export type OnboardStep = 1 | 2 | 3;

export interface OnboardPage {
  step: OnboardStep;
  /** 大标题：告诉用户这一步在干什么，不用「欢迎使用」这种空话 */
  title: string;
  /** 一行副标题，说清做完这步能得到什么 */
  hint: string;
}

export const ONBOARD_STEPS: readonly OnboardPage[] = [
  {
    step: 1,
    title: '把家里的存储用起来',
    hint: '三步就够：连上家里的存储、挑要备份的东西、之后它自己传。',
  },
  {
    step: 2,
    title: '连上家里的存储',
    hint: '问管理员要一个邀请码，扫码就能加入；地址没变过的话也会自动连。',
  },
  {
    step: 3,
    title: '决定备份什么',
    hint: '默认三类都备份。想只备份其中一类，之后在「我的 → 备份偏好」里改。',
  },
] as const;

/**
 * 第 3 步列出的三类内容。默认全开 —— 引导里不给假开关：
 * 真正的开关在「我的 → 备份偏好」，这里只说明默认行为，避免两处状态打架。
 */
export const BACKUP_ROWS: readonly { key: string; name: string; note: string; on: boolean }[] = [
  { key: 'photos', name: '照片', note: '相册里的照片，按相册名整理进家里的存储', on: true },
  { key: 'videos', name: '视频', note: '手机里录的视频，原画质传上去', on: true },
  { key: 'contacts', name: '通讯录', note: '换手机时不用再导一遍联系人', on: true },
] as const;

export function clampStep(value: number): OnboardStep {
  if (!Number.isFinite(value)) return 1;
  if (value <= 1) return 1;
  if (value >= 3) return 3;
  return Math.round(value) as OnboardStep;
}

export function nextStep(step: OnboardStep): OnboardStep {
  return clampStep(step + 1);
}

export function prevStep(step: OnboardStep): OnboardStep {
  return clampStep(step - 1);
}

export function isLastStep(step: OnboardStep): boolean {
  return step === 3;
}

/**
 * 什么时候显示引导入口：**只要还没连上过**（没有档案）。
 *
 * 走过一遍不等于连上了 —— 引导可以跳过，跳过后入口还得留着，
 * 只是文案从「第一次用」换成「继续设置」，别让用户跳过一次就再也找不到这条路。
 */
export function shouldOfferOnboarding(state: { hasProfile: boolean }): boolean {
  return !state.hasProfile;
}

/** 入口那句话：没走过是「第一次用」，走过是「继续设置」 */
export function entryLabel(onboarded: boolean): string {
  return onboarded ? '继续设置 ›' : '第一次用？跟着做 3 步 ›';
}

/** 进度点：当前步高亮、走过的步打勾 */
export function dotState(step: OnboardStep): { done: boolean; active: boolean }[] {
  return ([1, 2, 3] as OnboardStep[]).map((n) => ({ done: n < step, active: n === step }));
}
