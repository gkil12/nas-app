/**
 * Prometheus 文本格式的进程内 HTTP 指标。
 *
 * 只用 Node 内置模块，不引入 prom-client：计数表是按 (method,status) 的固定小集合，
 * 没有自由文本标签，所以不用担心高基数；非常规方法名统一归 OTHER。
 */
import process from 'node:process';

export const HTTP_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const STANDARD_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const STARTED_AT_MS = Date.now();

let inFlight = 0;
let requestCount = 0;
let durationSumMs = 0;
const byMethodStatus = new Map();
const bucketCounts = new Array(HTTP_BUCKETS.length).fill(0);
let overflowBucket = 0;

function methodLabel(method) {
  const m = String(method || '').toUpperCase();
  return STANDARD_METHODS.has(m) ? m : 'OTHER';
}

export function requestStarted() {
  inFlight += 1;
}

export function requestFinished(method, status, durationMs) {
  inFlight = Math.max(0, inFlight - 1);
  const m = methodLabel(method);
  const s = Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : '000';
  const key = `${m}|${s}`;
  byMethodStatus.set(key, (byMethodStatus.get(key) || 0) + 1);
  requestCount += 1;
  const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  durationSumMs += ms;
  const idx = HTTP_BUCKETS.findIndex((b) => ms <= b);
  if (idx === -1) overflowBucket += 1;
  else bucketCounts[idx] += 1;
}

/** 给 /metrics 用：只返回数字快照，不暴露内部可变对象 */
export function httpMetricsSnapshot() {
  return {
    startedAtMs: STARTED_AT_MS,
    inFlight,
    requestCount,
    durationSumMs,
    byMethodStatus: [...byMethodStatus.entries()].map(([key, count]) => ({ key, count })),
    bucketCounts: [...bucketCounts],
    overflowBucket,
  };
}

/** Prometheus 文本格式的标签值转义：反斜杠、双引号、换行。 */
export function escapeLabelValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 把进程指标与一次现场采集的业务快照合成 Prometheus exposition text（version 0.0.4）。
 * 所有 line 都只包含 ASCII，避免抓取端编码问题。
 */
export function renderMetrics(data = {}) {
  const m = httpMetricsSnapshot();
  const lines = [];
  const add = (line) => lines.push(line);
  const gauge = (name, help, value) => {
    add(`# HELP ${name} ${help}`);
    add(`# TYPE ${name} gauge`);
    add(`${name} ${num(value)}`);
  };
  add('# HELP nas_up 1 when the nas-sync API process is serving requests');
  add('# TYPE nas_up gauge');
  add('nas_up 1');
  add(`# HELP nas_start_time_seconds UNIX time when this process started`);
  add(`# TYPE nas_start_time_seconds gauge`);
  add(`nas_start_time_seconds ${Math.floor(m.startedAtMs / 1000)}`);
  gauge('nas_uptime_seconds', 'Process uptime in seconds', (Date.now() - m.startedAtMs) / 1000);
  add(`# HELP nas_build_info Build metadata labels`);
  add(`# TYPE nas_build_info gauge`);
  add(`nas_build_info{version="${escapeLabelValue(data.version || '')}"} 1`);

  add('# HELP nas_http_requests_total Total HTTP requests handled, labelled by method and status code');
  add('# TYPE nas_http_requests_total counter');
  for (const row of m.byMethodStatus.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    const [method, status] = row.key.split('|');
    add(`nas_http_requests_total{method="${method}",status="${status}"} ${row.count}`);
  }
  gauge('nas_http_requests_in_flight', 'HTTP requests in flight right now', m.inFlight);
  add('# HELP nas_http_request_duration_seconds Request duration histogram in seconds');
  add('# TYPE nas_http_request_duration_seconds histogram');
  let cumulative = 0;
  for (let i = 0; i < HTTP_BUCKETS.length; i++) {
    cumulative += m.bucketCounts[i];
    add(`nas_http_request_duration_seconds_bucket{le="${HTTP_BUCKETS[i] / 1000}"} ${cumulative}`);
  }
  cumulative += m.overflowBucket;
  add(`nas_http_request_duration_seconds_bucket{le="+Inf"} ${cumulative}`);
  add(`nas_http_request_duration_seconds_sum ${num(m.durationSumMs) / 1000}`);
  add(`nas_http_request_duration_seconds_count ${m.requestCount}`);

  gauge('nas_files_total', 'Files tracked in the metadata database', data.filesTotal);
  gauge('nas_files_bytes', 'Sum of tracked file sizes in bytes', data.filesBytes);
  gauge('nas_uploads_open', 'Open upload tasks', data.uploadsOpen);
  gauge('nas_upload_tmp_bytes', 'Bytes held by received upload chunks', data.uploadTmpBytes);
  gauge('nas_trash_entries', 'Items in the trash', data.trashEntries);
  gauge('nas_trash_bytes', 'Bytes occupied by the trash', data.trashBytes);
  gauge('nas_audit_entries', 'Rows in the append-only audit log', data.auditEntries);
  gauge('nas_db_size_bytes', 'Metadata database files size in bytes (main + wal + shm)', data.dbSizeBytes);
  gauge('nas_disk_used_bytes', 'Used bytes on the first configured root disk', data.diskUsedBytes);
  gauge('nas_disk_free_bytes', 'Free bytes on the first configured root disk', data.diskFreeBytes);
  gauge('nas_disk_total_bytes', 'Total bytes on the first configured root disk', data.diskTotalBytes);
  gauge('process_resident_memory_bytes', 'Resident memory size in bytes', process.memoryUsage().rss);

  return lines.join('\n') + '\n';
}
