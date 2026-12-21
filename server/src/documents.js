import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { HttpError, json } from './http.js';
import { safeResolve, PathError } from './safe-path.js';
import { ownerOf } from './auth.js';
import { files } from './db.js';

const wrap = (e) => {
  if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
  throw e;
};

async function readableFile(input, ctx) {
  if (!input || input.includes('\\') || input.includes(':') || input.split('/').includes('..')) {
    throw new HttpError(400, 'path 参数无效', 'BAD_PATH');
  }
  let target;
  try { target = await safeResolve(input, config.roots); } catch (e) { wrap(e); }
  const owner = ownerOf(ctx);
  const rec = files.byPath(target.virtual, owner);
  if (owner != null && !rec) throw new HttpError(404, '文件不存在', 'NOT_FOUND');
  const st = await fsp.lstat(target.abs).catch(() => null);
  if (!st?.isFile() || st.isSymbolicLink()) throw new HttpError(404, '文件不存在', 'NOT_FOUND');
  return { target, st };
}

export function register(router) {
  router.add('GET', '/api/v1/files/preview', async (req, res, p, ctx) => {
    const input = ctx.query.get('path') || '';
    const { target, st } = await readableFile(input, ctx);
    const ext = path.extname(target.abs).toLowerCase();
    const types = { '.jpg':'image', '.jpeg':'image', '.png':'image', '.gif':'image', '.webp':'image', '.avif':'image', '.svg':'image', '.mp4':'video', '.mov':'video', '.m4v':'video', '.webm':'video', '.pdf':'pdf' };
    const textExt = new Set(['.txt','.log','.json','.xml','.csv','.ini','.conf','.yaml','.yml','.js','.ts','.css','.html','.py','.go','.rs','.java','.c','.h','.cpp','.sh','.bat','.ps1','.sql','.toml']);
    const kind = ext === '.md' || ext === '.markdown' ? 'markdown' : textExt.has(ext) ? 'text' : (types[ext] || 'unsupported');
    const body = { name: path.basename(target.abs), size: st.size, mtime: st.mtimeMs, kind,
      url: `/api/v1/files/content?path=${encodeURIComponent(target.virtual)}`, contentType: 'application/octet-stream' };
    if ((kind === 'text' || kind === 'markdown') && st.size <= 1024 * 1024) body.content = await fsp.readFile(target.abs, 'utf8');
    json(res, 200, {
      ...body,
    });
  });

  router.add('GET', '/api/v1/files/content', async (req, res, p, ctx) => {
    const input = ctx.query.get('path') || '';
    const { target, st } = await readableFile(input, ctx);
    const ext = path.extname(target.abs).toLowerCase();
    const types = { '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.gif':'image/gif', '.webp':'image/webp', '.avif':'image/avif', '.mp4':'video/mp4', '.webm':'video/webm', '.mp3':'audio/mpeg', '.pdf':'application/pdf', '.txt':'text/plain; charset=utf-8' };
    res.writeHead(200, {
      'content-type': types[ext] || 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': 'inline',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    await pipeline(fs.createReadStream(target.abs), res);
  });
}
