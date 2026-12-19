import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadFile } from '../src/core/uploader.ts';
import { Ledger } from '../src/shared/ledger.ts';

const MiB = 1024 * 1024;
const data = new Uint8Array(10 * MiB + 17);
for (let i = 0; i < data.length; i++) data[i] = i % 251;

function fixture(chunkSize, received = [], short = false) {
  const file = { key: 'prefix', name: 'a.bin', size: data.length, mtime: 100 };
  const reads = [], sent = [];
  let uploading = false;
  const result = uploadFile(file, '/a.bin', {
    ledger: new Ledger(), deviceId: 'dev', serialChunkReads: true,
    source: {
      async stat() { return file; },
      async readRange(_, { start, length }) {
        if (uploading) reads.push([start, length]);
        return data.subarray(start, start + length - (uploading && short ? 1 : 0));
      },
    },
    client: {
      async initUpload() {
        uploading = true;
        return { uploadId: 'u', chunkSize, received };
      },
      async putChunk(_, index, bytes) {
        assert.deepEqual(bytes, data.subarray(index * chunkSize, (index + 1) * chunkSize));
        sent.push(index);
      },
      async completeUpload() { return { size: file.size }; },
    },
  });
  return { result, reads, sent };
}

test('3 MiB 分片跨 8 MiB 缓存边界，只补读未缓存部分', async () => {
  const { result, reads } = fixture(3 * MiB);
  assert.equal((await result).sent, data.length);
  assert.deepEqual(reads, [[8 * MiB, MiB], [9 * MiB, MiB + 17]]);
});

test('续传跳过首片，末片仍能拼接缓存和补读的尾部', async () => {
  const { result, reads, sent } = fixture(6 * MiB, [0]);
  assert.equal((await result).sent, 4 * MiB + 17);
  assert.deepEqual(reads, [[8 * MiB, 2 * MiB + 17]]);
  assert.deepEqual(sent, [1]);
});

test('分片大于前缀，补读少一字节时禁止发送', async () => {
  const { result, reads, sent } = fixture(16 * MiB, [], true);
  await assert.rejects(result, { code: 'SHORT_READ' });
  assert.deepEqual(reads, [[8 * MiB, 2 * MiB + 17]]);
  assert.deepEqual(sent, []);
});
