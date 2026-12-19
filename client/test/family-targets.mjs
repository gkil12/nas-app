import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchAlbums, normalizeAlbumName, unmatchedAlbums } from '../src/shared/familyTargets.ts';
import { inUploadRoots, uploadFolder } from '../src/shared/uploadFolder.ts';
import { resolveRemotePath } from '../src/shared/plan.ts';

test('manual upload respects assigned folders and their boundaries', () => {
  const roots = ['/家/甲', '/家/共享'];
  for (const path of ['/家/甲', '/家/共享/旅行/照片']) assert.ok(inUploadRoots(path, roots));
  for (const path of ['/家', '/家/甲乙', '/家/甲/../乙', '/家/甲//a', '/家/甲/a\\b']) {
    assert.equal(inUploadRoots(path, roots), false);
  }
  assert.equal(inUploadRoots('/家', []), false);
  assert.ok(inUploadRoots('/家/共享', ['/']));
});

test('manual upload writes directly into the selected folder', () => {
  const folder = '/家/共享/旅行 照片';
  const path = resolveRemotePath(uploadFolder(folder), {
    fileName: 'IMG.jpg', albumName: '相机', deviceName: '手机', takenAt: Date.now(),
  });
  assert.equal(path.slice(0, path.lastIndexOf('/')), folder);
});

/**
 * 这些断言锁的是「内容」页真机上出过的那次故障：
 * 小米平板（MIUI / Android 13）DCIM/Camera 下有 105 张图、MediaStore 里
 * bucket_display_name 就是 `Camera`，但页面固定显示「这台手机上没找到
 * 『相机胶卷』对应的相册」。原因是 `PHOTO_ALBUM_RULES` 里没有 `album`
 * 这一条，`matchAlbums()` 按契约返回 `[]`。
 */
const album = (name, count = 10, id = name.toLowerCase()) => ({ id, name, count });

test('album source matches the Camera bucket as high confidence', () => {
  const hits = matchAlbums([album('Camera', 105)], 'album');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].album.name, 'Camera');
  assert.equal(hits[0].confidence, 'high');
});

test('album source also matches Chinese bucket names', () => {
  for (const name of ['相机', '相机胶卷', 'Camera Roll']) {
    const hits = matchAlbums([album(name)], 'album');
    assert.equal(hits.length, 1, `应命中 ${name}`);
    assert.equal(hits[0].confidence, 'high');
  }
});

test('album source never swallows screenshot or chat buckets', () => {
  const buckets = [
    album('Screenshots'),
    album('ScreenRecorder'),
    album('WeiXin'),
    album('QQ_Images'),
    album('pddPic'),
    album('Douyin'),
  ];
  assert.deepEqual(matchAlbums(buckets, 'album'), []);
});

test('screenshot source matches the screenshots bucket and not the camera bucket', () => {
  const hits = matchAlbums([album('Screenshots', 2), album('Camera', 105)], 'screenshot');
  assert.deepEqual(hits.map((h) => h.album.name), ['Screenshots']);
  assert.equal(hits[0].confidence, 'high');
});

test('screenshot source rejects the screen-recording bucket', () => {
  assert.deepEqual(matchAlbums([album('ScreenRecorder')], 'screenshot'), []);
});

test('wechat source still ignores the camera bucket', () => {
  const hits = matchAlbums([album('Camera'), album('WeiXin', 3)], 'wechatPhoto');
  assert.deepEqual(hits.map((h) => h.album.name), ['WeiXin']);
});

test('unmatchedAlbums lists every bucket that did not match', () => {
  const buckets = [album('Camera'), album('WeiXin'), album('Screenshots')];
  const hits = matchAlbums(buckets, 'album');
  assert.deepEqual(unmatchedAlbums(buckets, hits).map((a) => a.name), ['WeiXin', 'Screenshots']);
});

test('normalizeAlbumName strips separators and full-width spaces', () => {
  assert.equal(normalizeAlbumName('Camera_Roll'), 'cameraroll');
  assert.equal(normalizeAlbumName(' 相机\u3000胶卷 '), '相机胶卷');
});
