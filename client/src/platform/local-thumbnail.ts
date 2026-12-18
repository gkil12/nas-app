/** Keep image bytes in native code: only a small file URL crosses into the view. */
interface LocalEntry {
  fullPath: string;
  toLocalURL(): string;
  getDirectory(name: string, options: { create: boolean }, ok: (entry: LocalEntry) => void, fail: (error: unknown) => void): void;
}
interface ThumbnailRuntime {
  io: { resolveLocalFileSystemURL(path: string, ok: (entry: LocalEntry) => void, fail: (error: unknown) => void): void };
  zip: { compressImage(options: { src: string; dst: string; width: string; height: string; quality: number; overwrite: boolean }, ok: (result: { target: string }) => void, fail: (error: unknown) => void): void };
}

let directory: Promise<string> | null = null;
const pending = new Map<string, Promise<string>>();

function runtime(): ThumbnailRuntime | null {
  const p = (globalThis as unknown as { plus?: ThumbnailRuntime }).plus;
  return p?.io && p?.zip ? p : null;
}

export function localThumbnail(path: string, revision: string, maxPx: number): Promise<string> {
  const p = runtime();
  if (!p || !path) return Promise.resolve('');
  const size = Math.max(64, Math.min(512, Math.round(maxPx)));
  // Asset revision prevents reusing a thumbnail after an in-place edit.
  const key = `${revision}-${size}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const hit = pending.get(key);
  if (hit) return hit;
  if (!directory) {
    directory = new Promise<string>((resolve, reject) => {
      p.io.resolveLocalFileSystemURL('_doc/', (root) => {
        root.getDirectory('nas-thumbnails-v1', { create: true }, (entry) => resolve(entry.toLocalURL()), reject);
      }, reject);
    }).catch((error) => { directory = null; throw error; });
  }
  const job = directory.then((dir) => new Promise<string>((resolve) => {
    const dst = `${dir.replace(/\/$/, '')}/${key}.jpg`;
    p.io.resolveLocalFileSystemURL(dst, (entry) => resolve(entry.toLocalURL()), () => {
      p.zip.compressImage({ src: path, dst, width: `${size}px`, height: 'auto', quality: 75, overwrite: true },
        (result) => resolve(result.target || dst),
        (error) => { console.warn('[thumbnail-file]', String(error)); resolve(''); });
    });
  })).catch(() => '').finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}
