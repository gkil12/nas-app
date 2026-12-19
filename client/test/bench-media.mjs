// Run from client: node --import ./test/register.mjs test/bench-media.mjs
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { NasClient } from '../src/api/client.ts';

const body = Buffer.alloc(64 * 1024, 42);
let hits = 0;
const server = createServer((req, res) => {
  hits++;
  res.writeHead(200, { 'content-type': 'image/jpeg' });
  res.end(body);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const options = {
  baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'bench',
  http: { async send({ url }) {
    const r = await fetch(url);
    return { status: r.status, headers: Object.fromEntries(r.headers), binary: await r.arrayBuffer() };
  } },
};
const control = new NasClient(options);
// Isolate deduplication without changing encoding or transport.
control.shareRead = (_, read) => read();
const current = new NasClient(options);
try {
  for (const distinct of [1, 10, 20]) {
    const samples = [[], []];
    for (let i = -6; i < 40; i++) {
      for (const k of i % 2 ? [1, 0] : [0, 1]) {
        const client = k ? current : control;
        hits = 0;
        const t = performance.now();
        const results = await Promise.all(Array.from({length: 20}, (_, j) => client.photoThumbnail('/' + (j % distinct))));
        const ms = performance.now() - t;
        assert.equal(hits, k ? distinct : 20);
        assert.ok(results.every(x => x.bytes.byteLength === body.length));
        if (i >= 0) samples[k].push(ms);
      }
    }
    const medians = samples.map(a => { a.sort((x,y) => x-y); return (a[19]+a[20])/2; });
    console.log({distinct, medians, reduction: 100*(1-medians[1]/medians[0])});
  }
} finally { server.close(); }
