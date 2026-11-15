import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 启动自检 —— 专治群里那类「容器里能写、DSM 里找不到」的幽灵故障。
 *
 * 背景：docker-compose 里写了 `- /volume2/media:/volume2/media`，但宿主机
 * 上 /volume2 根本不存在（比如用户其实只有 volume1），Docker 会**默默创建一个
 * 空目录**并挂进去。容器内一切正常，文件写进了宿主机 /volume2/media，
 * 而 DSM File Station 里查无此卷 —— 排查起来极其费时。
 *
 * 所以在 Linux 上读 /proc/self/mountinfo，确认每个根真的是「被挂载进来的」，
 * 而不是容器层的普通目录。
 */

async function mountPoints() {
  try {
    const txt = await fsp.readFile('/proc/self/mountinfo', 'utf8');
    return txt
      .split('\n')
      .map((line) => line.split(' ')[4])
      .filter(Boolean)
      .map((p) => p.replace(/\\040/g, ' '))
      .sort((a, b) => b.length - a.length);   // 长的优先，便于取最长前缀
  } catch {
    return null;   // 非 Linux（本机开发）或 /proc 不可读，跳过该维度
  }
}

async function probe(root, mounts) {
  const out = { ...root, exists: false, writable: false, isMount: null, coveredBy: null, space: null, note: '', level: 'ok' };

  const st = await fsp.stat(root.disk).catch(() => null);
  if (!st) {
    out.level = 'missing';
    out.note = '容器内看不到这个路径，需要在 compose 里补挂载';
    return out;
  }
  out.exists = true;

  if (mounts) {
    // 目标正好是挂载点，或落在某个挂载点之下，才算真的挂进来了
    const hit = mounts.find((m) => root.disk === m || root.disk.startsWith(m === '/' ? '/' : m + '/'));
    out.isMount = Boolean(hit);
    out.coveredBy = hit || null;
  }

  out.writable = await fsp.access(root.disk, fs.constants.W_OK).then(() => true, () => false);
  try {
    const s = await fsp.statfs(root.disk);
    out.space = { total: s.bsize * s.blocks, free: s.bsize * s.bavail };
  } catch {
    out.space = null;
  }

  if (!out.writable) {
    out.level = 'readonly';
    out.note = '目录不可写，检查群晖共享文件夹权限与容器运行用户（PUID/PGID）';
  } else if (out.isMount === false) {
    out.level = 'unmounted';
    out.note = '并非挂载点，很可能是 Docker 自动创建的空目录 —— 文件写进去了但不会出现在 DSM 里';
  }
  return out;
}

const fmtBytes = (n) => {
  if (n === null || n === undefined) return '未知';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i >= 3 ? 2 : 0)} ${u[i]}`;
};

export async function checkRoots(roots, dataDir) {
  const mounts = await mountPoints();
  const results = [];
  for (const r of roots) results.push(await probe(r, mounts));

  // 元数据目录也要能写，否则传完也记不住
  const dataWritable = await fsp.access(dataDir, fs.constants.W_OK).then(() => true, () => false);

  return { roots: results, dataDir, dataWritable, mountsKnown: Boolean(mounts) };
}

const ICON = { ok: '✓', missing: '✗', unmounted: '⚠', readonly: '⚠' };

const toPosix = (p) => String(p).replace(/\\/g, '/');

export function renderReport(report) {
  const lines = ['', '根目录映射自检'];
  for (const r of report.roots) {
    const space = r.space ? ` · 剩余 ${fmtBytes(r.space.free)}` : '';
    lines.push(`  ${ICON[r.level]} ${r.virtual.padEnd(16)} → ${r.disk}${space}`);
    if (r.note) lines.push(`      ${r.note}`);
    if (r.isMount && r.coveredBy && r.coveredBy !== r.disk) {
      lines.push(`      由挂载点 ${r.coveredBy} 覆盖`);
    }
  }
  if (!report.dataWritable) {
    lines.push(`  ✗ 元数据目录不可写：${report.dataDir}`);
  }
  if (!report.mountsKnown) {
    lines.push('  · 非 Linux 环境，跳过挂载点校验（开发模式属正常）');
  }

  const broken = report.roots.filter((r) => r.level !== 'ok');
  if (broken.length) {
    lines.push('', '需要补的挂载（加到 docker-compose.yml 的 volumes 下，宿主路径与容器路径保持同名）：');
    // 统一正斜杠，生成的行可以直接粘进 compose / Dockerfile
    for (const r of broken) lines.push(`  - ${toPosix(r.disk)}:${toPosix(r.disk)}`);
    lines.push('', '改完执行：docker compose up -d && docker compose logs --tail=30');
  } else {
    lines.push('', '全部就绪。');
  }
  return lines.join('\n');
}
