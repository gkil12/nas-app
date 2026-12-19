import assert from 'node:assert/strict';
import test from 'node:test';
import { guestInboxApiPath } from '../public/upload-manager.js';

test('web inbox admin API shares NAS routes while keeping visitor APIs under inbox namespace', () => {
  assert.equal(guestInboxApiPath('/api/admin/collections'), '/api/v1/guest-inbox/admin/collections');
  assert.equal(guestInboxApiPath('/api/uploads'), '/api/v1/guest-inbox/uploads');
  assert.equal(guestInboxApiPath('/api/v1/admin/login'), '/api/v1/admin/login');
});
