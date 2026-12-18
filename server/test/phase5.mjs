import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * 阶段 5 端到端验收：一次性邀请码。
 *
 *   node test/phase5.mjs
 *
 * 覆盖：
 *   A 签发（码的形状、字母表、scope、TTL 夹取、成员不存在）
 *   B 兑换（一次性、大小写/分隔符归一、签出的令牌真能用、scope 跟着走）
 *   C 过期（直接把库里的 expires_at 改到过去 —— 这是唯一能测出过期的办法）
 *   D 撤销（未用的可撤，已用的不可撤）
 *   E 列表形状（四态、remainMs、不含完整码）
 *   F 权限（设备令牌不能签发/看列表；管理员会话可以）
 *   G 限速（独立实例 + NAS_AUTH_FAIL_LIMIT=3 —— 免得污染主实例的 IP 计数）
 *
 * 与 phase1 一样真起服务、真写磁盘、真改库。
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(SERVER_DIR, 'data-test-phase5');
const DATA_DIR_RL = path.join(SERVER_DIR, 'data-test-phase5-rl');

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function bootServer({ dir, extraEnv = {} }) {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'storage'), { recursive: true });
  const port = await pickPort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NAS_DATA_DIR: dir,
      NAS_PORT: String(port),
      NAS_HOST: '127.0.0.1',
      NAS_CONFIG: path.join(dir, 'no-such-config.json'),
      NAS_ROOTS: `/volume1:${path.join(dir, 'storage')}`,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    try {
      child.kill();
    } catch {}
    await Promise.race([exited, sleep(3000)]);
  };

  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${base}/api/v1/ping`);
      if (r.ok) {
        const root = (await fsp.readFile(path.join(dir, 'token.txt'), 'utf8')).trim();
        return { base, root, child, dir, log: () => log, kill };
      }
    } catch {}
    await sleep(100);
  }
  await kill();
  throw new Error(`服务启动失败：\n${log}`);
}

let S = null;
const call = (token, p, opt = {}) =>
  fetch(S.base + p, {
    ...opt,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opt.headers || {}) },
  });
const jb = async (r) => {
  try {
    return await r.json();
  } catch {
    return null;
  }
};
const get = async (t, p) => {
  const r = await call(t, p);
  return { status: r.status, body: await jb(r) };
};
const post = async (t, p, body) => {
  const r = await call(t, p, { method: 'POST', body: JSON.stringify(body ?? {}) });
  return { status: r.status, body: await jb(r) };
};
const del = async (t, p) => {
  const r = await call(t, p, { method: 'DELETE' });
  return { status: r.status, body: await jb(r) };
};
/** 免鉴权的调用（redeem 是公开端点） */
const postOpen = async (p, body) => {
  const r = await fetch(S.base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, body: await jb(r) };
};

/**
 * 直接把库里的某把邀请码的有效期改到过去。
 *
 * 为什么必须改库：TTL 的最小值是 5 分钟（`clampTtl` 刻意夹住，
 * 免得有人签出一把活一天的码），测试不可能等。而这正是「过期」这条
 * 分支唯一能被真正执行到的办法 —— 靠 await sleep 去测等于不测。
 */
function forceExpireInvite(codePrefix) {
  const db = new DatabaseSync(path.join(DATA_DIR, 'meta.db'));
  try {
    const r = db
      .prepare('UPDATE invites SET expires_at = ? WHERE code_prefix = ?')
      .run(Date.now() - 60_000, codePrefix);
    return r.changes;
  } finally {
    db.close();
  }
}

async function main() {
  S = await bootServer({ dir: DATA_DIR });
  const root = S.root;

  /* ─────────── A 签发 ─────────── */
  section('A 签发邀请码');

  const u = await post(root, '/api/v1/users', { name: '小姨' });
  const uid = u.body.user?.id ?? u.body.id;
  check('建出一个成员', Boolean(uid), `id=${uid}`);

  const inv = await post(root, '/api/v1/family/invite', { userId: uid });
  check('签发返回 201', inv.status === 201, `status=${inv.status}`);
  const body = inv.body;
  check('返回分组的 code（4 组 × 4 位）', /^[^-]{4}(-[^-]{4}){3}$/.test(body.code ?? ''), body.code);
  check('同时返回不带分隔符的 rawCode', /^[^-]{16}$/.test(body.rawCode ?? ''), body.rawCode);
  check('★ code 去掉横线就是 rawCode', String(body.code).replace(/-/g, '') === body.rawCode);
  check(
    '★ 码里不含形近字符 O / I / L / U',
    !/[OILU]/.test(body.rawCode ?? 'x'),
    body.rawCode,
  );
  // 字母表本身要锁：`% 32` 只有长度整除 256 时才均匀，
  // 而「去掉 0/O/1/I/L」那种更直觉的写法只有 31 个字符，会让前 8 位概率翻倍。
  check(
    '★ 码的字符全部落在 Crockford 字母表内（含 0 与 1）',
    /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{16}$/.test(body.rawCode ?? ''),
    body.rawCode,
  );
  check('绑定了成员', body.userId === uid && body.memberName === '小姨');
  check('默认 scope 是 full', body.scope === 'full');
  check('有效期是默认 30 分钟', body.ttlMs === 30 * 60_000, `ttlMs=${body.ttlMs}`);
  check('expiresAt 在未来', body.expiresAt > Date.now());
  check('提醒文案里说明了「只能用一次」', /只能用一次/.test(body.warning ?? ''));

  const badScope = await post(root, '/api/v1/family/invite', { userId: uid, scope: 'admin' });
  check('★ scope=admin 被拒（邀请码不能签管理凭据）', badScope.status === 400, `status=${badScope.status}`);
  const badScope2 = await post(root, '/api/v1/family/invite', { userId: uid, scope: 'root' });
  check('scope 只认 read/upload/full', badScope2.status === 400 && badScope2.body?.code === 'BAD_SCOPE');

  const noUser = await post(root, '/api/v1/family/invite', { userId: 'no-such-member' });
  check('成员不存在 → 404', noUser.status === 404 && noUser.body?.code === 'MEMBER_NOT_FOUND');

  const tinyTtl = await post(root, '/api/v1/family/invite', { userId: uid, ttlMs: 1 });
  check('★ TTL 太短被夹到最小 5 分钟', tinyTtl.body?.ttlMs === 5 * 60_000, `ttlMs=${tinyTtl.body?.ttlMs}`);
  const hugeTtl = await post(root, '/api/v1/family/invite', { userId: uid, ttlMs: 40 * 24 * 3600_000 });
  check('★ TTL 太长被夹到最大 7 天', hugeTtl.body?.ttlMs === 7 * 24 * 3600_000, `ttlMs=${hugeTtl.body?.ttlMs}`);

  /* ─────────── B 兑换 ─────────── */
  section('B 兑换（一次性）');

  const ok = await postOpen('/api/v1/family/invite/redeem', {
    code: body.rawCode,
    deviceName: '小姨的手机',
    platform: 'android',
  });
  check('兑换返回 201', ok.status === 201, `status=${ok.status}`);
  check('拿到令牌', Boolean(ok.body?.token));
  check('令牌前缀与列表一致', ok.body?.tokenPrefix === ok.body?.token?.slice(0, 8));
  check('归属是邀请指定的成员', ok.body?.userId === uid && ok.body?.memberName === '小姨');
  check('scope 跟着邀请码', ok.body?.scope === 'full');
  check('提示令牌只显示一次', /只显示这一次/.test(ok.body?.warning ?? ''));

  const kidTok = ok.body.token;

  // 这把令牌真能用，而且**是副模式**（不是管理员）
  const info = await get(kidTok, '/api/v1/family/info');
  check('★ 兑换出的令牌能通过鉴权', info.status === 200, `status=${info.status}`);
  check('★ 它是副模式（guest）', info.body?.mode === 'guest');
  check('★ 它知道自己属于谁', info.body?.member?.name === '小姨');
  check('★ 它拿不到主令牌的视角（member 不为 null）', info.body?.member !== null);

  const kidTokens = await get(kidTok, '/api/v1/tokens');
  check('★ 副模式看不到令牌列表（403）', kidTokens.status === 403, `status=${kidTokens.status}`);

  const again = await postOpen('/api/v1/family/invite/redeem', { code: body.rawCode });
  check('★ 同一个码第二次兑换被拒（INVITE_USED）', again.status === 409 && again.body?.code === 'INVITE_USED');

  // 归一化：小写 + 带横线（就是给人看的那种写法）也该能过
  const inv2 = await post(root, '/api/v1/family/invite', { userId: uid, scope: 'upload' });
  const messy = await postOpen('/api/v1/family/invite/redeem', {
    code: `  ${String(inv2.body.code).toLowerCase()}  `,
    deviceName: '小姨的旧手机',
  });
  check('★ 小写 + 带横线 + 前后空格也能兑换', messy.status === 201, `status=${messy.status}`);
  check('scope=upload 的邀请签出 upload 令牌', messy.body?.scope === 'upload');

  // upload 令牌：能上传、不能删 —— 证明 scope 真的生效了（不是只回显一下）
  const uploadOnly = messy.body.token;
  const mk = await post(uploadOnly, '/api/v1/fs/mkdir', { parent: '/volume1', name: 'x' });
  check('★ upload 令牌不能建目录（SCOPE_UPLOAD_ONLY）', mk.status === 403 && mk.body?.code === 'SCOPE_UPLOAD_ONLY', `status=${mk.status} code=${mk.body?.code}`);

  const badFmt = await postOpen('/api/v1/family/invite/redeem', { code: 'abc' });
  check('码格式不对 → 400 BAD_CODE', badFmt.status === 400 && badFmt.body?.code === 'BAD_CODE');
  const notFound = await postOpen('/api/v1/family/invite/redeem', { code: 'ZZZZZZZZZZZZZZZZ' });
  check('码不存在 → 404 INVITE_NOT_FOUND', notFound.status === 404 && notFound.body?.code === 'INVITE_NOT_FOUND');
  const mixed = await postOpen('/api/v1/family/invite/redeem', { code: 'OOOOOOOOOOOOOOOO' });
  check('字母表外的字符（O/0/1/I/L）被格式校验拦掉 → BAD_CODE', mixed.status === 400 && mixed.body?.code === 'BAD_CODE', `status=${mixed.status} code=${mixed.body?.code}`);
  // 反证：全是合法字符的一组 16 位，应当走到「找不到」而不是「格式不对」——
  // 否则「格式校验」把「不存在」也一起吞了，两种错误就再也分不出来
  const legalShape = await postOpen('/api/v1/family/invite/redeem', { code: 'AAAAAAAAAAAAAAAA' });
  check('合法字符但不存在 → 404（不是 400）', legalShape.status === 404 && legalShape.body?.code === 'INVITE_NOT_FOUND');

  /* ─────────── C 过期 ─────────── */
  section('C 过期');

  const inv3 = await post(root, '/api/v1/family/invite', { userId: uid });
  const n = forceExpireInvite(inv3.body.codePrefix);
  check('已把库里的有效期改到过去', n === 1, `changes=${n}`);
  const expired = await postOpen('/api/v1/family/invite/redeem', { code: inv3.body.rawCode });
  check('★ 过期码兑换被拒（INVITE_EXPIRED，410）', expired.status === 410 && expired.body?.code === 'INVITE_EXPIRED', `status=${expired.status} code=${expired.body?.code}`);

  /* ─────────── D 撤销 ─────────── */
  section('D 撤销');

  const inv4 = await post(root, '/api/v1/family/invite', { userId: uid });
  const revoke = await del(root, `/api/v1/family/invites/${inv4.body.id}`);
  check('撤销未用的码 → 200', revoke.status === 200 && revoke.body?.ok === true, `status=${revoke.status}`);
  const afterRevoke = await postOpen('/api/v1/family/invite/redeem', { code: inv4.body.rawCode });
  check('★ 撤销后的码兑换被拒（INVITE_REVOKED）', afterRevoke.status === 410 && afterRevoke.body?.code === 'INVITE_REVOKED');

  const revokeUsed = await del(root, `/api/v1/family/invites/${body.id}`);
  check('★ 已兑换的码不可撤销（404）', revokeUsed.status === 404, `status=${revokeUsed.status}`);
  const revokeGhost = await del(root, '/api/v1/family/invites/no-such-id');
  check('撤销不存在的码 → 404', revokeGhost.status === 404);

  /* ─────────── E 列表 ─────────── */
  section('E 邀请列表');

  const list = await get(root, '/api/v1/family/invites');
  check('列表 200', list.status === 200, `status=${list.status}`);
  const rows = list.body?.invites ?? [];
  check('列表里有记录', rows.length >= 4, `count=${rows.length}`);

  const byId = (id) => rows.find((r) => r.id === id);
  check('★ 已兑换的那把状态是 used', byId(body.id)?.status === 'used');
  check('★ 已过期的状态是 expired', byId(inv3.body.id)?.status === 'expired');
  check('★ 已撤销的状态是 revoked', byId(inv4.body.id)?.status === 'revoked');
  check('★ 还有一把是 active（tinyTtl 那把）', rows.some((r) => r.status === 'active'));
  check('★ 列表里不含完整码（只存哈希，拿不出来）', rows.every((r) => r.code === undefined && r.rawCode === undefined));
  check('每行都有 codePrefix（对号用）', rows.every((r) => typeof r.codePrefix === 'string' && r.codePrefix.length === 4));
  check('每行都有成员名', rows.every((r) => typeof r.memberName === 'string'));
  const act = rows.find((r) => r.status === 'active');
  check('active 的 remainMs 是正数且不超过 TTL', act ? act.remainMs > 0 && act.remainMs <= 7 * 24 * 3600_000 : false, `remainMs=${act?.remainMs}`);
  check('used 的 remainMs 不参与倒计时（usedAt 有值）', byId(body.id)?.usedAt > 0);
  check('计数里 active 至少 1', list.body?.active >= 1, `active=${list.body?.active}`);

  /* ─────────── F 权限 ─────────── */
  section('F 权限');

  const kidInvite = await post(kidTok, '/api/v1/family/invite', { userId: uid });
  check('★ 设备令牌不能签发邀请码（ROOT_ONLY）', kidInvite.status === 403 && kidInvite.body?.code === 'ROOT_ONLY', `status=${kidInvite.status} code=${kidInvite.body?.code}`);
  const kidList = await get(kidTok, '/api/v1/family/invites');
  check('★ 设备令牌不能看邀请列表（403）', kidList.status === 403, `status=${kidList.status}`);

  // 管理员会话要能签发（requireRoot 的 admin 分支）
  await post(root, '/api/v1/admin/password', { password: '246813' });
  const login = await post(root, '/api/v1/admin/login', { password: '246813' });
  const sess = login.body?.token;
  check('拿到管理员会话令牌', Boolean(sess) && login.body?.kind === 'admin');
  const sessInvite = await post(sess, '/api/v1/family/invite', { userId: uid, scope: 'read' });
  check('★ 管理员会话能签发邀请码', sessInvite.status === 201, `status=${sessInvite.status}`);
  const sessList = await get(sess, '/api/v1/family/invites');
  check('★ 管理员会话能看邀请列表', sessList.status === 200);

  // 邀请码不能是「永久凭据」：签出的令牌本身没有 expires_at（设备令牌就该长期有效），
  // 但邀请码的**可兑换窗口**必须是短的 —— 上面 tinyTtl/默认 30 分钟已验。
  check('邀请码窗口与令牌寿命是两件事（码 30 分钟，令牌长期）', typeof body.expiresAt === 'number' && ok.body?.expiresAt === undefined);

  /* ─────────── G 限速（独立实例） ─────────── */
  section('G 限速（独立实例，阈值 3）');

  const S1 = S;
  S = await bootServer({ dir: DATA_DIR_RL, extraEnv: { NAS_AUTH_FAIL_LIMIT: '3', NAS_AUTH_LOCK: '8000' } });
  try {
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await postOpen('/api/v1/family/invite/redeem', { code: 'ZZZZZZZZZZZZZZZZ' }));
    check('前 3 次错码是 404', codes.slice(0, 3).every((c) => c.status === 404), codes.map((c) => c.status).join(','));
    check('★ 第 4 次起被限速（429）', codes[3].status === 429, `status=${codes[3].status}`);
    check('429 带 retryAfter 提示', Number(codes[3].body?.retryAfter ?? codes[3].body?.error?.retryAfter) > 0 || /秒后再试/.test(JSON.stringify(codes[3].body)));
  } finally {
    await S.kill();
    S = S1;
  }

  await S.kill();
  await fsp.rm(DATA_DIR_RL, { recursive: true, force: true });

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n通过 ${pass}/${results.length}${fail ? `，失败 ${fail}` : ''}`);
  if (fail) {
    console.log('失败项：');
    for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ ${r.name}`);
    console.log('\n服务端日志尾部：');
    console.log(S.log().split('\n').slice(-25).join('\n'));
    // 失败时**保留现场**：邀请码这类东西出问题时，库里的 used_at / expires_at
    // 是唯一能说明「到底哪一步没按预期走」的证据，删掉就再也复现不了了。
    console.log(`\n现场保留在 ${DATA_DIR}`);
    process.exitCode = 1;
    return;
  }
  const gone = await fsp
    .rm(DATA_DIR, { recursive: true, force: true })
    .then(() => true)
    .catch((e) => {
      console.log(`⚠️ 现场没删掉（${e?.code || e?.message}），留在 ${DATA_DIR}`);
      return false;
    });
  console.log(gone ? '全部通过，测试数据已清理。' : '全部通过，但现场未清理干净。');
}

main().catch(async (e) => {
  console.error(e);
  if (S) await S.kill().catch(() => {});
  process.exitCode = 1;
});
