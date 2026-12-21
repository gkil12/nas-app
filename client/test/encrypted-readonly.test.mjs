import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EncryptedReadonlyIndex,
  decryptForPreview,
  displayNameForEncrypted,
  isEncryptedPath,
  readonlyPolicySummary,
  readonlySharePolicy,
} from '../src/core/encryptedReadonly.ts';

test('isEncryptedPath only accepts the .nsn suffix', () => {
  assert.equal(isEncryptedPath('a/b/photo.jpg.nsn'), true);
  assert.equal(isEncryptedPath('a/b/photo.jpg'), false);
  assert.equal(isEncryptedPath('a/b/photo.nsn.jpg'), false);
  assert.equal(isEncryptedPath(''), false);
});

test('displayNameForEncrypted strips .nsn from the basename only', () => {
  assert.equal(displayNameForEncrypted('备份/照片/假期.jpg.nsn'), '假期.jpg');
  assert.equal(displayNameForEncrypted('C:\\nas\\movie.mp4.nsn'), 'movie.mp4');
  assert.equal(displayNameForEncrypted('a/b/plain.txt'), 'plain.txt');
});

test('readonlySharePolicy is list-only and its summary is a Chinese one-liner', () => {
  assert.deepEqual(readonlySharePolicy(), { allowList: true, allowDownload: false, allowUpload: false });
  const text = readonlyPolicySummary(readonlySharePolicy());
  assert.match(text, /只读/);
  assert.doesNotMatch(text, /不安全/);
});

test('readonlyPolicySummary rejects download, upload and non-list policies', () => {
  assert.match(readonlyPolicySummary({ allowList: true, allowDownload: true, allowUpload: false }), /不安全/);
  assert.match(readonlyPolicySummary({ allowList: true, allowDownload: false, allowUpload: true }), /不安全/);
  assert.match(readonlyPolicySummary({ allowList: false, allowDownload: false, allowUpload: false }), /不安全/);
});

test('EncryptedReadonlyIndex adds, lists and searches .nsn entries only', () => {
  const index = new EncryptedReadonlyIndex();
  index.add({ name: '假期.jpg.nsn', path: '/备份/假期.jpg.nsn', size: 123 });
  index.add({ name: '合同.pdf.nsn', path: '/备份/合同.pdf.nsn', size: 456 });
  assert.equal(index.list().length, 2);
  assert.equal(index.search('合同').length, 1);
  assert.equal(index.search('合同')[0].size, 456);
  assert.equal(index.search('').length, 2);
  assert.throws(() => index.add({ name: 'x', path: '/备份/plain.jpg', size: 1 }));
  assert.equal(index.list().length, 2);
});

test('decryptForPreview is exported as an async helper over decryptBytes', () => {
  assert.equal(typeof decryptForPreview, 'function');
  assert.equal(decryptForPreview.length, 2);
});
