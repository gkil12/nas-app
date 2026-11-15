import { within, normalizeRelDir, dirVirtual, allowedDirsOf, overlaps, gateway } from '../src/paths.js';
import { hashPassword, verifyPassword, checkPasswordStrength } from '../src/password.js';

/**
 * 路径白名单与口令哈希的单元测试（不需要起服务）。
 *
 *   node test/paths.mjs
 *
 * 这里钉的每一条都是「错了也不报错、但隔离已经失效」的那类问题 ——
 * 所以它们必须在单元测试里被逐一钉死，而不是靠端到端跑一遍「看起来没问题」。
 */

let pass = 0;
const failed = [];
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? `   ${detail}` : ''}`);
  } else {
    failed.push(name);
    console.log(`  ✗ ${name}${detail ? `   ${detail}` : ''}`);
  }
}
const section = (t) => console.log(`\n${t}`);

/** 期望抛错，并核对 code */
function throwsCode(fn, code) {
  try {
    fn();
    return false;
  } catch (e) {
    return e.code === code;
  }
}

const ROOT = '/chunchu';
const dev = (dirs) => ({ kind: 'device', dirs });

section('1 · within：按路径段包含（前缀陷阱）');
{
  check('子路径命中', within('/chunchu/孩子/a.jpg', '/chunchu/孩子') === true);
  check('自己命中自己', within('/chunchu/孩子', '/chunchu/孩子') === true);
  // 这一条是整个隔离模型的命门：用字符串前缀比对，`孩子2` 会被当成 `孩子` 的子目录，
  // 「孩子2」这个成员就能写到「孩子」的目录里，而且全程不报错。
  check('★ 前缀陷阱：/chunchu/孩子2 不在 /chunchu/孩子 内', within('/chunchu/孩子2', '/chunchu/孩子') === false);
  check('★ 前缀陷阱：/chunchu2 不在 /chunchu 内', within('/chunchu2', '/chunchu') === false);
  check('兄弟目录不算子目录', within('/chunchu/爸爸', '/chunchu/孩子') === false);
  check('根包含一切', within('/chunchu/孩子/a.jpg', '/') === true);
  check('父目录不在子目录内', within('/chunchu', '/chunchu/孩子') === false);
  check('尾斜杠被归一化', within('/chunchu/孩子/', '/chunchu/孩子') === true);
  check('非绝对路径一律不命中', within('chunchu/孩子', ROOT) === false);
  check('空值不命中', within(null, ROOT) === false && within(undefined, ROOT) === false);
}

section('2 · normalizeRelDir：相对目录规范化');
{
  check('空串 = 根目录本身', normalizeRelDir('') === '');
  check('. = 根目录本身', normalizeRelDir('.') === '');
  check('/ = 根目录本身', normalizeRelDir('/') === '');
  check('去掉空白', normalizeRelDir('  孩子  ') === '孩子');
  check('多级保留', normalizeRelDir('共享/孩子') === '共享/孩子');
  check('折叠重复斜杠', normalizeRelDir('a//b') === 'a/b');
  check('去掉尾斜杠', normalizeRelDir('孩子/') === '孩子');
  check('反斜杠也当分隔符', normalizeRelDir('共享\\孩子') === '共享/孩子');
  check('绝对路径被拒', throwsCode(() => normalizeRelDir('/etc'), 'BAD_DIR'));
  check('.. 被拒', throwsCode(() => normalizeRelDir('../x'), 'BAD_DIR'));
  // 中段 .. 同样要拒：它虽然可能被 normalize 抵消掉，但出现在配置里就是意图不明
  check('中段 .. 被拒', throwsCode(() => normalizeRelDir('a/../b'), 'BAD_DIR'));
  check('.. 单段被拒', throwsCode(() => normalizeRelDir('..'), 'BAD_DIR'));
}

section('3 · dirVirtual / allowedDirsOf');
{
  check('根 + 相对目录', dirVirtual(ROOT, '孩子') === '/chunchu/孩子');
  check('相对目录为空 = 根本身', dirVirtual(ROOT, '') === ROOT);
  check('根带尾斜杠也归一化', dirVirtual('/chunchu/', '孩子') === '/chunchu/孩子');

  check('主令牌 = 根内全量', JSON.stringify(allowedDirsOf({ kind: 'root' }, ROOT)) === '["/chunchu"]');
  check('管理员会话 = 根内全量', JSON.stringify(allowedDirsOf({ kind: 'admin' }, ROOT)) === '["/chunchu"]');
  check(
    '成员按分配展开',
    JSON.stringify(allowedDirsOf(dev(['孩子', '共享/孩子']), ROOT)) === '["/chunchu/孩子","/chunchu/共享/孩子"]',
  );
  check('老成员 [""] = 根内全量', JSON.stringify(allowedDirsOf(dev(['']), ROOT)) === '["/chunchu"]');
  // 「没分配」必须是空集。空集不是「不限」，是「什么都没给」——
  // 这一格写错就是给所有新成员发了全根通行证。
  check('★ 未分配 = 空集', JSON.stringify(allowedDirsOf(dev([]), ROOT)) === '[]');
  check('dirs 缺失 = 空集', JSON.stringify(allowedDirsOf({ kind: 'device' }, ROOT)) === '[]');
}

section('4 · gateway：三道闸的前两道');
{
  check('成员在分配目录内放行', gateway('/chunchu/孩子/照片/a.jpg', dev(['孩子']), [{ virtual: ROOT }]).dir === '/chunchu/孩子');
  check(
    '★ 前缀陷阱在闸上同样拦住',
    throwsCode(() => gateway('/chunchu/孩子2/照片/a.jpg', dev(['孩子']), [{ virtual: ROOT }]), 'OUT_OF_MEMBER_DIR'),
  );
  check('兄弟成员目录被拦', throwsCode(() => gateway('/chunchu/爸爸/a.jpg', dev(['孩子']), [{ virtual: ROOT }]), 'OUT_OF_MEMBER_DIR'));
  check('未分配一律拒绝', throwsCode(() => gateway('/chunchu/a.jpg', dev([]), [{ virtual: ROOT }]), 'NO_DIR_ASSIGNED'));
  check('根外被拦', throwsCode(() => gateway('/other/a.jpg', dev(['孩子']), [{ virtual: ROOT }]), 'OUT_OF_ROOT'));
  // 坏值在**读取**路径上只跳过自己（fail-closed：不授予权限，也不让请求 500）。
  // 写入路径（PUT /users/:id/dirs）那边则是直接 400 —— 那边要告诉管理员「你填错了」。
  check(
    '★ 坏目录只跳过自己，不给权限也不 500',
    throwsCode(() => gateway('/chunchu/a.jpg', dev(['../']), [{ virtual: ROOT }]), 'NO_DIR_ASSIGNED'),
  );
  check(
    '坏目录与好目录混在一起时，好目录照常生效',
    gateway('/chunchu/孩子/a.jpg', dev(['../', '孩子']), [{ virtual: ROOT }]).dir === '/chunchu/孩子',
  );
  // 同时命中两个分配目录时取更具体的那个：落点的「默认目录」判定依赖这一点
  check(
    '最长匹配优先',
    gateway('/chunchu/共享/孩子/a.jpg', dev(['共享', '共享/孩子']), [{ virtual: ROOT }]).dir === '/chunchu/共享/孩子',
  );
  check('老成员 [""] 在根内任意位置放行', gateway('/chunchu/任意/深/a.jpg', dev(['']), [{ virtual: ROOT }]).dir === ROOT);
  check('没有根可用时报 500', throwsCode(() => gateway('/chunchu/a.jpg', dev(['x']), []), 'NO_ROOTS'));
}

section('5 · overlaps：嵌套冲突');
{
  check('同一成员自嵌套', overlaps('/chunchu/爸爸', '/chunchu/爸爸/照片') === true);
  check('反向嵌套', overlaps('/chunchu/爸爸/照片', '/chunchu/爸爸') === true);
  check('★ 名字前缀相同但不同目录不算嵌套', overlaps('/chunchu/爸爸', '/chunchu/爸爸2') === false);
  check('互不相干', overlaps('/chunchu/孩子', '/chunchu/爸爸') === false);
}

section('6 · 口令哈希');
{
  const stored = hashPassword('123456');
  check('哈希不含明文', !stored.includes('123456'), stored.slice(0, 24) + '…');
  check('参数自带（可平滑调参）', stored.startsWith('scrypt$'));
  check('正确口令通过', verifyPassword('123456', stored) === true);
  check('错误口令不通过', verifyPassword('123457', stored) === false);
  check('空口令不通过', verifyPassword('', stored) === false);
  check('同口令两次哈希不同（盐随机）', hashPassword('123456') !== hashPassword('123456'));
  // 坏记录必须表现为「密码不对」，而不是把登录接口打成 500
  check('空存储返回 false', verifyPassword('x', '') === false);
  check('垃圾字符串返回 false', verifyPassword('x', 'not-a-hash') === false);
  check('算法名不符返回 false', verifyPassword('x', 'bcrypt$16384$8$1$AAAA$BBBB') === false);
  // 存储里的参数属于「可能被人改过」的输入：给它一个离谱的 N 不该把内存吃光
  check('参数越界返回 false', verifyPassword('x', 'scrypt$1073741824$8$1$AAAA$BBBB') === false);

  check('强度：空', checkPasswordStrength('') !== null);
  check('强度：太短', checkPasswordStrength('12345') !== null);
  check('强度：6 位通过', checkPasswordStrength('123456') === null);
  check('强度：超长被拒', checkPasswordStrength('x'.repeat(129)) !== null);
}

console.log(`\n${'─'.repeat(56)}`);
console.log(`通过 ${pass} / ${pass + failed.length}`);
if (failed.length) {
  console.log('\n失败用例：');
  for (const f of failed) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过。');
