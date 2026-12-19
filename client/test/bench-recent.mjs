// node --import ./test/register.mjs test/bench-recent.mjs
import { createPinia, setActivePinia } from 'pinia';
import { computed } from 'vue';
import { useTasksStore } from '../src/stores/tasks.ts';
import { useConnectionStore } from '../src/stores/connection.ts';
import assert from 'node:assert/strict';
const realNow = Date.now;
let tick = realNow();
Date.now = () => ++tick;
for (const n of [100, 1000, 10000]) {
  for (const mode of ['sort', 'recent']) {
  setActivePinia(createPinia());
  useConnectionStore().client = {};
  const store = useTasksStore();
  const queue = store.ensureQueue();
  queue.enqueueMany(Array.from({length:n}, (_,i) => ({sourceId:'s',file:{key:String(i),name:'x',size:1,mtime:1},remotePath:`/${i}`})));
  const recent = computed(() => mode === 'recent' ? store.recentTasks : store.tasks.filter(t => t.finishedAt).sort((a,b) => b.finishedAt-a.finishedAt).slice(0,5));
  for(let i=0;i<n-50;i++) queue.cancel(`s::${i}`);
  const times=[];
  for(let i=n-50;i<n;i++) {
    const start=performance.now();
    queue.cancel(`s::${i}`);
    const rows=recent.value;
    times.push(performance.now()-start);
    assert.equal(rows.length,5);
    assert.equal(rows[0].id, `s::${i}`);
  }
  const sorted=times.slice(10).sort((a,b)=>a-b);
  console.log({mode,n,medianMs:(sorted[19]+sorted[20])/2,p95Ms:sorted[37]});
  }
}
Date.now = realNow;
