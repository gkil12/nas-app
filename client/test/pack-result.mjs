import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { checkPackResult } from '../tools/check-pack-result.mjs';

test('quota rejection is failure even when CLI exits zero', () => {
  assert.equal(checkPackResult('你今天已打包很多次了，让云打包服务器休息休息吧').ok, false);
});
test('compile success alone does not prove APK completion', () => {
  assert.equal(checkPackResult('项目编译成功').ok, false);
});
test('completed cloud build supplies a download URL', () => {
  assert.deepEqual(checkPackResult('\x1b[32mhttps://app.liuyingyong.cn/build/download/abc123\x1b[0m\r\n'), {
    ok: true, downloadUrl: 'https://app.liuyingyong.cn/build/download/abc123',
  });
});
test('CLI failure overrides download text', () => {
  assert.equal(checkPackResult('https://app.liuyingyong.cn/build/download/abc123', 1).ok, false);
});
