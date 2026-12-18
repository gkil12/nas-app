import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RESUME_MAX_AGE,
  RESUME_MIN_POSITION,
  RESUME_TAIL,
  canResume,
  makeResume,
  normalizeResume,
} from '../src/shared/resume.ts';
import { ratioFromX, secondsFromRatio, trackOf } from '../src/shared/scrub.ts';

const NOW = 1_767_000_000_000;
const good = {
  path: '/volume1/family/音乐/试听.wav',
  name: '试听.wav',
  kind: 'audio',
  position: 18,
  duration: 30,
  updatedAt: NOW,
};

test('续听点：读回来的东西一律当不可信', () => {
  assert.equal(normalizeResume(null), null);
  assert.equal(normalizeResume({}), null);
  assert.equal(normalizeResume({ ...good, path: '' }), null);
  assert.equal(normalizeResume({ ...good, kind: 'image' }), null);
  assert.equal(normalizeResume({ ...good, position: '18' }), null);
  assert.equal(normalizeResume({ ...good, position: Number.NaN }), null);
  // 位置超过总长：多半是换了文件或旧记录，续上去会「一开就结束」
  assert.equal(normalizeResume({ ...good, position: 31 }), null);
  assert.equal(normalizeResume({ ...good, duration: 0 }), null);
  assert.equal(normalizeResume({ ...good, updatedAt: 'yesterday' }), null);
});

test('续听点：缺名字时用路径末段兜底', () => {
  const point = normalizeResume({ ...good, name: '' });
  assert.equal(point.name, '试听.wav');
  assert.equal(normalizeResume({ ...good, name: 42 }).name, '试听.wav');
});

test('续听点：太短、太靠末尾、过期都不续', () => {
  assert.equal(canResume({ ...good, position: RESUME_MIN_POSITION - 0.1 }, NOW), false);
  assert.equal(canResume({ ...good, position: RESUME_MIN_POSITION }, NOW), true);
  assert.equal(canResume({ ...good, position: 30 - RESUME_TAIL }, NOW), true);
  assert.equal(canResume({ ...good, position: 30 - RESUME_TAIL + 0.5 }, NOW), false);
  assert.equal(canResume({ ...good, position: 30 - RESUME_TAIL - 1 }, NOW), true);
  assert.equal(canResume(good, NOW + RESUME_MAX_AGE), true);
  assert.equal(canResume(good, NOW + RESUME_MAX_AGE + 1), false);
  // 时钟回拨：宁可当作废，也别信一个「未来」的位置
  assert.equal(canResume(good, NOW - 1000), false);
});

test('续听点：不值得续时必须返回 null（调用方据此清掉旧记录）', () => {
  const item = { path: good.path, name: good.name, kind: 'audio' };
  assert.equal(makeResume(item, 2, 30, NOW), null);
  assert.equal(makeResume(item, 29, 30, NOW), null);
  assert.equal(makeResume(item, 18, 0, NOW), null);
  const point = makeResume(item, 18, 30, NOW);
  assert.deepEqual(point, good);
});

test('拖动换算：进度条几何由布局常量决定，不靠测量', () => {
  const track = trackOf(375);
  assert.deepEqual(track, { left: 36, width: 303 });
  // 屏幕正中间 → 0.5（36 + 303/2 = 187.5）
  assert.equal(ratioFromX(187.5, track), 0.5);
  assert.equal(ratioFromX(0, track), 0);
  assert.equal(ratioFromX(375, track), 1);
  assert.equal(ratioFromX(36, track), 0);
  assert.equal(ratioFromX(339, track), 1);
});

test('拖动换算：宽度为 0 或坐标不是数字时不产生 NaN', () => {
  assert.equal(ratioFromX(100, { left: 36, width: 0 }), 0);
  assert.equal(ratioFromX(Number.NaN, trackOf(375)), 0);
  assert.equal(ratioFromX(Number.POSITIVE_INFINITY, trackOf(375)), 1);
});

test('比例换算成秒：时长未知就不动，比例越界先夹住', () => {
  assert.equal(secondsFromRatio(0.5, 30), 15);
  assert.equal(secondsFromRatio(0.5, 0), 0);
  assert.equal(secondsFromRatio(2, 30), 30);
  assert.equal(secondsFromRatio(-1, 30), 0);
});
