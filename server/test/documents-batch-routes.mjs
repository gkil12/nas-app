import assert from 'node:assert/strict';
import { createRouter } from '../src/http.js';
import { register as registerDocuments } from '../src/documents.js';
import { register as registerBatch } from '../src/files-batch.js';

const router = createRouter();
registerDocuments(router);
registerBatch(router);
for (const [method, pathname] of [
  ['GET', '/api/v1/files/preview'],
  ['GET', '/api/v1/files/content'],
  ['POST', '/api/v1/files/batch/move'],
  ['POST', '/api/v1/files/tags'],
  ['POST', '/api/v1/trash/restore-batch'],
  ['POST', '/api/v1/trash/purge-batch'],
]) assert.equal(typeof router.match(method, pathname)?.handler, 'function', `${method} ${pathname}`);
assert.equal(router.match('POST', '/api/v1/files/batch/move').params.constructor, Object);
console.log('documents-batch-routes: PASS');
