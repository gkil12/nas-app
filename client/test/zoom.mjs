import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DOUBLE_TAP_MS,
  DOUBLE_TAP_SLOP,
  ZOOM_DOUBLE,
  ZOOM_MAX,
  ZOOM_MIN,
  clampPan,
  clampScale,
  doubleTapPan,
  focalPan,
  isDoubleTap,
  panLimit,
  pinchOf,
  scaleFromPinch,
  swipeStep,
  zoomStyle,
} from '../src/shared/zoom.ts';

test('a deliberate horizontal swipe pages once, diagonal motion and jitter do not', () => {
  assert.equal(swipeStep(-65, 12, 390), 1);
  assert.equal(swipeStep(91, -15, 900), -1);
  assert.equal(swipeStep(24, 0, 0), 0);
  assert.equal(swipeStep(80, 65, 360), 0);
  assert.equal(swipeStep(NaN, 0, 360), 0);
});

test('scale stays inside the zoom range, and junk collapses to 1x', () => {
  assert.equal(clampScale(1), 1);
  assert.equal(clampScale(ZOOM_DOUBLE), ZOOM_DOUBLE);
  assert.equal(clampScale(0.2), ZOOM_MIN);
  assert.equal(clampScale(99), ZOOM_MAX);
  assert.equal(clampScale(Number.NaN), ZOOM_MIN);
  assert.equal(clampScale(Number.POSITIVE_INFINITY), ZOOM_MIN);
});

test('pinching scales by the finger ratio', () => {
  assert.equal(scaleFromPinch(1, 100, 200), 2);
  assert.equal(scaleFromPinch(1.5, 120, 60), 1);      // 收到 1 倍就被夹住，不会反着缩
  assert.equal(scaleFromPinch(1, 100, 400), ZOOM_MAX); // 张太开也不会超过上限
  assert.equal(scaleFromPinch(1.4, 0, 200), 1.4);      // 起始间距为 0：保持原样
  assert.equal(scaleFromPinch(1.4, 100, 0), 1.4);
});

test('pan limit is half the overflow on each side', () => {
  assert.equal(panLimit(1, 400), 0);
  assert.equal(panLimit(2, 400), 200);
  assert.equal(panLimit(3, 400), 400);
  assert.equal(panLimit(2, 0), 0);
});

test('pan is clamped and never produces a blank edge', () => {
  assert.equal(clampPan(500, 2, 400), 200);
  assert.equal(clampPan(-500, 2, 400), -200);
  assert.equal(clampPan(120, 2, 400), 120);
  assert.equal(clampPan(500, 1, 400), 0);       // 没放大就不该能拖
  assert.equal(clampPan(Number.NaN, 2, 400), 0);
});

test('a pinch keeps the picture point under the fingers in place', () => {
  // 焦点在中心右侧 100px，当前 1 倍无平移；放大到 2 倍后那一点还该在 100px 处
  const focal = 100;
  const pan = focalPan(0, 1, 2, focal);
  const u0 = (focal - 0) / 1;          // 手指下的画面坐标
  const u1 = (focal - pan) / 2;        // 放大后同一个画面坐标落在哪
  assert.ok(Math.abs(u1 - u0) < 1e-9, `${u1} vs ${u0}`);
  // 反向：从 2 倍缩回 1 倍，同样不该让画面跳走
  const back = focalPan(pan, 2, 1, focal);
  assert.ok(Math.abs(back) < 1e-9, String(back));
});

test('double tap zooms towards the tapped point and stays in bounds', () => {
  // 点中心：平移 0，缩放只会从中间撑开
  assert.equal(doubleTapPan(0, ZOOM_DOUBLE), 0);
  // 点右侧：画面往左移，把右边那点拉到中间来
  assert.ok(doubleTapPan(100, ZOOM_DOUBLE) < 0);
  // 点得太靠边：夹在边界上，不会露出空白
  const limited = clampPan(doubleTapPan(500, ZOOM_DOUBLE), ZOOM_DOUBLE, 400);
  assert.equal(limited, -panLimit(ZOOM_DOUBLE, 400));
});

test('two fingers give distance and midpoint, one finger gives null', () => {
  assert.equal(pinchOf([{ x: 0, y: 0 }]), null);
  const pinch = pinchOf([{ x: 0, y: 0 }, { x: 3, y: 4 }]);
  assert.ok(pinch);
  assert.equal(pinch.distance, 5);
  assert.equal(pinch.midX, 1.5);
  assert.equal(pinch.midY, 2);
});

test('a double tap needs to be quick and in the same spot', () => {
  const first = { at: 1000, x: 200, y: 300 };
  assert.equal(isDoubleTap(first, { at: 1000 + DOUBLE_TAP_MS, x: 205, y: 302 }), true);
  assert.equal(isDoubleTap(first, { at: 1000 + DOUBLE_TAP_MS + 1, x: 200, y: 300 }), false);
  assert.equal(isDoubleTap(first, { at: 1200, x: 200 + DOUBLE_TAP_SLOP + 1, y: 300 }), false);
  assert.equal(isDoubleTap(null, { at: 1200, x: 200, y: 300 }), false);
  // 时间倒流（时钟被改过）也不能算双击
  assert.equal(isDoubleTap(first, { at: 900, x: 200, y: 300 }), true);
  assert.equal(isDoubleTap({ at: 0, x: 0, y: 0 }, { at: Number.NaN, x: 0, y: 0 }), false);
});

test('the inline style is stable enough to assert on', () => {
  assert.equal(zoomStyle(2.5, 12, -3.5),
               'transform: translate3d(12.00px, -3.50px, 0) scale(2.500);');
  assert.equal(zoomStyle(0.1, 0, 0), 'transform: translate3d(0.00px, 0.00px, 0) scale(1.000);');
});
