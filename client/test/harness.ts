import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import type { ByteRange, SourceAdapter, SourceFile } from '../src/core/source';
import type { HttpAdapter, HttpRequest, HttpResponse } from '../src/api/http';

/**
 * 验收测试骨架。
 *
 * 核心主张：**同一个传输内核，既能在 App 里跑，也能在 Node 里对着真服务端跑。**
 * 这条主张能成立，是因为 src/core 全部依赖注入，不 import 任何 uni API。
 * 于是分片续传、秒传、并发、退避这些最容易出错的逻辑，
 * 不需要模拟器、不需要真机，就能被逐条钉住。
 *
 * 真起服务、真写磁盘、真算哈希。没有 mock——mock 出来的「通过」毫无意义。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLIENT_DIR = path.resolve(HERE, '..');
export const SERVER_DIR = path.resolve(CLIENT_DIR, '..', 'server');

// —— 极简断言框架 ——

export interface TestResult {
  group: string;
  name: string;
  ok: boolean;
  detail?: string;
}

export class Runner {
  private readonly results: TestResult[] = [];
  private group = '未分组';

  section(name: string): void {
    this.group = name;
    console.log(`\n── ${name} ──`);
  }

  check(name: string, ok: boolean, detail?: string): boolean {
    this.results.push({ group: this.group, name, ok, detail });
    console.log(`  ${ok ? '✓' : '✗'} ${name}${!ok && detail ? `  → ${detail}` : ''}`);
    return ok;
  }

  /** 断言两个值相等，失败时打印实际值，省得回头加日志 */
  eq<T>(name: string, actual: T, expected: T): boolean {
    const ok = actual === expected;
    return this.check(name, ok, ok ? undefined : `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
  }

  get all(): readonly TestResult[] {
    return this.results;
  }

  summary(): { passed: number; failed: number; failures: TestResult[] } {
    const failures = this.results.filter((r) => !r.ok);
    return { passed: this.results.length - failures.length, failed: failures.length, failures };
  }

  printSummary(): number {
    const { passed, failed, failures } = this.summary();
    console.log(`\n${'─'.repeat(60)}`);
    console.log(`通过 ${passed} / ${this.results.length}`);
    if (failed) {
      console.log('\n失败用例：');
      for (const f of failures) console.log(`  ✗ [${f.group}] ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
    }
    return failed;
  }
}

// —— 工具 ——

export function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 可复现的伪随机数据。用固定种子，失败时能重复定位 */
export function pseudoRandom(size: number, seed = 1): Buffer {
  const out = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    // xorshift32
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[i] = state & 0xff;
  }
  return out;
}

export async function pickPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('拿不到空闲端口')));
      }
    });
  });
}

export async function makeTempDir(prefix: string): Promise<string> {
  const base = path.join(CLIENT_DIR, `.tmp-test-${prefix}-${Date.now().toString(36)}`);
  await fs.mkdir(base, { recursive: true });
  return base;
}

// —— 服务端拉起 ——

export interface ServerHandle {
  baseUrl: string;
  token: string;
  port: number;
  /** 落点根在磁盘上的真实路径，用来直接校验文件内容 */
  photoDisk: string;
  dataDir: string;
  workDir: string;
  log: () => string;
  /**
   * 关掉服务端，并清掉本次的临时目录。
   *
   * `keep: true` 是给「崩在中间、想看看盘上到底落了什么」用的。
   * 正常路径一律删 —— 见实现里的注释。
   */
  stop: (options?: { keep?: boolean }) => Promise<void>;
}

export const TEST_TOKEN = 'test-token-do-not-reuse';

export async function bootServer(): Promise<ServerHandle> {
  const workDir = await makeTempDir('srv');
  const dataDir = path.join(workDir, 'data');
  const photoDisk = path.join(workDir, 'storage', 'photo');
  await fs.mkdir(photoDisk, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const port = await pickPort();
  const configPath = path.join(workDir, 'config.json');
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        port,
        host: '127.0.0.1',
        dataDir,
        defaultTarget: '/photo/手机备份',
        chunkSize: 4 * 1024 * 1024,
        roots: [{ virtual: '/photo', disk: photoDisk, label: '照片' }],
      },
      null,
      2,
    ),
  );

  const chunks: Buffer[] = [];
  const child: ChildProcess = spawn(process.execPath, ['--experimental-sqlite', 'src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NAS_CONFIG: configPath,
      NAS_TOKEN: TEST_TOKEN,
      NAS_DATA_DIR: dataDir,
      NAS_PORT: String(port),
      NAS_HOST: '127.0.0.1',
      TZ: 'Asia/Shanghai',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (c: Buffer) => chunks.push(c));
  child.stderr?.on('data', (c: Buffer) => chunks.push(c));

  const log = (): string => Buffer.concat(chunks).toString('utf8');
  const baseUrl = `http://127.0.0.1:${port}`;

  // 轮询等就绪。分片上传要等 sqlite 建表完成，不能假定 spawn 返回就能用
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`服务端启动即退出（code ${child.exitCode}）：\n${log()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/ping`, { signal: AbortSignal.timeout(1200) });
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // 还没起来，继续等
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) {
    child.kill();
    throw new Error(`服务端 20 秒内未就绪：\n${log()}`);
  }

  return {
    baseUrl,
    token: TEST_TOKEN,
    port,
    photoDisk,
    dataDir,
    workDir,
    log,
    /**
     * 关掉服务端并**清掉本次的临时目录**。
     *
     * 一条集成测试的临时目录约 70 MB（9 MB 源文件 + 上传副本 + sqlite 库）。
     * 原来这里只杀进程、不删目录：跨了几十轮之后 `client/` 下堆了
     * 54 个 `.tmp-test-srv-*`、合计 3.6 GB，而且 `.gitignore` 也没覆盖它们。
     *
     * 两个细节：
     *   - **先等 exit 再删。** 进程被杀后 Windows 上句柄未必立刻释放，
     *     直接 rm 会 EBUSY。所以等一次 exit 事件（最多 1.5 秒）再补 SIGKILL。
     *   - **删不掉不让测试失败。** 目录名是固定的 `.tmp-test-srv-*`，
     *     残留不影响下一次跑；把清理失败升级成测试失败只会掩盖真正的问题。
     */
    async stop(options: { keep?: boolean } = {}) {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
        if (child.exitCode === null) {
          child.kill('SIGKILL');
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (!options.keep) {
        try {
          await fs.rm(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 400 });
        } catch (e) {
          // 清理失败**不许静默**。吞掉异常的结果是几十轮之后在 client/ 下堆出几个 GB
          // 的 .tmp-test-srv-*，而且要过很久才会有人发现。留一行声，成本几乎为零。
          process.stderr.write(
            `[harness] 临时目录没删掉，已留在：${workDir}\n           ${(e as Error).message}\n`,
          );
        }
      }
    },
  };
}

// —— 文件来源适配器（Node 版） ——

/** 用绝对路径当 key。真机上 key 是 content:// URI 或 PHAsset id */
export function nodeSourceFile(absPath: string, meta: { albumName?: string; takenAt?: number } = {}): SourceFile {
  return {
    key: absPath,
    name: path.basename(absPath),
    size: 0, // 由调用方填，或先 stat
    mtime: 0,
    albumName: meta.albumName,
    takenAt: meta.takenAt,
  };
}

/** 读文件并生成完整的 SourceFile（size / mtime 从文件系统取） */
export async function inspectFile(absPath: string, meta: { albumName?: string; takenAt?: number } = {}): Promise<SourceFile> {
  const st = await fs.stat(absPath);
  return {
    key: absPath,
    name: path.basename(absPath),
    size: st.size,
    // 与服务端 SQLite 存整数毫秒的口径保持一致
    mtime: Math.floor(st.mtimeMs),
    albumName: meta.albumName,
    takenAt: meta.takenAt,
  };
}

/**
 * 基于 node:fs 的 SourceAdapter。
 *
 * 保留打开的文件句柄，因为分片并发 3 时每片都 open/close 会放大 syscall 开销，
 * 让测试耗时虚高、掩盖真实性能问题。
 */
export function createNodeSource(): SourceAdapter & { openHandles: () => number } {
  const handles = new Map<string, fs.FileHandle>();

  const getHandle = async (file: SourceFile): Promise<fs.FileHandle> => {
    const cached = handles.get(file.key);
    if (cached) return cached;
    const fh = await fs.open(file.key, 'r');
    handles.set(file.key, fh);
    return fh;
  };

  return {
    name: 'node-fs',
    async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      const fh = await getHandle(file);
      const buf = Buffer.alloc(range.length);
      const { bytesRead } = await fh.read(buf, 0, range.length, range.start);
      if (bytesRead !== range.length) {
        throw new Error(`短读：${file.name} 期望 ${range.length} 字节，实得 ${bytesRead}`);
      }
      // 只暴露有效区间，避免把 Buffer 底层大 slab 泄露出去
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    },
    async stat(file: SourceFile) {
      const st = await fs.stat(file.key).catch(() => null);
      if (!st) {
        const fh = handles.get(file.key);
        if (fh) {
          handles.delete(file.key);
          await fh.close().catch(() => undefined);
        }
        return null;
      }
      return { size: st.size, mtime: Math.floor(st.mtimeMs) };
    },
    openHandles: () => handles.size,
  };
}

// —— 请求计数适配器 ——

export interface RecordedCall {
  method: string;
  url: string;
  path: string;
  bytes: number;
}

/**
 * 包一层，记录每个请求。
 *
 * 「断点续传真的只补了缺口吗」这个问题，只能靠数 PUT 的分片序号来回答——
 * 光看最终文件哈希一致是不够的，那可能是整份重传了一遍。
 */
export function createCountingAdapter(inner: HttpAdapter): {
  adapter: HttpAdapter;
  calls: RecordedCall[];
  chunkIndexes: () => number[];
  bytesSent: () => number;
  reset: () => void;
} {
  const calls: RecordedCall[] = [];

  const adapter: HttpAdapter = {
    name: `counted(${inner.name})`,
    async send(req: HttpRequest): Promise<HttpResponse> {
      let bytes = 0;
      if (req.binary) bytes += req.binary instanceof Uint8Array ? req.binary.byteLength : req.binary.byteLength;
      else if (req.body) bytes += new TextEncoder().encode(req.body).length;

      const url = new URL(req.url);
      calls.push({ method: req.method, url: req.url, path: url.pathname, bytes });
      return inner.send(req);
    },
  };

  return {
    adapter,
    calls,
    chunkIndexes: () =>
      calls
        .filter((c) => c.method === 'PUT' && /\/chunks\/\d+$/.test(c.path))
        .map((c) => Number(c.path.split('/').pop())),
    bytesSent: () => calls.reduce((sum, c) => sum + c.bytes, 0),
    reset: () => {
      calls.length = 0;
    },
  };
}

/** 账本落盘用：一个临时文件 */
export function fileLedgerStorage(filePath: string) {
  return {
    async load(): Promise<string | null> {
      const text = await fs.readFile(filePath, 'utf8').catch(() => null);
      return text;
    },
    async save(payload: string): Promise<void> {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, payload, 'utf8');
    },
  };
}
