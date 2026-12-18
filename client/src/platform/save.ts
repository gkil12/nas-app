import type { MediaKind } from '../shared/mediaKind';

/**
 * 「保存到手机」的跨端抽象。
 *
 * 两端能做到的事**不一样**，这个模块的全部价值就是把差别说明白，
 * 而不是假装一样：
 *
 *   H5   → 交给浏览器下载器。任意文件都行，且**不经过页面内存**
 *          （fetch + Blob 会把一部 2 GB 的片子整个吃进 JS 堆里，然后 OOM）。
 *   App  → 图片 / 视频写进系统相册（`saveImageToPhotosAlbum`）；
 *          PDF / 文档 / 压缩包没有相册可放，改走 `openOnDevice`：下载到应用目录后
 *          **交给系统应用打开**（`uni.openDocument`，压缩包退回 `plus.runtime.openFile`），
 *          真正的存盘交给系统菜单。不写系统下载目录是因为那要原生插件。
 *          「打开」与「保存」是两件事，文案上不许混。
 *
 * 和 `platform/audio.ts` 同一套思路：运行时探测能力，而不是 `#ifdef` 条件编译。
 * 编译期判断「哪端有哪个 API」在这条工具链上并不可靠（H5 产物里连
 * `uni.createInnerAudioContext` 都不存在），而且探测能在 Node 里被单测。
 */

export type SaveKind = MediaKind;

export interface SaveOutcome {
  ok: boolean;
  /** 到了哪儿。`none` = 什么都没发生，`message` 里一定有原因 */
  via: 'browser' | 'album' | 'system' | 'none';
  message: string;
}

export interface SaveOptions {
  /** 已签名的直链（**不带** `dl`，由这里加） */
  url: string;
  /** 文件名，同时用于浏览器下载名与相册里的名字 */
  name: string;
  kind: SaveKind;
  /** App 端下载进度：`got` 与 `total` 同单位（App 上报的是百分比） */
  onProgress?: (got: number, total: number) => void;
}

/**
 * 给直链挂上下载语义。
 *
 * `dl` 只让服务端多写一个 `Content-Disposition: attachment`。没有它，
 * 跨源点链接在浏览器里表现为**导航到那个文件**：整个 App 页面被顶掉，
 * 返回时 SPA 状态全丢，用户以为「点坏了」。
 *
 * 单独导出是为了能被单测钉住 —— 拼错成 `?dl=1?` 或漏掉 `&` 都不会报错，
 * 只表现为「点了没反应」，而这恰恰是最难查的一类。
 */
export function downloadUrl(url: string): string {
  if (!url) return url;
  const hash = url.indexOf('#');
  const head = hash >= 0 ? url.slice(0, hash) : url;
  const tail = hash >= 0 ? url.slice(hash) : '';
  if (/([?&])dl=1(&|$)/.test(head)) return url;
  return `${head}${head.includes('?') ? '&' : '?'}dl=1${tail}`;
}

/** App 端要用到的 uni 能力。全部可选 —— 缺哪个就是哪端没有这个能力 */
interface UniSaveApi {
  downloadFile?: (opts: {
    url: string;
    timeout?: number;
    success?: (res: { statusCode?: number; tempFilePath: string }) => void;
    fail?: (err: unknown) => void;
  }) => unknown;
  saveImageToPhotosAlbum?: (opts: { filePath: string; success?: () => void; fail?: (err: unknown) => void }) => void;
  saveVideoToPhotosAlbum?: (opts: { filePath: string; success?: () => void; fail?: (err: unknown) => void }) => void;
}

const uniOf = (): UniSaveApi | undefined => (globalThis as { uni?: UniSaveApi }).uni;

const docOf = (): Document | undefined => (globalThis as { document?: Document }).document;

/**
 * 现在跑在 App 里吗。
 *
 * **不能只看 `document` 在不在**：uni-app 的 App-vue 页面渲染在 WebView 里，
 * 逻辑层照样有 `document`。只按 DOM 判断，App 端会被当成浏览器，
 * 于是「保存」走 `<a download>` —— Android WebView 对此毫无反应，
 * 用户得到的是「点了没反应」。所以先认 `plus` 与 `uniPlatform`。
 */
function appRuntime(): boolean {
  if (plusOf()) return true;
  const uni = (globalThis as { uni?: { getSystemInfoSync?: () => { uniPlatform?: string } } }).uni;
  let platform: string | undefined;
  try {
    platform = uni?.getSystemInfoSync?.()?.uniPlatform;
  } catch {
    platform = undefined; // 有些环境里 getSystemInfoSync 会抛，抛了就当浏览器
  }
  return platform === 'app' || platform === 'app-plus';
}

/** 失败原因统一成一句话。uni 的 fail 有时给对象、有时给字符串，别假设形状 */
function reasonOf(e: unknown): string {
  if (typeof e === 'string') return e;
  const msg = (e as { errMsg?: string; message?: string })?.errMsg || (e as { message?: string })?.message;
  return msg ? String(msg) : '未知原因';
}

/**
 * H5：造一个 `<a download>` 并点它。
 *
 * `download` 属性只在**同源**时决定文件名；跨源会被忽略，文件名改由服务端的
 * `Content-Disposition` 决定 —— 两条路都铺了，所以哪种部署都能得到正确名字。
 */
function saveInBrowser(url: string, name: string): SaveOutcome | null {
  const doc = docOf();
  if (!doc || typeof doc.createElement !== 'function' || !doc.body) return null;
  const a = doc.createElement('a');
  a.href = url;
  a.setAttribute('download', name);
  a.rel = 'noopener';
  a.style.display = 'none';
  doc.body.appendChild(a);
  a.click();
  // 不能同步摘掉：Safari 在 click 返回之后才真正去读 href，
  // 立刻删节点会让下载被取消（而且不报错，表现为「点了没反应」）。
  setTimeout(() => {
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 0);
  return { ok: true, via: 'browser', message: '已交给浏览器下载，完成后在浏览器的下载列表里' };
}

function downloadViaUni(uni: UniSaveApi, url: string, onProgress?: (got: number, total: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const task = uni.downloadFile!({
      url,
      // 大文件要留够时间：默认 60 秒会在「家庭录像」这种体量上直接超时，
      // 而报错只会说「downloadFile:fail timeout」，看不出是超时阈值的问题
      timeout: 10 * 60 * 1000,
      success: (res) => {
        const status = res.statusCode ?? 0;
        // 下载失败也可能是 200 以外的状态码而**照常给一个 tempFilePath**
        // （里面是错误 JSON）。不判状态码，就会把一段 JSON 存进相册。
        if (status && status >= 400) reject(new Error(`下载失败（HTTP ${status}）`));
        else if (!res.tempFilePath) reject(new Error('下载失败：没有拿到临时文件'));
        else resolve(res.tempFilePath);
      },
      fail: (err) => {
        const msg = reasonOf(err);
        reject(new Error(/timeout/i.test(msg) ? '下载超时，换个网络或稍后重试' : `下载失败：${msg}`));
      },
    });
    // 进度：几十秒没有任何反馈，用户会以为卡死并反复点（那就是并发的几次下载）
    (task as { onProgressUpdate?: (cb: (o: { progress: number; totalBytesWritten?: number }) => void) => void })
      ?.onProgressUpdate?.((o) => {
        if (!onProgress) return;
        onProgress(o.progress, 100);
      });
  });
}

function saveToAlbum(uni: UniSaveApi, kind: SaveKind, filePath: string): Promise<void> {
  const fn = kind === 'video' ? uni.saveVideoToPhotosAlbum : uni.saveImageToPhotosAlbum;
  if (!fn) return Promise.reject(new Error('这台设备没有相册写入能力'));
  return new Promise((resolve, reject) => {
    fn({
      filePath,
      success: () => resolve(),
      fail: (err) => {
        const msg = reasonOf(err);
        // 权限被拒与「文件坏了」是两件事：前者能靠用户去设置里开权限解决，
        // 笼统写成「保存失败」，用户只会反复重试同一件事。
        if (/auth|deny|denied|authoriz|permission|privacy/i.test(msg)) {
          reject(new Error('没有相册权限。到系统设置里允许访问「照片」后再试'));
        } else {
          reject(new Error(`存入相册失败：${msg}`));
        }
      },
    });
  });
}

/** 这类文件在这台设备上到底有没有「保存」这条路。首页按钮据此决定要不要出现 */
export function canSave(kind: SaveKind): boolean {
  const uni = uniOf();
  const canDownload = typeof uni?.downloadFile === 'function';
  if (appRuntime()) {
    // App：只有照片/视频有相册可放；PDF、压缩包走 openOnDevice，不算「保存」
    if (!canDownload) return false;
    return (kind === 'photo' && typeof uni!.saveImageToPhotosAlbum === 'function')
      || (kind === 'video' && typeof uni!.saveVideoToPhotosAlbum === 'function');
  }
  return Boolean(docOf());
}

/** App 端「交给系统打开」要用到的能力。同样全部可选 */
interface UniOpenApi extends UniSaveApi {
  openDocument?: (opts: {
    filePath: string;
    fileType?: string;
    showMenu?: boolean;
    success?: () => void;
    fail?: (err: unknown) => void;
  }) => void;
}

const plusOf = (): { runtime?: { openFile?: (path: string) => void } } | undefined =>
  (globalThis as { plus?: { runtime?: { openFile?: (path: string) => void } } }).plus;

/**
 * `uni.openDocument` 只认这几种 fileType，传错了它会在 `fail` 里回「文件格式不支持」，
 * 看起来像文件坏了。压缩包（zip/rar/7z）不在支持列表里，所以返回空串，
 * 让调用方直接走 `plus.runtime.openFile` —— 那条路交给系统自己挑应用。
 */
export function openDocType(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'doc' || ext === 'docx') return 'doc';
  if (ext === 'xls' || ext === 'xlsx') return 'xls';
  if (ext === 'ppt' || ext === 'pptx') return 'ppt';
  return '';
}

/**
 * 这台设备能不能「把文件交给系统打开」。
 *
 * 这是 App 端 PDF / 压缩包唯一的出口：没有相册可放，写系统下载目录要原生插件，
 * 但「下载到应用目录 + 交给系统应用打开」是 H5+ 自带的能力，不用插件。
 * H5 一律返回 false —— 那边浏览器下载本来就通，不必借系统。
 */
export function canOpen(): boolean {
  if (!appRuntime()) return false; // 浏览器自己有下载器，不借系统
  const uni = uniOf() as UniOpenApi | undefined;
  if (!uni || typeof uni.downloadFile !== 'function') return false;
  return typeof uni.openDocument === 'function' || typeof plusOf()?.runtime?.openFile === 'function';
}

function openViaUni(uni: UniOpenApi, filePath: string, name: string): Promise<'document' | 'runtime'> {
  const type = openDocType(name);
  return new Promise((resolve, reject) => {
    const runtime = plusOf()?.runtime;
    const fallback = () => {
      if (typeof runtime?.openFile !== 'function') {
        reject(new Error('这台设备打不开这种文件，请用分享链接在电脑上下载'));
        return;
      }
      try {
        runtime.openFile(filePath);
        resolve('runtime');
      } catch (e) {
        reject(new Error(`交给系统打开失败：${reasonOf(e)}`));
      }
    };
    if (!type || typeof uni.openDocument !== 'function') {
      fallback();
      return;
    }
    uni.openDocument({
      filePath,
      fileType: type,
      // 打开后带系统菜单：想另存 / 发出去时不用再回 App 里找一遍
      showMenu: true,
      success: () => resolve('document'),
      fail: fallback,
    });
  });
}

/**
 * App 端：下载到应用目录，然后交给系统应用打开。
 *
 * 说清楚这不是「保存到手机」：文件落在应用自己的目录里，用户事后**不好找**。
 * 真正的存盘交给系统打开后的「另存 / 分享」。所以文案写「打开」，不写「保存」。
 */
export async function openOnDevice(opts: SaveOptions): Promise<SaveOutcome> {
  const uni = uniOf() as UniOpenApi | undefined;
  if (!uni || typeof uni.downloadFile !== 'function') {
    return { ok: false, via: 'none', message: '这台设备没有下载能力' };
  }
  try {
    const temp = await downloadViaUni(uni, downloadUrl(opts.url), opts.onProgress);
    const how = await openViaUni(uni, temp, opts.name);
    return {
      ok: true,
      via: 'system',
      message: how === 'document'
        ? '已交给系统打开，可用系统的另存或分享存下来'
        : '已交给系统打开；要长期保存请用系统菜单另存',
    };
  } catch (e) {
    return { ok: false, via: 'none', message: e instanceof Error ? e.message : String(e) };
  }
}

export async function saveToDevice(opts: SaveOptions): Promise<SaveOutcome> {
  const url = downloadUrl(opts.url);

  // App 里不点 `<a download>`：WebView 不认，用户只会看到「点了没反应」
  const browser = appRuntime() ? null : saveInBrowser(url, opts.name);
  if (browser) return browser;

  const uni = uniOf();
  if (!uni || typeof uni.downloadFile !== 'function') {
    return { ok: false, via: 'none', message: '这台设备没有下载能力' };
  }

  if (opts.kind !== 'photo' && opts.kind !== 'video') {
    // 不假装成功：应用沙盒里的文件用户找不到，写进「下载目录」又需要原生插件。
    // 说清楚边界，比给一个「已保存」然后让人翻遍手机都找不到要好。
    return {
      ok: false,
      via: 'none',
      message: '手机端只有照片和视频能存进相册；这类文件请点「打开」，或复制分享链接在电脑上下载',
    };
  }

  try {
    const temp = await downloadViaUni(uni, url, opts.onProgress);
    await saveToAlbum(uni, opts.kind, temp);
    return { ok: true, via: 'album', message: '已存入系统相册' };
  } catch (e) {
    return { ok: false, via: 'none', message: e instanceof Error ? e.message : String(e) };
  }
}
