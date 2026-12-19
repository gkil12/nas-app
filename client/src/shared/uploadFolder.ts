import type { TargetSpec } from './plan';

export function inUploadRoots(path: string, roots: readonly string[]): boolean {
  if (!path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  if (path !== '/' && path.slice(1).split('/').some(s => !s || s === '.' || s === '..')) return false;
  return roots.some(root => root === '/' || (!!root && (path === root || path.startsWith(root + '/'))));
}

export function uploadFolder(path: string): TargetSpec {
  return { virtual: path, rule: 'flat', deviceSubdir: false };
}
