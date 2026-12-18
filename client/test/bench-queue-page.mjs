// node --import ./test/register.mjs test/bench-queue-page.mjs
import { createPinia, setActivePinia } from 'pinia';
import { computed } from 'vue';
import assert from 'node:assert/strict';
import { useTasksStore } from '../src/stores/tasks.ts';
import { useConnectionStore } from '../src/stores/connection.ts';

function original(rows) {
  const r = { active: [], failed: [], done: [], running: [], canceled: 0 };
  for (const task of rows) {
    const state = task.state;
    if (state === 'running' || state === 'pending') {
      r.active.push(task);
      if (state === 'running') r.running.push(task);
    } else if (state === 'failed') r.failed.push(task);
    else {
      r.done.push(task);
      if (state === 'canceled') r.canceled++;
    }
  }
  return { active: r.active.length, list: r.active.slice(0, 24) };
}
for (const n of [100, 1000, 10000]) {
  const open = [], update = [];
  for (let round = 0; round < 25; round++) {
    setActivePinia(createPinia());
    useConnectionStore().client = {};
    const store = useTasksStore();
    const q = store.ensureQueue();
    q.enqueueMany(Array.from({length:n}, (_, i) => ({sourceId:'s',file:{key:String(i),name:'x',size:1,mtime:1},remotePath:`/${i}`})));
    const page = computed(() => {
      if (process.argv.includes('--baseline')) return original(store.tasks);
      const groups = store.queuePage(24);
      return { active: groups.counts.active, list: groups.active };
    });
    const start = performance.now();
    const first = page.value;
    if (round >= 5) open.push(performance.now() - start);
    assert.equal(first.active, n);
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      q.cancel(`s::${i}`);
      const next = page.value;
      if (round >= 5) update.push(performance.now() - t);
      assert.equal(next.active, n-i-1);
      assert.equal(next.list.length, 24);
      assert.equal(next.list[0].id, `s::${i+1}`);
    }
    store.$dispose();
  }
  for (const [name, samples] of Object.entries({open,update})) {
    samples.sort((a,b)=>a-b);
    const mid = samples.length/2;
    console.log(n, name, (samples[mid-1]+samples[mid])/2, samples[Math.ceil(samples.length*.95)-1]);
  }
}
