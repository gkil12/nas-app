import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BACKUP_ROWS,
  ONBOARD_STEPS,
  clampStep,
  dotState,
  entryLabel,
  isLastStep,
  nextStep,
  prevStep,
  shouldOfferOnboarding,
} from '../src/shared/onboard.ts';

test('the walkthrough is exactly three steps, numbered 1..3', () => {
  assert.deepEqual(ONBOARD_STEPS.map((s) => s.step), [1, 2, 3]);
  for (const step of ONBOARD_STEPS) {
    assert.ok(step.title.length > 0, `第 ${step.step} 步缺标题`);
    assert.ok(step.hint.length > 0, `第 ${step.step} 步缺说明`);
    // 「欢迎使用」这类空话不算标题：得说清这一步在干什么
    assert.doesNotMatch(step.title, /欢迎/, `第 ${step.step} 步标题是空话`);
  }
});

test('clampStep keeps any number inside 1..3', () => {
  assert.equal(clampStep(0), 1);
  assert.equal(clampStep(-4), 1);
  assert.equal(clampStep(1), 1);
  assert.equal(clampStep(2.4), 2);
  assert.equal(clampStep(2.6), 3);
  assert.equal(clampStep(3), 3);
  assert.equal(clampStep(9), 3);
  assert.equal(clampStep(Number.NaN), 1);
  // 非有限数没有「第几」可言，一律回到第 1 步：起点是唯一安全的默认
  assert.equal(clampStep(Number.POSITIVE_INFINITY), 1);
});

test('stepping never walks off either end', () => {
  assert.equal(nextStep(1), 2);
  assert.equal(nextStep(2), 3);
  assert.equal(nextStep(3), 3);
  assert.equal(prevStep(1), 1);
  assert.equal(prevStep(2), 1);
  assert.equal(prevStep(3), 2);
});

test('only step 3 is the last one', () => {
  assert.equal(isLastStep(1), false);
  assert.equal(isLastStep(2), false);
  assert.equal(isLastStep(3), true);
});

test('the entry stays while there is no profile, and only then', () => {
  // 没连上过 → 入口在（走没走过都不影响：跳过一次也不该再也找不到这条路）
  assert.equal(shouldOfferOnboarding({ hasProfile: false }), true);
  // 已经连过 → 不需要首次引导
  assert.equal(shouldOfferOnboarding({ hasProfile: true }), false);
});

test('the entry label switches from first-use to continue', () => {
  assert.match(entryLabel(false), /第一次用/);
  assert.match(entryLabel(true), /继续设置/);
  assert.notEqual(entryLabel(false), entryLabel(true));
});

test('all three backup categories default to on, matching the real defaults', () => {
  assert.deepEqual(BACKUP_ROWS.map((r) => r.key), ['photos', 'videos', 'contacts']);
  for (const row of BACKUP_ROWS) {
    assert.equal(row.on, true, `${row.name} 默认没开`);
    assert.ok(row.note.length > 0, `${row.name} 缺说明`);
  }
  // 引导里的名字得是用户能懂的中文，不是 photos / contacts 这种键名
  for (const row of BACKUP_ROWS) assert.doesNotMatch(row.name, /^[a-z]+$/i);
});

test('dots mark passed steps as done and the current one as active', () => {
  assert.deepEqual(dotState(1).map((d) => d.active), [true, false, false]);
  assert.deepEqual(dotState(2).map((d) => d.done), [true, false, false]);
  assert.deepEqual(dotState(2).map((d) => d.active), [false, true, false]);
  assert.deepEqual(dotState(3).map((d) => d.done), [true, true, false]);
  assert.deepEqual(dotState(3).map((d) => d.active), [false, false, true]);
});

test('the onboarded flag is stored as 1 and anything else reads as not done', async () => {
  const store = new Map();
  globalThis.uni = {
    getStorageSync: (key) => (store.has(key) ? store.get(key) : ''),
    setStorageSync: (key, value) => { store.set(key, value); },
    removeStorageSync: (key) => { store.delete(key); },
  };
  const storage = await import('../src/platform/storage.ts');
  try {
    assert.equal(storage.loadOnboarded(), false, '干净安装时应视为没走过');
    storage.markOnboarded();
    assert.equal(store.get(storage.KEYS.onboard), '1', '落盘值必须是 1');
    assert.equal(storage.loadOnboarded(), true);
    store.set(storage.KEYS.onboard, 'yes');
    assert.equal(storage.loadOnboarded(), false, '脏值只当没走过，不能当走过');
    storage.clearOnboarded();
    assert.equal(storage.loadOnboarded(), false);
    assert.equal(store.has(storage.KEYS.onboard), false);
  } finally {
    delete globalThis.uni;
  }
});
