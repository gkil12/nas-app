import assert from 'node:assert/strict';
import test from 'node:test';
import { createPinia, setActivePinia } from 'pinia';
import { computed, ref } from 'vue';
import { useTasksStore } from '../src/stores/tasks.ts';
import { useConnectionStore } from '../src/stores/connection.ts';
import { useSettingsStore } from '../src/stores/settings.ts';

function setup() {
  setActivePinia(createPinia());
  useConnectionStore().client = {};
  const store = useTasksStore();
  const queue = store.ensureQueue();
  const saved = [];
  useSettingsStore().persistQueue = rows => saved.push(rows);
  return { store, queue, saved };
}

function entry(key, sourceId = 'a') {
  return { sourceId, file: { key, name: 'x.jpg', size: 3, mtime: 1 }, remotePath: `/${sourceId}/x.jpg` };
}

test('清理任务后释放文件句柄，保留共享句柄和未入队的选择', () => {
  const { store, queue } = setup();
  const registry = store.source.registry;
  for (const key of ['blob:1', 'blob:2', 'blob:3']) {
    store.registerHandle(key, { kind: 'bytes', bytes: new Uint8Array(3) });
  }
  queue.enqueueMany([entry('blob:1'), entry('blob:1', 'b'), entry('blob:2')]);
  store.speeds['a::blob:1'] = 0;
  queue.cancel('a::blob:1');
  queue.cancel('a::blob:2');
  assert.deepEqual(store.speeds, {});
  assert.equal(store.clearFinished(), 2);
  assert.ok(registry.get('blob:1'));
  assert.equal(registry.get('blob:2'), undefined);
  assert.ok(registry.get('blob:3'));
  assert.deepEqual(store.tasks.map(row => row.id), ['b::blob:1']);
  queue.cancel('b::blob:1');
  assert.equal(store.tasks[0].state, 'canceled');
  assert.equal(store.clearFinished(), 1);
  assert.equal(registry.size, 1);
});

test('大批量刷新与落盘无需中间快照，只保存按序可恢复的待办和在途任务', () => {
  const { store, queue, saved } = setup();
  queue.snapshot = () => assert.fail('unnecessary queue snapshot');
  queue.enqueueMany([entry('media:1'), ...Array.from({ length: 20000 }, (_, i) => entry(`blob:${i}`)), entry('media:2'), entry('media:3')]);
  queue.values().next().value.state = 'running';
  queue.cancel('a::media:2');
  store.persistPending();
  assert.equal(store.tasks.length, 20003);
  assert.deepEqual(saved[0].map(row => row.key), ['media:1', 'media:3']);
});

test('首页最近五条与稳定排序一致，覆盖同毫秒、重试、时钟回拨和批量清理', t => {
  const { store, queue } = setup();
  let time = 1000;
  t.mock.method(Date, 'now', () => time);
  const check = () => {
    const expected = store.tasks.filter(x => x.finishedAt).sort((a,b) => b.finishedAt-a.finishedAt).slice(0,5);
    assert.deepEqual(store.recentTasks.map(x => x.id), expected.map(x => x.id));
  };
  queue.enqueueMany(Array.from({length:8}, (_,i) => entry(String(i))));
  for (let i=7;i>=0;i--) {
    queue.cancel(`a::${i}`);
    check();
  }
  for (const stamp of [2000, 500]) {
    assert.ok(queue.retry('a::7'));
    check();
    time = stamp;
    queue.cancel('a::7');
    check();
  }
  queue.enqueueMany([entry('extra')]);
  check();
  store.clearFinished();
  check();
  assert.equal(store.recentTasks.length, 0);
});

test('队列分页保留完整计数，页外取消、重试、批量刷新和加载更多即时生效', () => {
  const { store, queue } = setup();
  queue.pause(); // 重试时不让调度器自动启动其他任务
  const limit = ref(24);
  const page = computed(() => store.queuePage(limit.value));
  assert.equal(page.value.counts.active, 0);
  queue.enqueueMany(Array.from({ length: 60 }, (_, i) => entry(String(i))));
  assert.equal(page.value.active.length, 24);
  queue.cancel('a::59');
  assert.equal(page.value.counts.active, 59);
  assert.equal(page.value.canceled, 1);
  assert.ok(queue.retry('a::59'));
  assert.equal(page.value.canceled, 0);
  const rows = [...queue.values()];
  rows[52].state = 'running';
  rows[53].state = 'failed';
  rows[54].state = 'skipped';
  rows[55].state = 'done';
  queue.enqueueMany([entry('new')]);
  assert.deepEqual(page.value.counts, {active: 58, failed: 1, done: 2});
  assert.equal(page.value.running[0].id, 'a::52');
  assert.equal(page.value.failed[0].id, 'a::53');
  limit.value = 48;
  assert.equal(page.value.active.length, 48);
  for (let i = 0; i < 30; i++) queue.cancel(`a::${i}`);
  limit.value = 24;
  assert.equal(page.value.done.length, 24);
  assert.equal(page.value.counts.done, 32);
  assert.equal(page.value.active[0].id, 'a::30');
  assert.equal(store.clearFinished(), 32);
  assert.equal(page.value.counts.done, 0);
});
