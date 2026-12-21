import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAutoBackupWindow, nextEligibleAt } from '../src/backup-window.js';
import { register, parseEligibilityContext } from '../src/routes/backup-window.js';

const at = (h, m, day = 15, s = 0) => new Date(2026, 0, day, h, m, s, 0).getTime();
const weekdayOf = (day = 15) => new Date(2026, 0, day).getDay();
const base = {
  enabled: true,
  requireWifi: false,
  wifiNames: [],
  requireCharging: false,
  daysOfWeek: null,
  windowStartMinute: null,
  windowEndMinute: null,
};
const evalAt = (cfg, context = {}) => evaluateAutoBackupWindow(cfg, { now: at(10, 0), ...context });

test('enabled 必须严格为 true', () => {
  assert.deepEqual(evalAt({ ...base, enabled: false }), { ok: false, reason: 'disabled' });
  assert.deepEqual(evalAt({}), { ok: false, reason: 'disabled' });
  assert.deepEqual(evalAt(null), { ok: false, reason: 'disabled' });
});

test('全默认配置 eligible，返回对象只有 ok/reason', () => {
  assert.deepEqual(evalAt(base), { ok: true, reason: 'eligible' });
  assert.deepEqual(evalAt({ ...base, requireWifi: true }, { networkType: 'wifi' }), { ok: true, reason: 'eligible' });
});

test('requireWifi 要求 networkType === wifi', () => {
  const cfg = { ...base, requireWifi: true };
  assert.equal(evalAt(cfg, { networkType: 'cellular' }).reason, 'no_wifi');
  assert.equal(evalAt(cfg, { networkType: 'none' }).reason, 'no_wifi');
  assert.equal(evalAt(cfg, { networkType: undefined }).reason, 'no_wifi');
  assert.equal(evalAt(cfg, { networkType: 'wifi' }).ok, true);
});

test('wifiNames 白名单逐项匹配，wifiName 未知一律拒绝', () => {
  const cfg = { ...base, wifiNames: ['Home', '5G'] };
  assert.equal(evalAt(cfg, { networkType: 'wifi', wifiName: 'Home' }).ok, true);
  assert.equal(evalAt(cfg, { networkType: 'wifi', wifiName: '5G' }).ok, true);
  assert.equal(evalAt(cfg, { networkType: 'wifi', wifiName: 'Neighbor' }).reason, 'wifi_not_allowed');
  assert.equal(evalAt(cfg, { networkType: 'wifi' }).reason, 'wifi_unknown');
  assert.equal(evalAt(cfg, { networkType: 'wifi', wifiName: null }).reason, 'wifi_unknown');
  assert.equal(evalAt(cfg, { networkType: 'wifi', wifiName: '' }).reason, 'wifi_unknown');
  // 白名单非空时即使不要求 Wi-Fi 也要检查 Wi-Fi 名
  assert.equal(evalAt(cfg, {}).reason, 'wifi_unknown');
});

test('wifiNames 为空数组时不做白名单限制', () => {
  assert.equal(evalAt({ ...base, wifiNames: [] }).ok, true);
  assert.equal(evalAt({ ...base, wifiNames: [] }, { networkType: 'none' }).ok, true);
  assert.equal(evalAt({ ...base, wifiNames: null }).ok, true);
});

test('wifiName 空串是未知，空白字符串不在名单则 wifi_not_allowed', () => {
  assert.equal(evalAt({ ...base, wifiNames: ['Home'] }, { wifiName: '' }).reason, 'wifi_unknown');
  assert.equal(evalAt({ ...base, wifiNames: ['Home'] }, { wifiName: '   ' }).reason, 'wifi_not_allowed');
});

test('requireCharging 必须显式 true', () => {
  const cfg = { ...base, requireCharging: true };
  assert.equal(evalAt(cfg, { charging: false }).reason, 'not_charging');
  assert.equal(evalAt(cfg, {}).reason, 'not_charging');
  assert.equal(evalAt(cfg, { charging: true }).ok, true);
  assert.equal(evalAt({ ...base, requireCharging: false }, { charging: false }).ok, true);
});

test('daysOfWeek 空/null 不限制；非空按本地 getDay 判断', () => {
  assert.equal(evalAt({ ...base, daysOfWeek: [] }).ok, true);
  const day = weekdayOf(15);
  assert.equal(evalAt({ ...base, daysOfWeek: [day] }).ok, true);
  assert.equal(evalAt({ ...base, daysOfWeek: [(day + 1) % 7] }).reason, 'out_of_window');
});

test('普通窗口 [start, end) 左闭右开', () => {
  const cfg = { ...base, windowStartMinute: 9 * 60, windowEndMinute: 18 * 60 };
  assert.equal(evalAt(cfg, { now: at(9, 0) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(9, 1) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(17, 59) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(18, 0) }).reason, 'out_of_window');
  assert.equal(evalAt(cfg, { now: at(8, 59, 15, 59) }).reason, 'out_of_window');
  assert.equal(evalAt(cfg, { now: at(0, 0) }).reason, 'out_of_window');
});

test('跨午夜窗口：start > end 时 [start,24:00) ∪ [00:00,end)', () => {
  const cfg = { ...base, windowStartMinute: 22 * 60, windowEndMinute: 6 * 60 };
  assert.equal(evalAt(cfg, { now: at(22, 0) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(23, 59) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(0, 0) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(5, 59) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(6, 0) }).reason, 'out_of_window');
  assert.equal(evalAt(cfg, { now: at(21, 59) }).reason, 'out_of_window');
  assert.equal(evalAt(cfg, { now: at(12, 0) }).reason, 'out_of_window');
});

test('星期与时段同时满足才 eligible', () => {
  const day = weekdayOf(15);
  const cfg = { ...base, daysOfWeek: [day], windowStartMinute: 60, windowEndMinute: 120 };
  assert.equal(evalAt(cfg, { now: at(1, 30) }).ok, true);
  assert.equal(evalAt(cfg, { now: at(3, 0) }).reason, 'out_of_window');
  assert.equal(evalAt(cfg, { now: at(1, 30, 16) }).reason, 'out_of_window');
});

test('nextEligibleAt：立即满足返回 now，窗口外返回下一窗口起点，不可满足返回 null', () => {
  const windowed = { ...base, windowStartMinute: 9 * 60, windowEndMinute: 18 * 60 };
  assert.equal(nextEligibleAt(windowed, { now: at(10, 0) }), at(10, 0));
  assert.equal(nextEligibleAt(windowed, { now: at(8, 0) }), at(9, 0));
  assert.equal(nextEligibleAt(windowed, { now: at(18, 30) }), at(9, 0, 16));
  assert.equal(nextEligibleAt({ ...base, windowStartMinute: 22 * 60, windowEndMinute: 6 * 60 }, { now: at(12, 0) }), at(22, 0));
  assert.equal(nextEligibleAt({ ...base, enabled: false }, { now: at(10, 0) }), null);
  assert.equal(nextEligibleAt({ ...base, requireWifi: true }, { now: at(10, 0) }), null);
});

test('parseEligibilityContext 解析合法 query 并校验非法值', () => {
  const ctx = parseEligibilityContext(new URLSearchParams('networkType=wifi&wifiName=Home&charging=true&now=1700000000000'));
  assert.equal(ctx.networkType, 'wifi');
  assert.equal(ctx.wifiName, 'Home');
  assert.equal(ctx.charging, true);
  assert.equal(ctx.now, 1700000000000);
  assert.equal(parseEligibilityContext(new URLSearchParams('charging=false')).charging, false);
  assert.equal(parseEligibilityContext(new URLSearchParams('charging=1')).charging, true);
  assert.equal(parseEligibilityContext(new URLSearchParams('charging=0')).charging, false);
  assert.equal(parseEligibilityContext(new URLSearchParams('')).networkType, undefined);
  assert.equal(typeof parseEligibilityContext(new URLSearchParams('')).now, 'number');
  assert.throws(() => parseEligibilityContext(new URLSearchParams('networkType=5g')), (e) => e.status === 400 && e.code === 'BAD_PARAM');
  assert.throws(() => parseEligibilityContext(new URLSearchParams('charging=maybe')), (e) => e.status === 400 && e.code === 'BAD_PARAM');
  assert.throws(() => parseEligibilityContext(new URLSearchParams('now=abc')), (e) => e.status === 400 && e.code === 'BAD_PARAM');
  assert.throws(() => parseEligibilityContext(new URLSearchParams('now=-1')), (e) => e.status === 400 && e.code === 'BAD_PARAM');
});

test('GET /api/v1/backup/eligible：auth 后只读返回 {ok,evaluation,checkedAt}', async () => {
  const cfg = { ...base, requireWifi: true, wifiNames: ['Home'], requireCharging: true };
  let seenAuth = 0;
  let seenQuery;
  const service = {
    async auth(ctx) { seenAuth += 1; assert.ok(ctx.principal); return { key: 'device:1:root' }; },
    config(a) { assert.equal(a.key, 'device:1:root'); return cfg; },
  };
  let handler;
  const router = { add(method, path, fn) { assert.equal(method, 'GET'); assert.equal(path, '/api/v1/backup/eligible'); handler = fn; } };
  register(router, service);
  assert.equal(typeof handler, 'function');

  let statusCode;
  let body;
  const res = { writeHead(s) { statusCode = s; }, end(buf) { body = JSON.parse(Buffer.from(buf).toString('utf8')); } };
  const ctx = { principal: { kind: 'device', id: '1' }, query: new URLSearchParams('networkType=wifi&wifiName=Home&charging=true') };
  await handler({}, res, {}, ctx);
  seenQuery = ctx.query;
  assert.equal(statusCode, 200);
  assert.equal(seenAuth, 1);
  assert.equal(body.ok, true);
  assert.deepEqual(body.evaluation, { ok: true, reason: 'eligible' });
  assert.equal(typeof body.checkedAt, 'number');
  assert.ok(seenQuery);

  // 不满足时依然 200，evaluation 给出原因
  const res2 = { writeHead(s) { statusCode = s; }, end(buf) { body = JSON.parse(Buffer.from(buf).toString('utf8')); } };
  ctx.query = new URLSearchParams('networkType=cellular&charging=false');
  await handler({}, res2, {}, ctx);
  assert.equal(statusCode, 200);
  assert.equal(body.ok, true);
  assert.equal(body.evaluation.reason, 'no_wifi');

  // 非法 query 以 HttpError 400 抛出
  ctx.query = new URLSearchParams('networkType=5g');
  await assert.rejects(handler({}, res2, {}, ctx), (e) => e.status === 400 && e.code === 'BAD_PARAM');
});
