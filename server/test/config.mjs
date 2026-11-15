import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 配置层验收。
 *
 * 为什么单独一个文件：config.js 在 import 时就求值、且带副作用（建目录、生成令牌），
 * 同一进程里没法用不同环境变量测两次。所以每条都起一个干净的子进程去读配置。
 *
 * 重点盯两件容易出人命的事：
 *   ① 落点优先级 —— 环境变量 > config.json > 内置默认，错一层就会把文件写错地方；
 *   ② 配置路径是目录时**必须报错**，不能静默回落（Docker 挂载不存在的文件会建出空目录，
 *      回落到默认 roots 的话服务照跑，文件却全落错，且极难发现）。
 *
 *   node test/config.mjs
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SANDBOX = path.join(SERVER_DIR, 'data-cfgtest');
const CONFIG_URL = new URL('../src/config.js', import.meta.url).href;

// 用一个真实文件而不是 `node -e`：Windows 下命令行参数里的引号会被 shell 解析破坏，
// 而读取脚本本身必然含引号。落成文件最省心，也顺带绕开各平台的转义差异。
const READER = path.join(SANDBOX, '__read-config.mjs');
function writeReader() {
  fs.writeFileSync(
    READER,
    `import { config, TLS_MIN_VERSIONS, secureTlsOptions } from ${JSON.stringify(CONFIG_URL)};\n` +
      `process.stdout.write(JSON.stringify({\n` +
      `  roots: config.roots,\n` +
      `  defaultTarget: config.defaultTarget,\n` +
      `  quotaBytes: config.quotaBytes,\n` +
      `  corsOrigins: config.corsOrigins,\n` +
      `  trustProxy: config.trustProxy,\n` +
      `  authFailLimit: config.authFailLimit,\n` +
      `  authFailWindowMs: config.authFailWindowMs,\n` +
      `  authLockMs: config.authLockMs,\n` +
      `  tlsMinVersions: TLS_MIN_VERSIONS,\n` +
      `  tlsDefaultMin: secureTlsOptions().minVersion,\n` +
      `  tlsCiphers: secureTlsOptions().ciphers,\n` +
      `  tlsBadVersionThrows: (() => { try { secureTlsOptions('SSLv3'); return false; } catch { return true; } })(),\n` +
      // 不直接把 config.tls 序列化：里面有 Buffer，JSON.stringify 会变成一坨 {type:"Buffer",data:[...]}
      `  tls: config.tls ? { keyPath: config.tls.keyPath, certPath: config.tls.certPath, hasCa: Boolean(config.tls.ca), minVersion: config.tls.options?.minVersion } : null,\n` +
      `}));\n`,
  );
}

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);

/** 容器里是 Linux 路径，但测试可能跑在 Windows —— path.resolve 会加上盘符前缀，比较前先归一 */
const posix = (p) => String(p).replace(/\\/g, '/');
const expectDisk = (p) => posix(path.resolve(p));

/** 从 stderr 堆栈里捞一行有用的错误信息，别让 detail 显示成 file:///... 的堆栈首行 */
const findLine = (text, needle) => text.split('\n').find((l) => l.includes(needle))?.trim() || '';

/**
 * 起一个干净子进程读配置，返回退出码与输出。
 *
 * 用异步 spawn 而非 spawnSync：Windows 下同步接口再来拉起 node.exe 会偶发
 * `spawnSync ... EBUSY`（文件锁 / 杀软扫描），异步接口没有这个问题。
 */
function readConfig(env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [READER], {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        NAS_DATA_DIR: SANDBOX,
        NAS_TOKEN: 'test-token',
        NAS_CONFIG: path.join(SANDBOX, 'no-such-config.json'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => resolve({ status: -1, out: null, stderr: String(e.message) }));
    child.on('close', (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        /* 失败分支没有 stdout，交由调用方看 stderr */
      }
      resolve({ status: code, out: parsed, stderr });
    });
  });
}

async function run() {
  await fsp.rm(SANDBOX, { recursive: true, force: true });
  await fsp.mkdir(SANDBOX, { recursive: true });
  writeReader();

  section('落点优先级');

  // 什么都没配 → 内置默认（virtual=/volume1，disk 落 dataDir/storage）
  {
    const r = await readConfig();
    const root = r.out?.roots?.[0];
    check('三者皆无时用内置默认根 /volume1', root?.virtual === '/volume1', root?.virtual);
    check(
      '默认根的磁盘位置指向 dataDir/storage',
      Boolean(root?.disk) && root.disk.replace(/\\/g, '/').endsWith('/storage'),
      root?.disk,
    );
  }

  // 环境变量简写
  {
    const r = await readConfig({ NAS_ROOTS: '/chunchu:/volume2/chunchu' });
    const root = r.out?.roots?.[0];
    check('NAS_ROOTS 简写解析出 virtual', root?.virtual === '/chunchu', root?.virtual);
    check('NAS_ROOTS 简写解析出 disk', posix(root?.disk) === expectDisk('/volume2/chunchu'), root?.disk);
    check('未给 label 时取虚拟路径末段', root?.label === 'chunchu', root?.label);
  }

  // 多条简写
  {
    const r = await readConfig({ NAS_ROOTS: '/photo:/volume1/photo,/chunchu:/volume2/chunchu' });
    check('NAS_ROOTS 支持逗号分隔多条', r.out?.roots?.length === 2, `count=${r.out?.roots?.length}`);
    check(
      '第二条映射正确',
      r.out?.roots?.[1]?.virtual === '/chunchu' && posix(r.out?.roots?.[1]?.disk) === expectDisk('/volume2/chunchu'),
      JSON.stringify(r.out?.roots?.[1]),
    );
  }

  // JSON 形式
  {
    const r = await readConfig({
      NAS_ROOTS: '[{"virtual":"/media","disk":"/volume2/media","label":"影音"}]',
    });
    check('NAS_ROOTS 支持 JSON 数组', r.out?.roots?.[0]?.label === '影音', r.out?.roots?.[0]?.label);
  }

  // 环境变量压过配置文件
  {
    const cfgFile = path.join(SANDBOX, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ roots: [{ virtual: '/fromfile', disk: '/volume1/fromfile' }], defaultTarget: '/fromfile/x' }),
    );
    const r = await readConfig({ NAS_CONFIG: cfgFile, NAS_ROOTS: '/fromenv:/volume2/fromenv' });
    check('环境变量优先于配置文件', r.out?.roots?.[0]?.virtual === '/fromenv', r.out?.roots?.[0]?.virtual);

    // 去掉环境变量后，文件生效
    const r2 = await readConfig({ NAS_CONFIG: cfgFile });
    check('无环境变量时配置文件生效', r2.out?.roots?.[0]?.virtual === '/fromfile', r2.out?.roots?.[0]?.virtual);
    check('配置文件里的 defaultTarget 被采用', r2.out?.defaultTarget === '/fromfile/x', r2.out?.defaultTarget);
  }

  section('非法配置必须拒绝启动');

  {
    const r = await readConfig({ NAS_ROOTS: '/chunchu' });
    check('简写缺少冒号时拒绝启动', r.status !== 0, `exit=${r.status}`);
    check('并提示正确写法', r.stderr.includes('virtual:disk'), findLine(r.stderr, 'virtual:disk'));
  }

  {
    const r = await readConfig({ NAS_ROOTS: '/chunchu:/volume2/chunchu,坏配置' });
    check('多条目中有一条非法即拒绝', r.status !== 0, `exit=${r.status}`);
  }

  {
    const r = await readConfig({ NAS_ROOTS: '[{"virtual":"/a"}]' });
    check('缺少 disk 字段时拒绝启动', r.status !== 0, `exit=${r.status}`);
  }

  {
    const r = await readConfig({ NAS_ROOTS: '/a:/b' });
    check('合法配置能正常读出', r.status === 0 && r.out?.roots?.length === 1, `exit=${r.status}`);
  }

  // 幽灵目录：配置路径是目录时必须报错，绝不静默回落
  {
    const ghost = path.join(SANDBOX, 'config-as-dir.json');
    fs.mkdirSync(ghost, { recursive: true });
    const r = await readConfig({ NAS_CONFIG: ghost });
    check('配置路径是目录时拒绝启动（防幽灵目录静默回落）', r.status !== 0, `exit=${r.status}`);
    check('报错指出这是目录', r.stderr.includes('是目录'), findLine(r.stderr, '是目录'));
    check('报错给出可执行的解决办法', r.stderr.includes('cli.js init'), '含 init 指引');
  }

  // 语法坏掉的 JSON 也必须拒绝
  {
    const bad = path.join(SANDBOX, 'broken.json');
    fs.writeFileSync(bad, '{ "roots": [ }');
    const r = await readConfig({ NAS_CONFIG: bad });
    check('JSON 语法错误时拒绝启动（不静默回落）', r.status !== 0, `exit=${r.status}`);
  }

  section('存储配额解析');

  {
    const r = await readConfig({ NAS_QUOTA: '1TB' });
    check('1TB 解析为 1024^4 字节', r.out?.quotaBytes === 1024 ** 4, String(r.out?.quotaBytes));
  }
  {
    const r = await readConfig({ NAS_QUOTA: '500GB' });
    check('500GB 解析正确', r.out?.quotaBytes === 500 * 1024 ** 3, String(r.out?.quotaBytes));
  }
  {
    const r = await readConfig({ NAS_QUOTA: '2048' });
    check('纯数字按字节', r.out?.quotaBytes === 2048, String(r.out?.quotaBytes));
  }
  {
    const r = await readConfig({ NAS_QUOTA: '1.5 GB' });
    check('允许小数与空格', r.out?.quotaBytes === Math.round(1.5 * 1024 ** 3), String(r.out?.quotaBytes));
  }
  {
    const r = await readConfig({ NAS_QUOTA: '0' });
    check('0 表示不限', r.out?.quotaBytes === 0, String(r.out?.quotaBytes));
  }
  {
    const r = await readConfig();
    check('不配置时默认不限', r.out?.quotaBytes === 0, String(r.out?.quotaBytes));
  }
  {
    // 算错一个数量级的后果是第一次备份就被拦下，所以宁可拒绝启动
    const r = await readConfig({ NAS_QUOTA: '十G' });
    check('无法解析的配额拒绝启动', r.status !== 0, `exit=${r.status}`);
    check('并说明可接受的写法', r.stderr.includes('NAS_QUOTA'), findLine(r.stderr, 'NAS_QUOTA'));
  }

  section('内置 TLS 配置');

  {
    const r = await readConfig();
    check('不给证书时 TLS 关闭', r.out?.tls === null, JSON.stringify(r.out?.tls));
  }
  {
    const r = await readConfig({ NAS_TLS_KEY: '/tmp/only-key.pem' });
    check('只给私钥拒绝启动', r.status !== 0, `exit=${r.status}`);
    check('并说明必须成对提供', r.stderr.includes('同时提供'), findLine(r.stderr, '同时提供'));
  }
  {
    const key = path.join(SANDBOX, 'k.pem');
    const cert = path.join(SANDBOX, 'c.pem');
    fs.writeFileSync(key, 'dummy-key');
    fs.writeFileSync(cert, 'dummy-cert');
    const r = await readConfig({ NAS_TLS_KEY: key, NAS_TLS_CERT: cert });
    check('证书齐全时启用 TLS', r.out?.tls?.keyPath === key && r.out?.tls?.certPath === cert, JSON.stringify(r.out?.tls));
    check('未配 CA 时 hasCa 为 false', r.out?.tls?.hasCa === false);
    check('启用 TLS 时套用加固参数（minVersion）', r.out?.tls?.minVersion === 'TLSv1.2', r.out?.tls?.minVersion);

    const r13 = await readConfig({ NAS_TLS_KEY: key, NAS_TLS_CERT: cert, NAS_TLS_MIN: 'TLSv1.3' });
    check('NAS_TLS_MIN 可提到 TLSv1.3', r13.out?.tls?.minVersion === 'TLSv1.3', r13.out?.tls?.minVersion);

    const rbad = await readConfig({ NAS_TLS_KEY: key, NAS_TLS_CERT: cert, NAS_TLS_MIN: 'SSLv3' });
    check('NAS_TLS_MIN 非法值拒绝启动', rbad.status !== 0, `exit=${rbad.status}`);

    const r2 = await readConfig({ NAS_TLS_KEY: path.join(SANDBOX, 'nope.key'), NAS_TLS_CERT: cert });
    check('证书文件不存在时拒绝启动', r2.status !== 0, `exit=${r2.status}`);
    check('并指出是哪个路径', r2.stderr.includes('nope.key'), findLine(r2.stderr, 'nope.key'));
  }

  section('安全加固项（TLS 参数 / CORS / 反代信任 / 失败限速）');

  {
    const r = await readConfig();
    const ciphers = String(r.out?.tlsCiphers || '').split(':').filter(Boolean);
    check('TLS 默认 1.2 起步', r.out?.tlsDefaultMin === 'TLSv1.2', r.out?.tlsDefaultMin);
    check('TLS 套件全部前向保密（ECDHE/DHE 开头）', ciphers.length > 0 && ciphers.every((c) => /^(ECDHE|DHE)-/.test(c)), `${ciphers.length} 个套件`);
    check('TLS 套件不含 CBC', !/CBC/i.test(r.out?.tlsCiphers || ''));
    check('非法 TLS 版本被纯函数拒绝', r.out?.tlsBadVersionThrows === true);
  }

  {
    const r = await readConfig();
    check('CORS 默认放通（保持既有行为）', JSON.stringify(r.out?.corsOrigins) === '["*"]', JSON.stringify(r.out?.corsOrigins));
    const r2 = await readConfig({ NAS_CORS_ORIGIN: 'https://a.example, https://b.example' });
    check(
      'CORS 白名单按逗号切分并去空白',
      JSON.stringify(r2.out?.corsOrigins) === '["https://a.example","https://b.example"]',
      JSON.stringify(r2.out?.corsOrigins),
    );
    const r3 = await readConfig({ NAS_CORS_ORIGIN: '   ' });
    check('空白 CORS 配置回落为放通', JSON.stringify(r3.out?.corsOrigins) === '["*"]', JSON.stringify(r3.out?.corsOrigins));
  }

  {
    const r = await readConfig();
    check('默认不信任 X-Forwarded-For', r.out?.trustProxy === false, String(r.out?.trustProxy));
    const r2 = await readConfig({ NAS_TRUST_PROXY: 'true' });
    check('NAS_TRUST_PROXY=true 时信任反代头', r2.out?.trustProxy === true);
    check(
      '失败限速默认 20 次 / 300s 窗口 / 60s 封锁',
      r.out?.authFailLimit === 20 && r.out?.authFailWindowMs === 300_000 && r.out?.authLockMs === 60_000,
      `${r.out?.authFailLimit} 次 / ${r.out?.authFailWindowMs}ms / ${r.out?.authLockMs}ms`,
    );
    const r3 = await readConfig({ NAS_AUTH_FAIL_LIMIT: '3', NAS_AUTH_LOCK: '5000' });
    check('限速阈值可配', r3.out?.authFailLimit === 3 && r3.out?.authLockMs === 5000, `${r3.out?.authFailLimit}/${r3.out?.authLockMs}`);
    const r4 = await readConfig({ NAS_AUTH_FAIL_LIMIT: 'abc' });
    check('非法限速值回落默认（不会把限速关掉）', r4.out?.authFailLimit === 20, String(r4.out?.authFailLimit));
  }

  await fsp.rm(SANDBOX, { recursive: true, force: true }).catch(() => {});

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

run().catch((e) => {
  console.error('\n测试异常终止：', e.stack || e.message);
  process.exit(1);
});
