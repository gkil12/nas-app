#!/usr/bin/env node
/**
 * 运维小工具：不启服务就能做这些事
 *   node src/cli.js init     从模板生成 config.json（Docker 部署前先跑一次）
 *   node src/cli.js check    根目录映射自检（挂载、权限、空间）
 *   node src/cli.js mounts   按配置生成 docker-compose 的 volumes 片段
 *   node src/cli.js roots    打印虚拟路径 ↔ 磁盘路径对照、配额与 TLS 状态
 *   node src/cli.js token [list|new <名字>|revoke <id|前缀>|rotate <id|前缀>|restore <id|前缀>]
 *   node src/cli.js user  [list|new <名字>|rename <id|前缀> <名字>|rm <id|前缀>]
 *   node src/cli.js fsck     完整性巡检：抽样回算归档 sha256（--all 全量，--limit=N 抽样条数）
 *   node src/cli.js backup   用 VACUUM INTO 备份元数据库（目标路径可选）
 *
 * `token` 不带子命令时打印**主令牌**（App 配对用）。
 *
 * config.js 是**按需加载**的，故意不放在文件顶层 import：
 * 配置一旦坏掉（最典型是 config.json 被 Docker 建成了同名目录），config.js 会拒绝求值，
 * 若这里静态 import，连用来救场的 `init` 都会一起崩 —— 那就没救了。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cmd = process.argv[2] || 'check';

const fmt = (n) => {
  if (n === null || n === undefined) return '未知';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i >= 3 ? 2 : 0)} ${u[i]}`;
};

const when = (ms) => (ms ? new Date(ms).toLocaleString('sv-SE') : '—');

if (cmd === 'init') {
  const target = process.env.NAS_CONFIG || path.join(SERVER_DIR, 'config.json');
  const example = path.join(SERVER_DIR, 'config.example.json');

  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    console.error(
      `${target} 是一个目录，不是文件。\n` +
        `  这通常是 compose 挂了不存在的 config.json，被 Docker 自动建成了空目录。\n` +
        `  确认它确实是空的之后删掉，再重跑本命令：\n` +
        `    rmdir "${target}" && node src/cli.js init`,
    );
    process.exit(1);
  }
  if (fs.existsSync(target)) {
    console.log(`${target} 已存在，未覆盖。要重新生成请先自行备份并删除它。`);
    process.exit(0);
  }
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    console.error(`目录不存在：${dir}\n  请确认路径是否正确，或先创建该目录。`);
    process.exit(1);
  }
  if (!fs.existsSync(example)) {
    console.error(`模板不存在：${example}`);
    process.exit(1);
  }
  fs.copyFileSync(example, target);
  console.log(`已生成 ${target}`);
  console.log('  按你的真实环境改 roots，然后：');
  console.log('    node src/cli.js check          # 本地复核映射');
  console.log('    sudo docker compose up -d      # 重启容器');
} else {
  const { config } = await import('./config.js');
  const { checkRoots, renderReport } = await import('./selfcheck.js');

  if (cmd === 'check') {
    const report = await checkRoots(config.roots, config.dataDir);
    console.log(renderReport(report));
    const bad = report.roots.some((r) => r.level !== 'ok') || !report.dataWritable;
    process.exit(bad ? 1 : 0);
  } else if (cmd === 'mounts') {
    const report = await checkRoots(config.roots, config.dataDir);
    const p = (s) => String(s).replace(/\\/g, '/');
    console.log('# 粘到 docker-compose.yml 的 services.<name>.volumes 下');
    console.log('    volumes:');
    console.log(`      - ${p(config.dataDir)}:/data`);
    for (const r of report.roots) {
      console.log(`      - ${p(r.disk)}:${p(r.disk)}${r.level === 'ok' ? '   # ✓ 已就绪' : '   # 需新增'}`);
    }
    console.log('');
    console.log('# 说明：宿主路径与容器路径保持同名，virtual 才是 App 里看到的路径');
    console.log('# virtual → disk 对照：');
    for (const r of config.roots) {
      console.log(`#   ${r.virtual.padEnd(18)} → ${r.disk}${r.space ? '  (' + fmt(r.space.free) + ' 可用)' : ''}`);
    }
  } else if (cmd === 'roots') {
    for (const r of config.roots) console.log(`${r.virtual.padEnd(20)} → ${r.disk}   [${r.label}]`);
    console.log(`默认落点: ${config.defaultTarget}`);
    console.log(`配额    : ${config.quotaBytes > 0 ? fmt(config.quotaBytes) : '不限'}`);
    console.log(`TLS     : ${config.tls ? `已启用（${config.tls.certPath}）` : '未启用（走 DSM 反向代理，或配 NAS_TLS_KEY/NAS_TLS_CERT）'}`);
  } else if (cmd === 'token') {
    await handleToken(config, process.argv.slice(3));
  } else if (cmd === 'user') {
    await handleUser(process.argv.slice(3));
  } else if (cmd === 'fsck') {
    await runFsck(config);
  } else if (cmd === 'backup') {
    const { raw } = await import('./db.js');
    const dest = process.argv[3] || path.join(config.dataDir, `backup-${Date.now()}.db`);
    raw.exec(`VACUUM INTO '${String(dest).replace(/'/g, "''")}'`);
    console.log(`已备份元数据库到 ${dest}`);
  } else {
    console.error(`未知命令：${cmd}\n可用：init | check | mounts | roots | token | user | fsck | backup`);
    process.exit(2);
  }
}

/**
 * 令牌管理。
 *
 * 为什么管理令牌这件事要有一个「不启服务也能跑」的入口：
 * 手机丢了要吊销令牌的时候，你未必想让那个已经暴露过的服务再多跑一会儿；
 * 而且这正是主令牌唯一的用武之地 —— 它不进数据库，也不受吊销影响。
 */
async function handleToken(config, args) {
  const sub = args[0] || 'show';

  // 不带子命令 = 打印主令牌。打印回去的内容要能直接粘进 App，所以不加任何修饰
  if (sub === 'show') {
    console.log(config.token);
    return;
  }

  const { tokens } = await import('./db.js');
  const { newToken, tokenHash, tokenPrefix } = await import('./auth.js');

  /** 允许用 id 或前缀定位 —— id 是 uuid，没人愿意敲 36 个字符 */
  const locate = (ref) => {
    if (!ref) return null;
    const all = tokens.list();
    return all.find((t) => t.id === ref) || all.find((t) => t.token_prefix === ref) || null;
  };

  if (sub === 'list') {
    const all = tokens.list();
    if (!all.length) {
      console.log('还没有签发过设备令牌。用 `node src/cli.js token new <名字>` 签发一把。');
      console.log('（主令牌不在这个列表里 —— 它由 NAS_TOKEN 环境变量或 data/token.txt 决定）');
      return;
    }
    console.log('前缀      状态    名称                 平台      最后使用              次数');
    console.log('─'.repeat(84));
    for (const t of all) {
      console.log(
        [
          t.token_prefix.padEnd(9),
          (t.revoked_at ? '已吊销' : '有效').padEnd(7),
          (t.name || '—').padEnd(20),
          (t.platform || '—').padEnd(9),
          when(t.last_seen_at).padEnd(20),
          String(t.use_count ?? 0),
        ].join(' '),
      );
    }
    console.log(`\n共 ${all.length} 把，其中有效 ${tokens.activeCount()} 把`);
    return;
  }

  if (sub === 'new') {
    const name = args.slice(1).join(' ').trim();
    if (!name) {
      console.error('请给这个令牌起个名字，例如：node src/cli.js token new "iPhone 16"');
      process.exit(2);
    }
    const t = newToken();
    const id = crypto.randomUUID();
    tokens.create({ id, name, hash: tokenHash(t), prefix: tokenPrefix(t) });
    console.log(`已签发：${name}`);
    console.log(`  前缀  ${tokenPrefix(t)}`);
    console.log(`  令牌  ${t}`);
    console.log('');
    console.log('  ⚠️ 上面这行令牌只会显示这一次（库里只存了哈希）。请立刻保存。');
    return;
  }

  if (sub === 'revoke' || sub === 'restore' || sub === 'rotate' || sub === 'purge') {
    const rec = locate(args[1]);
    if (!rec) {
      console.error(`找不到令牌：${args[1] || '(未给 id 或前缀)'}\n  用 node src/cli.js token list 查看全部`);
      process.exit(1);
    }
    if (sub === 'revoke') {
      if (rec.revoked_at) {
        console.log(`「${rec.name}」已经是吊销状态，未做改动。`);
        return;
      }
      tokens.revoke(rec.id);
      console.log(`已吊销「${rec.name}」（前缀 ${rec.token_prefix}）。那台设备下次请求就会被拒。`);
    } else if (sub === 'restore') {
      tokens.rotate(rec.id, rec.token_hash, rec.token_prefix);
      console.log(`已解除吊销「${rec.name}」。原令牌又生效了。`);
    } else if (sub === 'rotate') {
      const t = newToken();
      tokens.rotate(rec.id, tokenHash(t), tokenPrefix(t));
      console.log(`已轮换「${rec.name}」的令牌：`);
      console.log(`  ${t}`);
      console.log('  旧令牌立即失效。这行只显示一次，请立刻保存。');
    } else {
      tokens.remove(rec.id);
      console.log(`已从数据库彻底删除「${rec.name}」。`);
    }
    return;
  }

  console.error(`未知的 token 子命令：${sub}\n可用：show(默认) | list | new <名字> | revoke <id|前缀> | restore <id|前缀> | rotate <id|前缀> | purge <id|前缀>`);
  process.exit(2);
}

/**
 * 家庭成员管理（多用户）。
 *
 * 内置「家庭」成员不可删、不可改名：它是升级前全部数据的归属，动了等于丢历史。
 * 删除一个成员前要提醒：该成员的数据仍在盘上，只是不再有令牌能看到它们。
 */
async function handleUser(args) {
  const { users, tokens, DEFAULT_USER_ID } = await import('./db.js');
  const sub = args[0] || 'list';

  const locate = (ref) => {
    if (!ref) return null;
    const all = users.list();
    return all.find((u) => u.id === ref) || all.find((u) => u.name === ref) || null;
  };

  if (sub === 'list') {
    const all = users.list();
    if (all.length <= 1 && all.every((u) => u.id === DEFAULT_USER_ID)) {
      console.log('只有内置「家庭」成员。用 `node src/cli.js user new <名字>` 添加成员。');
    }
    console.log('成员ID                            名称        创建时间');
    console.log('─'.repeat(66));
    for (const u of all) {
      console.log(`${u.id.padEnd(34)}${(u.name || '—').padEnd(12)}${when(u.created_at)}${u.id === DEFAULT_USER_ID ? '   [内置]' : ''}`);
    }
    return;
  }

  if (sub === 'new') {
    const name = args.slice(1).join(' ').trim();
    if (!name) {
      console.error('请给成员起个名字，例如：node src/cli.js user new "孩子"');
      process.exit(2);
    }
    const id = crypto.randomUUID();
    users.create({ id, name });
    console.log(`已创建成员「${name}」（id ${id}）`);
    console.log('  之后签发设备令牌时把 userId 指到这个 id，该设备的数据就会归到这个成员、互相隔离。');
    return;
  }

  if (sub === 'rename') {
    const rec = locate(args[1]);
    if (!rec) {
      console.error(`找不到成员：${args[1] || '(未给 id 或名字)'}\n  用 node src/cli.js user list 查看全部`);
      process.exit(1);
    }
    if (rec.id === DEFAULT_USER_ID) {
      console.error('内置「家庭」成员不可改名。');
      process.exit(1);
    }
    const name = args.slice(2).join(' ').trim();
    if (!name) {
      console.error('请给新名字，例如：node src/cli.js user rename <id> "小名"');
      process.exit(2);
    }
    users.rename(rec.id, name);
    console.log(`已把「${rec.name}」改名为「${name}」。`);
    return;
  }

  if (sub === 'rm') {
    const rec = locate(args[1]);
    if (!rec) {
      console.error(`找不到成员：${args[1] || '(未给 id 或名字)'}\n  用 node src/cli.js user list 查看全部`);
      process.exit(1);
    }
    if (rec.id === DEFAULT_USER_ID) {
      console.error('内置「家庭」成员不可删除。');
      process.exit(1);
    }
    const force = args.includes('--force');
    // 归属这个成员的令牌还在 —— 删除成员会让它们退化成「看不到任何数据」，
    // 先提醒，不静默。
    const bound = tokens.list().filter((t) => t.user_id === rec.id && !t.revoked_at);
    if (bound.length && !force) {
      console.error(`成员「${rec.name}」还有 ${bound.length} 把有效令牌绑在它名下。`);
      console.error('  请先把这些令牌吊销、改绑到别的成员，或确认要连同数据一起弃用后加 --force 重试：');
      console.error('    node src/cli.js user rm <id> --force');
      process.exit(1);
    }
    users.remove(rec.id);
    console.log(`已删除成员「${rec.name}」（id ${rec.id}）。其数据仍在盘上，只是不再有令牌能看到。`);
    return;
  }

  console.error(`未知的 user 子命令：${sub}\n可用：list | new <名字> | rename <id|前缀> <名字> | rm <id|前缀> [--force]`);
  process.exit(2);
}

/** 流式算本地文件 sha256 */
function hashFileSync(abs) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(abs);
    s.on('error', reject);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 完整性巡检：把库里记录的 sha256 与磁盘上真实文件回算的值逐条比对。
 *
 * 秒传 / 去重都「恒信任库内 sha256」——这条命令是那个信任的兜底，
 * 专查「文件在盘上被外部改过、位翻转、或库被重建」而库里还写着旧哈希的情况。
 * 默认抽样前 N 条（避免在几万条归档上跑一天），`--all` 全量，`--limit=N` 调抽样数。
 */
async function runFsck(config) {
  const { files } = await import('./db.js');
  const { safeResolve } = await import('./safe-path.js');

  const allArg = process.argv.includes('--all');
  const limitMatch = process.argv.find((a) => a.startsWith('--limit='));
  const limit = limitMatch ? Number(limitMatch.split('=')[1]) || 100 : 100;

  const rows = files.listAll();
  const sample = allArg ? rows : rows.slice(0, limit);
  console.log(`完整性巡检：库里共 ${rows.length} 条，本次校验 ${sample.length} 条（${allArg ? '全量' : `抽样前 ${limit}`}）\n`);

  let ok = 0;
  const problems = [];
  for (const rec of sample) {
    let abs;
    try {
      abs = await safeResolve(rec.path, config.roots);
    } catch {
      problems.push({ path: rec.path, problem: 'out-of-root' });
      continue;
    }
    const st = await fs.promises.stat(abs.abs).catch(() => null);
    if (!st || !st.isFile()) {
      problems.push({ path: rec.path, problem: 'body-missing' });
      continue;
    }
    const actual = await hashFileSync(abs.abs);
    if (actual !== String(rec.sha256).toLowerCase()) {
      problems.push({ path: rec.path, problem: 'hash-mismatch' });
      continue;
    }
    ok++;
  }

  console.log(`一致：${ok} 条`);
  if (problems.length) {
    console.log(`异常：${problems.length} 条`);
    for (const p of problems) console.log(`  [${p.problem}] ${p.path}`);
    process.exitCode = 1;
  } else {
    console.log('未发现异常。');
  }
}
