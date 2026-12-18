/**
 * 通配符匹配 —— 用于 M7 的「排除目录」。
 *
 * 支持三个记号，够用且不会有人写错：
 *   `*`   匹配一段路径内的任意字符（不跨 `/`）
 *   `?`   匹配单个字符（不跨 `/`）
 *   `**`  匹配任意层级（跨 `/`）
 *
 * 为什么不用正则让用户直接写：正则能表达的东西太多，
 * 而「排除 Android/data」这种事配错一个字符的后果是**某次备份静默漏掉一堆文件**，
 * 且不会报错。限定成三个记号，出错的表面积小得多。
 *
 * 大小写：**不敏感**。Android 的路径实际区分大小写，但用户记不住
 * `Android/data` 是不是全大写 —— 而这里放宽的代价极小（排除规则是用户自己写的）。
 */

/**
 * 把 glob 编译成正则。
 *
 * 一个容易写错的点：`**` 后面紧跟斜杠时，要把那个斜杠一起吃掉，
 * 否则 `**` 加 `斜杠` 加 `x` 这种写法匹配不到位于根部的 `x` ——
 * 而用户写它的意思恰恰是「不管在哪儿」。
 */
export function globToRegExp(pattern: string): RegExp {
  let re = '';
  let i = 0;
  const p = pattern;

  while (i < p.length) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        // `**` 后面紧跟斜杠时，把斜杠一起吃掉，让「双星号 + 斜杠 + x」也能匹配根部的 x
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

const cache = new Map<string, RegExp>();

function compiled(pattern: string): RegExp {
  let r = cache.get(pattern);
  if (!r) {
    r = globToRegExp(pattern);
    // 规则数量是人手写的个位数，缓存不会失控
    if (cache.size > 500) cache.clear();
    cache.set(pattern, r);
  }
  return r;
}

/** 单个 pattern 是否命中。裸 `Android/data` 会按「路径里任意一段窗口」来试 */
export function matchGlob(pattern: string, target: string): boolean {
  const pat = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!pat) return false;
  const t = String(target ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!t) return false;

  const re = compiled(pat);
  if (re.test(t)) return true;

  const segments = t.split('/');

  // 单段规则（`node_modules`、`.thumbnails`、`.git`、`LOST.DIR`）：
  // 用户写它时的意思是「路径里**任何一层**叫这个名字」，而不是「整条路径恰好等于它」。
  // 不这么解释的话，`DEFAULT_EXCLUDES` 里那几条裸目录名对嵌套路径**全是死规则** ——
  // 规则写着、测着都像是对的，实际一个都没生效。
  if (!pat.includes('/')) {
    // 带通配符的单段规则（`*.jpg`）保持严格语义：
    // 它表达的是「这一整条路径」，扩展成「任意一层」会把 `sub/a.jpg` 也吃掉，
    // 而写 `*.jpg` 的人多半没想连子目录一起排除
    if (/[*?]/.test(pat)) return false;
    return segments.some((s) => re.test(s));
  }

  // 多段规则：在路径里**任意位置**出现都算。
  // 「排除 Android/data」要能命中 `a/Android/data/x`，而不只是以它结尾的路径。
  // `**` 参与的规则不做这层扫描 —— 它本来就能匹配整条路径，
  // 而按「定长窗口」去扫会把段数算错。
  if (pat.includes('**')) return false;
  const need = pat.split('/').length;
  for (let i = 0; i + need <= segments.length; i += 1) {
    if (re.test(segments.slice(i, i + need).join('/'))) return true;
  }
  return false;
}

/** 任意一条命中即排除 */
export function matchesAny(patterns: readonly string[], target: string): boolean {
  return patterns.some((p) => p && !p.startsWith('#') && matchGlob(p, target));
}

/** 命中哪一条规则。UI 上要显示「因为命中了 X 所以跳过」，否则用户不知道为什么少了文件 */
export function matchedPattern(patterns: readonly string[], target: string): string | null {
  for (const p of patterns) {
    if (!p || p.startsWith('#')) continue;
    if (matchGlob(p, target)) return p;
  }
  return null;
}
