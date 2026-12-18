import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  UNMATCHED_NAME_MAX,
  UNMATCHED_PREVIEW,
  moreLabel,
  previewUnmatched,
  shortAlbumName,
} from '../src/shared/unmatchedAlbums.ts';

test('a short album name is shown as-is', () => {
  assert.equal(shortAlbumName('Camera'), 'Camera');
  assert.equal(shortAlbumName(' 截图 '), '截图');
});

test('a long marketing-style name is truncated instead of flooding the note', () => {
  const junk = '网易70元撸1年腾讯视频会员+80元实物+各种其他年费vip_qbPartExtractedDir';
  const out = shortAlbumName(junk);
  assert.equal(out.length, UNMATCHED_NAME_MAX);
  assert.ok(out.endsWith('…'));
  assert.ok(out.startsWith('网易70元撸1年腾讯'));
});

test('exactly-at-limit names are untouched, so short names never gain an ellipsis', () => {
  const exact = 'a'.repeat(UNMATCHED_NAME_MAX);
  assert.equal(shortAlbumName(exact), exact);
});

test('collapsed preview lists only the first few names', () => {
  const names = ['Camera', 'Screenshots', 'WeiXin', 'Download', 'Pictures'];
  assert.equal(previewUnmatched(names, false), 'Camera、Screenshots、WeiXin');
  assert.equal(UNMATCHED_PREVIEW, 3);
});

test('expanded preview lists every name, still truncated one by one', () => {
  const names = ['Camera', 'a'.repeat(40), 'Download'];
  const out = previewUnmatched(names, true);
  assert.equal(out.split('、').length, 3);
  assert.ok(!out.includes('a'.repeat(UNMATCHED_NAME_MAX)));
});

test('no ellipsis and no expand control when everything already fits', () => {
  assert.equal(moreLabel(2, false), '');
  assert.equal(moreLabel(3, false), '');
  assert.equal(previewUnmatched(['A', 'B'], false), 'A、B');
});

test('the expand control says how many are hidden, and can collapse again', () => {
  assert.equal(moreLabel(15, false), '展开其余 12 个');
  assert.equal(moreLabel(15, true), '收起');
});

test('an empty list renders an empty string rather than a dangling separator', () => {
  assert.equal(previewUnmatched([], false), '');
  assert.equal(moreLabel(0, false), '');
});
