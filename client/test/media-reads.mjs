import test from 'node:test';
import assert from 'node:assert/strict';
import { NasClient } from '../src/api/client.ts';

function fixture() {
  const requests = [];
  const http = { send: ({ url }) => new Promise(resolve => requests.push({ url, resolve })) };
  const client = token => new NasClient({ http, token, baseUrl: 'https://nas.test' });
  return { requests, client };
}
const image = { status: 200, binary: Uint8Array.of(1, 2, 3).buffer, headers: { 'content-type': 'image/jpeg' } };

test('并发同图只请求一次，尺寸和客户端隔离，完成后可刷新', async () => {
  const { requests, client } = fixture();
  const nas = client('a');
  const batch = Array.from({ length: 20 }, () => nas.photoThumbnail('/照片.jpg'));
  assert.equal(requests.length, 1);
  batch.push(nas.photoThumbnail('/照片.jpg', 'medium'), client('b').photoThumbnail('/照片.jpg'));
  assert.equal(requests.length, 3);
  requests.forEach(r => r.resolve(image));
  const results = await Promise.all(batch);
  assert.equal(results[0].dataUrl, 'data:image/jpeg;base64,AQID');
  assert.equal(results[0], results[19]);
  const refresh = nas.photoThumbnail('/照片.jpg');
  assert.equal(requests.length, 4);
  requests[3].resolve(image);
  await refresh;
});

test('切线后旧请求结束不会清掉新请求，失败后可重试', async () => {
  const { requests, client } = fixture();
  const nas = client('a');
  const old = nas.photoThumbnail('/x');
  nas.switchRoute('https://lan.test');
  const current = nas.photoThumbnail('/x');
  assert.match(requests[1].url, /^https:\/\/lan\.test\//);
  requests[0].resolve(image);
  await old;
  assert.equal(nas.photoThumbnail('/x'), current);
  requests[1].resolve({ status: 503 });
  await assert.rejects(current, /503/);
  const retry = nas.photoThumbnail('/x');
  requests[2].resolve(image);
  await retry;
});

test('目录按路径与递归选项合并，刷新重新读取', async () => {
  const { requests, client } = fixture();
  const nas = client('a');
  const first = nas.photoDirectory('/a');
  assert.equal(first, nas.photoDirectory('/a', { deep: false }));
  const other = [nas.photoDirectory('/a', { deep: true }), nas.photoDirectory('/b')];
  assert.equal(requests.length, 3);
  requests.forEach(r => r.resolve({ status: 200, text: '{}' }));
  await Promise.all([first, ...other]);
  const refresh = nas.photoDirectory('/a');
  requests[3].resolve({ status: 200, text: '{"total":2}' });
  assert.equal((await refresh).total, 2);
});
