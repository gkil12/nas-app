import { settings } from './db.js';

/**
 * 上传时的两条策略 —— 刻意做成**两个正交的维度**，不合并成一个选项。
 *
 *   conflictPolicy  管「**同一个路径**上已经有东西了怎么办」  —— 同名冲突
 *   dedupMode       管「这份**内容**在别处已经有了怎么办」    —— 重复内容
 *
 * 手机照片备份里这两件事经常同时发生、却指向不同的处理：换机重导时文件名会撞
 * （都是 IMG_0001.jpg），撞名该让路；而内容其实是同一批，同内容该去重。
 * 合成一个下拉框就表达不了「同名允许留两份，但同内容别重复存」——
 * 而这恰好是最常见的处境。
 *
 * 两边都存在 settings 表里（键值对，加一项不用迁移 schema）。
 * 读取统一走白名单校验：这些值可以通过 config.json 或接口手改，
 * 拿到不认识的值时退回默认，而不是把一个空字符串当成「某种模式」继续往下走 ——
 * 那种错误的症状是「去重时灵时不灵」，最难查。
 */

export const CONFLICT_POLICIES = ['keep-both', 'overwrite', 'skip'];
export const DEDUP_MODES = ['content', 'link', 'off'];

export const DEFAULT_CONFLICT_POLICY = 'keep-both';
export const DEFAULT_DEDUP_MODE = 'content';

function pick(list, key, dflt) {
  const v = settings.get(key, dflt);
  return list.includes(v) ? v : dflt;
}

/** 同名冲突：keep-both（加后缀留两份）/ overwrite（覆盖）/ skip（跳过） */
export const conflictPolicyOf = () => pick(CONFLICT_POLICIES, 'conflictPolicy', DEFAULT_CONFLICT_POLICY);

/**
 * 重复内容：content（不重复保存，直接跳过）/ link（硬链接到目标，保路径零占用）/ off（不去重）。
 *
 * 默认取 content —— 用户说「重复上传帮我**去重**」时，要的是 NAS 上别多出一份，
 * 而不是「多一份但不占空间」。link 保留给「归档目录结构必须完整」的用法。
 */
export const dedupModeOf = () => pick(DEDUP_MODES, 'dedupMode', DEFAULT_DEDUP_MODE);
