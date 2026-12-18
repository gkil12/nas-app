/**
 * 落点路径解析 —— 「根目录 + 子目录规则」模型的实现。
 *
 * 服务端只接受一个最终的 `remotePath`，不关心它是怎么拼出来的。
 * 所以「选哪个根、要不要按日期分层、要不要保留相册结构」这套组合逻辑
 * 全在客户端，这里就是唯一实现。
 *
 * 与 server/src/safe-path.js 的 sanitizeName 保持同一套语义：
 * 服务端会二次净化，但客户端必须先把路径拼对，否则会出现
 * 「App 里显示 /photo/2026/10/a.jpg，实际落到 /photo/2026/10/a_.jpg」的错位。
 */

/** 子目录规则：四选一 */
export type LayoutRule = 'date' | 'album' | 'flat' | 'custom';

export const LAYOUT_LABELS: Record<LayoutRule, string> = {
  date: '按日期',
  album: '按相册名',
  flat: '平铺',
  custom: '自定义',
};

/** 模板里可用的变量，UI 上直接展示给用户 */
export const TEMPLATE_VARS = [
  '{yyyy}',
  '{MM}',
  '{dd}',
  '{HH}',
  '{mm}',
  '{ss}',
  '{album}',
  '{device}',
  '{name}',
  '{ext}',
] as const;

/**
 * 文件名模板的默认值。
 *
 * **为什么默认要加日期，而不是原样照抄手机上的名字。**
 * App 端从系统拿到的名字经常是「一串没有意义的复制时间戳」（见
 * shared/mediascan.ts#restoreOriginalName 的注释），而相册索引那条路给的是
 * `mmexport1791350246299.jpg`、`IMG_2049.HEIC` 这类名字 —— 里面**没有任何
 * 能看出拍摄时间的信息**。备份的用途是「几年后在 NAS 上找一张照片」，
 * 那时唯一还能依赖的线索就是文件名里的日期。
 *
 * 所以默认是 `20261012_mmexport1791350246299.jpg`：
 * 手机上的原名一个字符不改地保留在后面，前面自动补上拍摄日期。
 * 用户想要「完全照手机原名」时把它改成 `{name}` 即可（设置里是一键切换的预设）。
 */
export const DEFAULT_NAME_TEMPLATE = '{yyyy}{MM}{dd}_{name}';

/** 文件名模板的预设。UI 直接按这个列表渲染，每项都带一个真实样例 */
export interface NamePreset {
  id: 'date' | 'keep' | 'stamp' | 'custom';
  label: string;
  template: string;
  /** 给用户看的样例，用的是上一版真机里出现过的那张微信图 */
  sample: string;
  hint: string;
}

export const NAME_PRESETS: NamePreset[] = [
  {
    id: 'date',
    label: '日期_原名',
    template: '{yyyy}{MM}{dd}_{name}',
    sample: '20261012_mmexport1791350246299.jpg',
    hint: '原名一字不改，前面补拍摄日期。默认，最通用',
  },
  {
    id: 'keep',
    label: '完全照原名',
    template: '{name}',
    sample: 'mmexport1791350246299.jpg',
    hint: '与手机完全一致，不加任何前缀',
  },
  {
    id: 'stamp',
    label: '日期时间_原名',
    template: '{yyyy}{MM}{dd}_{HH}{mm}{ss}_{name}',
    sample: '20261012_171430_mmexport1791350246299.jpg',
    hint: '精确到秒，适合一天里拍很多张',
  },
  {
    id: 'custom',
    label: '自定义',
    template: '',
    sample: '自己拼，支持 {yyyy}{MM}{dd}{HH}{mm}{ss}{name}{ext}{album}{device}',
    hint: '模板里不写 {name} 时会自动补上原扩展名',
  },
];

/** 认出一个模板属于哪个预设；认不出就是自定义 */
export function presetIdOfNameTemplate(template: string | undefined): NamePreset['id'] {
  const tpl = (template ?? DEFAULT_NAME_TEMPLATE).trim();
  const hit = NAME_PRESETS.find((p) => p.id !== 'custom' && p.template === tpl);
  return hit ? hit.id : 'custom';
}

/** 模板里有没有未知变量。返回第一个未知变量名，没有则返回 null */
export function unknownVarInTemplate(template: string): string | null {
  const known: readonly string[] = TEMPLATE_VARS;
  for (const m of template.matchAll(/\{(\w+)\}/g)) {
    if (!known.includes(`{${m[1]}}`)) return m[1];
  }
  return null;
}

export interface TargetSpec {
  /** NAS 上的根目录（虚拟路径），如 /photo。必须来自服务端 roots 白名单 */
  virtual: string;
  rule: LayoutRule;
  /** rule === 'custom' 时的模板，如 '{yyyy}-{MM}-{dd}' */
  custom?: string;
  /** 是否在根下再插一层设备名，多台手机备份到同一根时靠它隔离 */
  deviceSubdir?: boolean;
  /**
   * 文件名模板。缺省（undefined）用 DEFAULT_NAME_TEMPLATE，
   * 即 `{yyyy}{MM}{dd}_{name}` —— 拍摄日期 + 手机上的原名。
   *
   * 单独一个字段而不是复用 `custom`：`custom` 只管**子目录**。
   * 两者混用会让「按日期分层 `2026/10` + 文件名只留原名」这种最普通的组合
   * 变得没法表达。
   */
  nameTemplate?: string;
}

/**
 * 落点表：一个来源一条规则。
 *
 * `virtual` 在两种语境下含义不同，这一点是**最容易搞混的地方**：
 *   - 在 `platform/storage.ts` 的**本地**存档里，它是**绝对**虚拟路径；
 *   - 在服务端的**家庭配置**里，它是**相对成员默认目录**的子路径
 *     （见 `shared/familyConfig.ts` 顶部的说明）。
 *
 * `deriveTargets()` 负责把后者变成前者。传输队列、`core/queue.ts`、
 * `plan.ts` 里的解析函数**永远只看到绝对路径**，所以它们不需要知道有这回事。
 */
export type TargetMap = Record<string, TargetSpec>;

export interface PlanContext {
  /** 文件名（含扩展名），如 IMG_2049.HEIC */
  fileName: string;
  /** 设备名，deviceSubdir 或模板 {device} 用 */
  deviceName?: string;
  /** 所在相册名，rule === 'album' 时用 */
  albumName?: string;
  /** 拍摄/修改时间；缺省用当前时间 */
  takenAt?: number;
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

/**
 * 单段净化。语义与 server/src/safe-path.js#sanitizeName 对齐：
 * 取分隔符之间的末段 → 剔控制字符 → 折叠连续点 → 去前导点。
 * 额外把 Windows/群晖不接受的字符换成下划线，避免「传上去 DSM 里看不见」。
 */
export function sanitizeSegment(input: string): string {
  const last = String(input ?? '')
    .split(/[/\\]/)
    .filter((s) => s !== '')
    .pop();
  const cleaned = (last ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return '_';
  // 群晖的 ext4 上限 255 字节，UTF-8 中文一字三字节，保守取 80 个字符
  return cleaned.slice(0, 80);
}

/** 规范化虚拟根：必须以 / 开头、无尾斜杠、拒绝 .. */
export function normalizeRoot(virtual: string): string {
  const raw = String(virtual ?? '').trim();
  if (!raw.startsWith('/')) throw new Error(`根目录必须是绝对路径：${virtual}`);
  const segs = raw.split('/').filter((s) => s !== '' && s !== '.');
  if (segs.includes('..')) throw new Error(`根目录不允许包含 ..：${virtual}`);
  return '/' + segs.join('/');
}

function posixJoin(...parts: string[]): string {
  const segs: string[] = [];
  for (const p of parts) {
    for (const s of String(p).split('/')) {
      if (s === '' || s === '.') continue;
      if (s === '..') {
        segs.pop();
        continue;
      }
      segs.push(s);
    }
  }
  return '/' + segs.join('/');
}

/** 应用模板变量。未知的 {xxx} 原样保留，方便用户看出自己拼错了 */
export function applyTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : whole,
  );
}

/**
 * 模板变量表。子目录模板与文件名模板**共用同一份** —— 两处各自算一份的话，
 * 迟早会出现「子目录里的 {album} 是相册名、文件名里的 {album} 是别的」这类漂移。
 */
function pathVars(ctx: PlanContext): Record<string, string> {
  const ts = ctx.takenAt ?? Date.now();
  const d = new Date(ts);
  const name = ctx.fileName;
  const dot = name.lastIndexOf('.');
  return {
    yyyy: String(d.getFullYear()),
    MM: pad2(d.getMonth() + 1),
    dd: pad2(d.getDate()),
    HH: pad2(d.getHours()),
    mm: pad2(d.getMinutes()),
    ss: pad2(d.getSeconds()),
    album: ctx.albumName ?? '未分组',
    device: ctx.deviceName ?? '未知设备',
    name: dot > 0 ? name.slice(0, dot) : name,
    ext: dot > 0 ? name.slice(dot + 1) : '',
  };
}

/**
 * 算出「相对根目录的子目录」，如 '2026/10'。
 * 返回空串表示直接落在根下。
 */
export function resolveSubdir(spec: TargetSpec, ctx: PlanContext): string {
  const vars = pathVars(ctx);
  const layers: string[] = [];

  // 设备层永远在规则层之上：多机备份时先按设备分开，再按日期/相册往下分
  if (spec.deviceSubdir) layers.push(sanitizeSegment(vars.device));

  switch (spec.rule) {
    case 'flat':
      break;
    case 'album':
      layers.push(sanitizeSegment(vars.album));
      break;
    case 'date':
      layers.push(sanitizeSegment(vars.yyyy), sanitizeSegment(vars.MM));
      break;
    case 'custom': {
      const tpl = spec.custom?.trim();
      if (!tpl) throw new Error('自定义规则缺少模板');
      const applied = applyTemplate(tpl, vars);
      const unknown = unknownVarInTemplate(applied);
      if (unknown) throw new Error(`模板里有未知变量：{${unknown}}`);
      for (const seg of applied.split(/[/\\]/)) {
        if (seg.trim() === '') continue;
        layers.push(sanitizeSegment(seg));
      }
      break;
    }
    default: {
      // 穷尽性检查：新增规则类型却忘了在这里处理，编译期就会报错
      const never: never = spec.rule;
      throw new Error(`未知的子目录规则：${String(never)}`);
    }
  }

  return layers.filter((s) => s && s !== '_').join('/');
}

/** 有没有带扩展名。`IMG_2049.HEIC` → true，`IMG_2049` → false */
function hasExtension(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1;
}

/**
 * 算出最终的文件名（含扩展名）。
 *
 * 两条硬约束：
 *   ① **模板没写 `{name}` 时也要保住扩展名。** 用户写 `IMG_{yyyy}{MM}{dd}` 的本意
 *      显然不是「把 jpg 变成没有后缀的文件」，而 NAS 上少一个后缀的后果是
 *      DSM 认不出类型、手机点不开 —— 且没有任何提示。
 *   ② **模板写错不许静默通过。** 拼错的 `{yyy}` 原样留在路径里会变成一个字面量
 *      文件名，用户看到的是「NAS 上多了一堆叫 {yyy} 的目录」，比报错难懂得多。
 */
export function resolveFileName(spec: TargetSpec, ctx: PlanContext): string {
  const tpl = (spec.nameTemplate ?? DEFAULT_NAME_TEMPLATE).trim() || DEFAULT_NAME_TEMPLATE;
  const vars = pathVars(ctx);
  const applied = applyTemplate(tpl, vars);

  const unknown = unknownVarInTemplate(applied);
  if (unknown) throw new Error(`文件名模板里有未知变量：{${unknown}}`);

  const withExt = hasExtension(applied) || !vars.ext ? applied : `${applied}.${vars.ext}`;
  return sanitizeSegment(withExt);
}

/** 完整的 NAS 虚拟路径（服务端 uploads/init 的 remotePath 字段） */
export function resolveRemotePath(spec: TargetSpec, ctx: PlanContext): string {
  const root = normalizeRoot(spec.virtual);
  const sub = resolveSubdir(spec, ctx);
  const file = resolveFileName(spec, ctx);
  return posixJoin(root, sub, file);
}

/** 只算目录部分（目录选择器预览、mkdir、以及「这个源落在哪」的展示都用它） */
export function resolveRemoteDir(spec: TargetSpec, ctx: PlanContext): string {
  const root = normalizeRoot(spec.virtual);
  const sub = resolveSubdir(spec, ctx);
  return posixJoin(root, sub);
}

export function defaultSpec(virtual: string): TargetSpec {
  return { virtual, rule: 'date', deviceSubdir: false };
}

/** 目录选择器里的实时预览文案，和 resolveRemotePath 同源，不会出现两套口径 */
export function previewPath(spec: TargetSpec, ctx: PlanContext): string {
  try {
    return resolveRemotePath(spec, ctx);
  } catch {
    return '路径规则不完整，无法预览';
  }
}
