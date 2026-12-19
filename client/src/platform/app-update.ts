import { parseGithubRelease, isNewerRelease, type AppRelease, type GithubReleasePayload } from '../shared/appUpdate';

export const CURRENT_APP_VERSION = '1.0.47';
export const GITHUB_RELEASE_API = 'https://api.github.com/repos/gkil12/nas-app/releases/latest';
const IGNORED_RELEASE_KEY = 'nas.update.ignored.v1';

interface UniRequestApi {
  request?: (options: { url: string; timeout?: number; header?: Record<string, string>; success?: (res: { statusCode?: number; data?: unknown }) => void; fail?: (err: unknown) => void }) => unknown;
  getStorageSync?: (key: string) => unknown;
  setStorageSync?: (key: string, value: string) => void;
  removeStorageSync?: (key: string) => void;
  downloadFile?: (options: { url: string; timeout?: number; success?: (res: { statusCode?: number; tempFilePath?: string }) => void; fail?: (err: unknown) => void }) => { onProgressUpdate?: (cb: (value: { progress?: number }) => void) => void } | void;
}

const uniOf = (): UniRequestApi | undefined => (globalThis as { uni?: UniRequestApi }).uni;
const plusOf = (): { runtime?: { installPackage?: (path: string, options: { force?: boolean }, success?: () => void, fail?: (error: unknown) => void) => void } } | undefined =>
  (globalThis as { plus?: { runtime?: { installPackage?: (path: string, options: { force?: boolean }, success?: () => void, fail?: (error: unknown) => void) => void } } }).plus;

function storage(): { getStorageSync?: (key: string) => unknown; setStorageSync?: (key: string, value: string) => void; removeStorageSync?: (key: string) => void } | undefined {
  return uniOf();
}

export function ignoredRelease(): string {
  try { return String(storage()?.getStorageSync?.(IGNORED_RELEASE_KEY) || ''); } catch { return ''; }
}

export function ignoreRelease(version: string): void {
  try { storage()?.setStorageSync?.(IGNORED_RELEASE_KEY, version); } catch { /* storage is optional */ }
}

export function clearIgnoredRelease(): void {
  try { storage()?.removeStorageSync?.(IGNORED_RELEASE_KEY); } catch { /* storage is optional */ }
}

function requestJson(url: string): Promise<GithubReleasePayload> {
  const uni = uniOf();
  if (typeof uni?.request === 'function') {
    return new Promise((resolve, reject) => {
      uni.request!({ url, timeout: 15000, header: { Accept: 'application/vnd.github+json' }, success: (res) => {
        if ((res.statusCode || 0) >= 400) reject(new Error(`GitHub 返回 HTTP ${res.statusCode}`));
        else resolve((res.data || {}) as GithubReleasePayload);
      }, fail: reject });
    });
  }
  const fetcher = (globalThis as { fetch?: (input: string, init?: RequestInit) => Promise<Response> }).fetch;
  if (!fetcher) return Promise.reject(new Error('当前平台没有网络请求能力'));
  return fetcher(url, { headers: { Accept: 'application/vnd.github+json' } }).then(async (res) => {
    if (!res.ok) throw new Error(`GitHub 返回 HTTP ${res.status}`);
    return await res.json() as GithubReleasePayload;
  });
}

export async function checkAppUpdate(currentVersion = CURRENT_APP_VERSION): Promise<{ release: AppRelease | null; ignored: boolean }> {
  const release = parseGithubRelease(await requestJson(GITHUB_RELEASE_API));
  if (!release || !isNewerRelease(currentVersion, release)) return { release: null, ignored: false };
  return { release, ignored: ignoredRelease() === release.version };
}

function reason(error: unknown): string {
  if (typeof error === 'string') return error;
  const value = error as { errMsg?: string; message?: string };
  return value?.errMsg || value?.message || '未知错误';
}

export function installRelease(release: AppRelease, onProgress?: (progress: number) => void): Promise<void> {
  const uni = uniOf();
  const installer = plusOf()?.runtime?.installPackage;
  if (!uni?.downloadFile || typeof installer !== 'function') return Promise.reject(new Error('自动安装仅支持 Android App')); 
  return new Promise((resolve, reject) => {
    const task = uni.downloadFile!({ url: release.apkUrl, timeout: 20 * 60 * 1000, success: (res) => {
      if ((res.statusCode || 0) >= 400 || !res.tempFilePath) { reject(new Error(`下载更新失败（HTTP ${res.statusCode || 0}）`)); return; }
      installer(res.tempFilePath, { force: true }, resolve, (error) => reject(new Error(`安装更新失败：${reason(error)}`)));
    }, fail: (error) => reject(new Error(`下载更新失败：${reason(error)}`)) });
    task?.onProgressUpdate?.((value) => onProgress?.(Math.max(0, Math.min(100, Number(value.progress || 0)))));
  });
}
