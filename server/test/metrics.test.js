import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeLabelValue, httpMetricsSnapshot, requestStarted, requestFinished, renderMetrics } from '../src/metrics.js';

test('escapeLabelValue escapes backslash, quote and newline', () => {
  assert.equal(escapeLabelValue('a"b\\c\nd'), 'a\\"b\\\\c\\nd');
});

test('request counters track in-flight, status and duration', () => {
  const before = httpMetricsSnapshot();
  requestStarted();
  assert.equal(httpMetricsSnapshot().inFlight, before.inFlight + 1);
  requestFinished('get', 200, 12);
  const after = httpMetricsSnapshot();
  assert.equal(after.inFlight, before.inFlight);
  const old = before.byMethodStatus.find((r) => r.key === 'GET|200')?.count || 0;
  const now = after.byMethodStatus.find((r) => r.key === 'GET|200')?.count || 0;
  assert.equal(now, old + 1);
  assert.equal(after.requestCount, before.requestCount + 1);
});

test('non-standard methods collapse to OTHER (bounded label cardinality)', () => {
  requestFinished('get', 200, 1);
  requestFinished('WAT', 999, 1);
  const keys = httpMetricsSnapshot().byMethodStatus.map((r) => r.key);
  assert.equal(keys.some((k) => k === 'WAT|999'), false);
  assert.equal(keys.includes('OTHER|000'), true);
});

test('renderMetrics is valid Prometheus text exposition', () => {
  const text = renderMetrics({
    version: '9.9.9', filesTotal: 3, filesBytes: 10, uploadsOpen: 1, uploadTmpBytes: 2,
    trashEntries: 1, trashBytes: 2, auditEntries: 4, dbSizeBytes: 5,
    diskUsedBytes: 6, diskFreeBytes: 7, diskTotalBytes: 13,
  });
  assert.match(text, /^# TYPE nas_http_requests_total counter$/m);
  assert.match(text, /^nas_http_requests_total\{method="GET",status="200"\} \d+$/m);
  assert.match(text, /^nas_http_request_duration_seconds_bucket\{le="\+Inf"\} \d+$/m);
  assert.match(text, /^nas_build_info\{version="9\.9\.9"\} 1$/m);
  assert.match(text, /^nas_files_total 3$/m);
  assert.match(text, /^nas_disk_total_bytes 13$/m);
  assert.equal(/(Na|undefined)/.test(text), false);
  assert.equal(text.endsWith('\n'), true);

  const vals = [...text.matchAll(/^nas_http_request_duration_seconds_bucket\{le="[^"]+"\} (\d+)$/gm)].map((m) => Number(m[1]));
  for (let i = 1; i < vals.length; i++) assert.ok(vals[i] >= vals[i - 1], 'bucket values must be cumulative');
});
