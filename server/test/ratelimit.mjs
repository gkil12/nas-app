/**
 * 限速器的纯逻辑测试。
 *
 * 单独成文件的原因与项目一贯的分层一致：`ratelimit.js` 不读环境、不碰网络，
 * 时间由调用方传入，所以能对着真时间轴把边界全钉住 —— 而上层（HTTP 429、
 * Retry-After 头）留给 e2e，那里才有真实的请求链路。
 */
import { createFailureLimiter } from '../src/ratelimit.js';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);

function run() {
  section('认证失败限速器');

  // —— 阈值与窗口 ——
  {
    const L = createFailureLimiter({ maxFailures: 3, windowMs: 1000, lockMs: 5000 });
    check('初始不封锁', L.blockedFor('a', 0) === 0);
    check('第 1 次失败不进封锁', L.fail('a', 0) === 0);
    check('第 2 次失败不进封锁', L.fail('a', 10) === 0);
    check('第 3 次失败达到阈值 → 封锁', L.fail('a', 20) === 5000, 'lockMs=5000');
    check('封锁中 blockedFor 返回剩余毫秒', L.blockedFor('a', 20) === 5000);
    check('封锁中剩余时间随 now 递减', L.blockedFor('a', 2020) === 3000, `剩余 3000，实得 ${L.blockedFor('a', 2020)}`);
    check('封锁到期后放行', L.blockedFor('a', 20 + 5000) === 0);
  }

  // —— 不同来源互不牵连 ——
  {
    const L = createFailureLimiter({ maxFailures: 2, windowMs: 1000, lockMs: 1000 });
    L.fail('a', 0);
    L.fail('a', 0);
    check('a 被封锁', L.blockedFor('a', 1) > 0);
    check('b 不受 a 影响', L.blockedFor('b', 1) === 0 && L.fail('b', 1) === 0);
  }

  // —— 滑动窗口：窗口外的失败自动丢弃 ——
  {
    const L = createFailureLimiter({ maxFailures: 3, windowMs: 1000, lockMs: 60_000 });
    L.fail('a', 0);
    L.fail('a', 100);
    // 第三次放在 1500 —— 此时 0 与 100 都已滑出 1000ms 窗口
    check('窗口外的失败不累计（滑动而非分桶）', L.fail('a', 1500) === 0, '不应达到 3 次阈值');
  }

  // —— 成功清零 ——
  {
    const L = createFailureLimiter({ maxFailures: 3, windowMs: 1000, lockMs: 5000 });
    L.fail('a', 0);
    L.fail('a', 0);
    L.succeed('a');   // 用户这次输对了
    check('成功之后失败计数清零', L.fail('a', 1) === 0 && L.fail('a', 1) === 0 && L.fail('a', 1) !== 0, '需再攒满 3 次才封锁');
  }

  // —— 封锁期内重复失败不续期 ——
  {
    const L = createFailureLimiter({ maxFailures: 2, windowMs: 1000, lockMs: 5000 });
    L.fail('a', 0);
    L.fail('a', 0);           // 触发封锁，lockedUntil = 5000
    const again = L.fail('a', 1000);
    check('封锁期内再失败不延长封锁', again === 4000, `剩余 4000，实得 ${again}`);
    check('封锁时刻未被推后', L.blockedFor('a', 1000) === 4000);
  }

  // —— 内存上限保护 ——
  {
    const L = createFailureLimiter({ maxFailures: 5, windowMs: 1000, lockMs: 1000, maxKeys: 4 });
    for (let i = 0; i < 10; i++) L.fail(`ip-${i}`, 0);
    check('来源数超过上限时整体清空，不会无限增长', L.size <= 4, `size=${L.size}`);
  }

  // —— 阈值来自配置：默认值必须宽松到不会误伤家庭用户 ——
  {
    const L = createFailureLimiter();
    let locked = false;
    for (let i = 0; i < 19; i++) if (L.fail('a', i) !== 0) locked = true;
    check('默认阈值下 19 次失败仍未封锁（留给手滑的用户）', !locked);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'─'.repeat(56)}`);
  console.log(`通过 ${results.length - failed.length} / ${results.length}`);
  if (failed.length) {
    console.log('\n失败用例：');
    for (const f of failed) console.log(`  ✗ ${f.name}`);
    process.exit(1);
  }
  console.log('全部通过。');
}

run();
