/** GitHub Release 更新信息。纯逻辑，便于在 Node 中测试，不依赖 uni/plus。 */
export interface AppRelease {
  tag: string;
  version: string;
  name: string;
  notes: string;
  publishedAt: string | null;
  apkUrl: string;
  apkName: string;
  apkSize: number;
}

export interface GithubReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  published_at?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

export function normalizeVersion(value: string): number[] {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/);
  return match ? [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)] : [0, 0, 0];
}

export function compareVersions(a: string, b: string): number {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function parseGithubRelease(payload: GithubReleasePayload): AppRelease | null {
  if (payload.draft === true || payload.prerelease === true) return null;
  const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const version = tag.replace(/^v/i, '');
  if (!tag || normalizeVersion(version).every((part) => part === 0)) return null;
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const apk = assets.find((item) => {
    const row = item as { name?: unknown; browser_download_url?: unknown };
    return typeof row.name === 'string' && /\.apk$/i.test(row.name) && typeof row.browser_download_url === 'string';
  }) as { name?: string; browser_download_url?: string; size?: number } | undefined;
  if (!apk?.browser_download_url) return null;
  return {
    tag,
    version,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : tag,
    notes: typeof payload.body === 'string' ? payload.body : '',
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
    apkUrl: apk.browser_download_url,
    apkName: apk.name || `NAS-${version}.apk`,
    apkSize: typeof apk.size === 'number' && Number.isFinite(apk.size) ? apk.size : 0,
  };
}

export function isNewerRelease(currentVersion: string, release: AppRelease): boolean {
  return compareVersions(release.version, currentVersion) > 0;
}
