import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { canShareLink, copySharedLink, shareLink } from '../src/platform/share.ts';
import { canOpen, canSave, openDocType, openOnDevice, saveToDevice } from '../src/platform/save.ts';
import { NasClient } from '../src/api/client.ts';

const originals = new Map(
  ['navigator', 'uni', 'plus', 'document'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
);
function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

const url = 'https://nas.example/api/v1/media/open?t=short-lived-payload&s=signature&dl=1';

test('share capability is optional on App/older browsers', () => {
  setGlobal('navigator', undefined);
  assert.equal(canShareLink(), false);
  setGlobal('navigator', { share: async () => {} });
  assert.equal(canShareLink(), true);
});

test('system share receives only the generated URL and title', async () => {
  let data;
  setGlobal('navigator', { share: async (value) => { data = value; } });
  const out = await shareLink('项目合同.pdf', url);
  assert.deepEqual(data, { title: '项目合同.pdf', url });
  assert.deepEqual(out, { ok: true, via: 'system', message: '已交给系统分享' });
});

test('system share cancellation is not reported as success', async () => {
  const cancelled = new Error('User cancelled');
  cancelled.name = 'AbortError';
  setGlobal('navigator', { share: async () => { throw cancelled; } });
  const out = await shareLink('项目合同.pdf', url);
  assert.equal(out.ok, false);
  assert.equal(out.cancelled, true);
  assert.equal(out.message, '已取消分享');
});

test('system share failures remain actionable', async () => {
  setGlobal('navigator', { share: async () => { throw new Error('Permission denied'); } });
  const out = await shareLink('项目合同.pdf', url);
  assert.equal(out.ok, false);
  assert.match(out.message, /Permission denied/);
});

test('unsupported system share and an empty URL do nothing', async () => {
  let calls = 0;
  setGlobal('navigator', undefined);
  assert.equal((await shareLink('file', url)).via, 'none');
  setGlobal('navigator', { share: async () => { calls++; } });
  assert.equal((await shareLink('file', '')).ok, false);
  assert.equal(calls, 0);
});

test('browser clipboard copies the complete signed link without uni fallback', async () => {
  let text;
  let calls = 0;
  setGlobal('navigator', { clipboard: { writeText: async (value) => { text = value; } } });
  setGlobal('uni', { setClipboardData: () => { calls++; } });
  const out = await copySharedLink(url);
  assert.equal(text, url);
  assert.equal(calls, 0);
  assert.equal(out.ok, true);
  assert.equal(out.via, 'clipboard');
});

test('App clipboard works without browser globals', async () => {
  let options;
  setGlobal('navigator', undefined);
  setGlobal('uni', { setClipboardData: (value) => { options = value; value.success(); } });
  const out = await copySharedLink(url);
  assert.equal(options.data, url);
  assert.equal(options.showToast, false);
  assert.equal(out.ok, true);
});

test('clipboard rejection falls back to the platform API', async () => {
  let text;
  setGlobal('navigator', { clipboard: { writeText: async () => { throw new Error('Not allowed'); } } });
  setGlobal('uni', { setClipboardData: (value) => { text = value.data; value.success(); } });
  assert.equal((await copySharedLink(url)).ok, true);
  assert.equal(text, url);
});

test('clipboard failure and missing capabilities never report copied', async () => {
  setGlobal('navigator', undefined);
  setGlobal('uni', { setClipboardData: (value) => value.fail({ errMsg: 'access denied' }) });
  const failed = await copySharedLink(url);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /access denied/);
  setGlobal('uni', undefined);
  assert.equal((await copySharedLink(url)).ok, false);
  assert.equal((await copySharedLink('')).ok, false);
});

test('move API keeps Chinese paths in JSON and allows time for large files', async () => {
  let request;
  const result = { ok: true, from: '/photo/项目/合同.pdf', path: '/photo/归档/合同.pdf', size: 123 };
  const client = new NasClient({
    baseUrl: 'https://nas.example/', token: 'unit-private-token',
    http: { name: 'unit', send: async (value) => {
      request = value;
      return { status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify(result) };
    } },
  });
  assert.deepEqual(await client.moveFile(result.from, '/photo/归档'), result);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://nas.example/api/v1/fs/move');
  assert.equal(request.headers.authorization, 'Bearer unit-private-token');
  assert.deepEqual(JSON.parse(request.body), { path: result.from, parent: '/photo/归档' });
  assert.equal(request.timeoutMs, 600000);
});

test('move conflict preserves the server error for the picker', async () => {
  const client = new NasClient({
    baseUrl: 'https://nas.example', token: 'unit-private-token',
    http: { name: 'unit', send: async () => ({
      status: 409, headers: { 'content-type': 'application/json' },
      text: JSON.stringify({ code: 'ALREADY_EXISTS', error: '目标已有同名文件' }),
    }) },
  });
  await assert.rejects(client.moveFile('/photo/a.pdf', '/photo/归档'), (error) => {
    assert.equal(error.code, 'ALREADY_EXISTS');
    assert.match(error.message, /目标已有同名文件/);
    return true;
  });
});

// —— App 端「交给系统打开」：PDF / 文档 / 压缩包唯一的出口 ——
//
// 这条路的完成含义是「系统接过去了」，不是「存进手机了」。两个属性最容易错：
// 一半文件（压缩包）根本不该走 openDocument；失败时不许声称打开成功。

const ticketUrl = 'https://nas.example/api/v1/media/open?t=payload&s=signature';

/**
 * 假装自己是 App。
 *
 * `uniPlatform: 'app'` 是判定 App 的正规依据（`plus` 只在真机上有）。
 * 少了它，下面的假 uni 会被当成浏览器 —— 这正是这次要修的判定错误。
 */
const appInfo = () => ({ uniPlatform: 'app' });

test('openDocType only maps the types uni.openDocument accepts', () => {
  assert.equal(openDocType('合同.PDF'), 'pdf');
  assert.equal(openDocType('a.docx'), 'doc');
  assert.equal(openDocType('b.xlsx'), 'xls');
  assert.equal(openDocType('c.pptx'), 'ppt');
  // 压缩包不在支持列表里：硬传 'zip' 只会换来「文件格式不支持」
  assert.equal(openDocType('备份.zip'), '');
  assert.equal(openDocType('无扩展名'), '');
});

test('opening is App-only and needs both a download and an opener', () => {
  assert.equal(canOpen(), false);
  setGlobal('uni', { downloadFile: () => ({}), getSystemInfoSync: appInfo });
  assert.equal(canOpen(), false);
  setGlobal('uni', {
    downloadFile: () => ({}),
    getSystemInfoSync: appInfo,
    openDocument: () => {},
  });
  assert.equal(canOpen(), true);
  setGlobal('uni', { downloadFile: () => ({}) });
  setGlobal('plus', { runtime: { openFile: () => {} } });
  assert.equal(canOpen(), true);
  // 浏览器里不借系统：它自己的下载器更直接
  setGlobal('uni', { downloadFile: () => ({}), getSystemInfoSync: () => ({ uniPlatform: 'h5' }) });
  setGlobal('plus', undefined);
  assert.equal(canOpen(), false);
});

test('the App judgement does not rely on document alone', () => {
  // uni-app 的 App-vue 页面渲染在 WebView 里，逻辑层同样有 document。
  // 只按 DOM 判断会让 App 端误走浏览器的 <a download>（点了没反应）。
  setGlobal('document', { createElement: () => ({ setAttribute() {}, style: {} }), body: { appendChild() {} } });
  setGlobal('uni', { downloadFile: () => ({}), getSystemInfoSync: appInfo, openDocument: () => {} });
  assert.equal(canOpen(), true);
  assert.equal(canSave('doc'), false);   // App 端不假装存进相册
  assert.equal(canSave('photo'), false); // 这个假 uni 没有相册能力
});

test('a PDF is opened through uni.openDocument with the right fileType', async () => {
  let request;
  let opened;
  setGlobal('uni', {
    getSystemInfoSync: appInfo,
    downloadFile: (opts) => {
      request = opts;
      opts.success({ statusCode: 200, tempFilePath: 'file:///tmp/项目合同.pdf' });
      return {};
    },
    openDocument: (opts) => {
      opened = opts;
      opts.success();
    },
  });
  const out = await openOnDevice({ url: ticketUrl, name: '项目合同.pdf', kind: 'doc' });
  assert.equal(out.ok, true);
  assert.equal(out.via, 'system');
  assert.match(out.message, /系统/);
  assert.equal(request.url, `${ticketUrl}&dl=1`);
  assert.equal(request.timeout, 600000);
  assert.equal(opened.filePath, 'file:///tmp/项目合同.pdf');
  assert.equal(opened.fileType, 'pdf');
  assert.equal(opened.showMenu, true);
});

test('an archive skips openDocument and goes straight to the system opener', async () => {
  let calls = 0;
  let filePath;
  setGlobal('plus', { runtime: { openFile: (value) => { calls++; filePath = value; } } });
  setGlobal('uni', {
    getSystemInfoSync: appInfo,
    downloadFile: (opts) => {
      opts.success({ statusCode: 200, tempFilePath: '/tmp/备份.zip' });
      return {};
    },
    openDocument: () => { throw new Error('压缩包不该走 openDocument'); },
  });
  const out = await openOnDevice({ url: ticketUrl, name: '备份.zip', kind: 'other' });
  assert.equal(out.ok, true);
  assert.equal(calls, 1);
  assert.equal(filePath, '/tmp/备份.zip');
});

test('a failed openDocument falls back to the system opener', async () => {
  let filePath;
  setGlobal('plus', { runtime: { openFile: (value) => { filePath = value; } } });
  setGlobal('uni', {
    getSystemInfoSync: appInfo,
    downloadFile: (opts) => {
      opts.success({ statusCode: 200, tempFilePath: '/tmp/c.pdf' });
      return {};
    },
    openDocument: (opts) => opts.fail({ errMsg: 'openDocument:fail no app' }),
  });
  const out = await openOnDevice({ url: ticketUrl, name: 'c.pdf', kind: 'doc' });
  assert.equal(out.ok, true);
  assert.equal(filePath, '/tmp/c.pdf');
});

test('with no opener at all the failure is stated, not faked', async () => {
  setGlobal('uni', {
    getSystemInfoSync: appInfo,
    downloadFile: (opts) => {
      opts.success({ statusCode: 200, tempFilePath: '/tmp/d.pdf' });
      return {};
    },
  });
  const out = await openOnDevice({ url: ticketUrl, name: 'd.pdf', kind: 'doc' });
  assert.equal(out.ok, false);
  assert.equal(out.via, 'none');
  assert.match(out.message, /电脑上/);
});

test('a failed download is never opened', async () => {
  let opened = 0;
  setGlobal('plus', { runtime: { openFile: () => { opened++; } } });
  setGlobal('uni', {
    getSystemInfoSync: appInfo,
    downloadFile: (opts) => {
      opts.success({ statusCode: 404, tempFilePath: '/tmp/e.pdf' });
      return {};
    },
    openDocument: () => {},
  });
  const out = await openOnDevice({ url: ticketUrl, name: 'e.pdf', kind: 'doc' });
  assert.equal(out.ok, false);
  assert.match(out.message, /HTTP 404/);
  assert.equal(opened, 0);
});

test('App still refuses to claim a PDF was saved', async () => {
  setGlobal('uni', { getSystemInfoSync: appInfo, downloadFile: () => ({}) });
  assert.equal(canSave('doc'), false);
  const out = await saveToDevice({ url: ticketUrl, name: 'x.pdf', kind: 'doc' });
  assert.equal(out.ok, false);
  assert.match(out.message, /打开/);
});
